/**
 * SyncTeX lookups between PDF positions and source lines (the format is documented in TeX Live's
 * synctex_parser.c). Positions are PDF points measured from the top-left corner of the page.
 */

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SourceLocation {
  file: string;
  line: number;
}

interface SyncNode {
  page: number;
  file: string;
  line: number;
  /** Boxes have a size; glue, kern and math records are points inside their box. */
  box: boolean;
  horizontal: boolean;
  x: number;
  /** The baseline. */
  y: number;
  width: number;
  height: number;
  depth: number;
  /** Index of the enclosing box, or -1. */
  parent: number;
}

export interface Synctex {
  nodes: SyncNode[];
  byPage: Map<number, number[]>;
  byLine: Map<string, number[]>;
}

const SP_PER_BP = 65781.76;
// type, input tag, line, optional column, h, v, then W for kerns or W,H,D for boxes.
const RECORD = /^([[(vhxkg$])(\d+),(\d+)(?:,-?\d+)?:(-?\d+),(-?\d+)(?::(-?\d+)(?:,(-?\d+),(-?\d+))?)?/;
const PREAMBLE = /^(Unit|Magnification|X Offset|Y Offset):(-?[\d.]+)/;

function append<K>(map: Map<K, number[]>, key: K, index: number) {
  const list = map.get(key);
  if (list) list.push(index);
  else map.set(key, [index]);
}

export function parseSynctex(text: string): Synctex {
  const inputs = new Map<string, string>();
  const preamble: Record<string, number> = { Unit: 1, Magnification: 1000, 'X Offset': 0, 'Y Offset': 0 };
  const sync: Synctex = { nodes: [], byPage: new Map(), byLine: new Map() };
  const open: number[] = [];
  let page = 0;
  let scale = 1 / SP_PER_BP;

  for (const line of text.split('\n')) {
    const kind = line[0];
    if (line.startsWith('Input:')) {
      const colon = line.indexOf(':', 6);
      inputs.set(line.slice(6, colon), line.slice(colon + 1));
    } else if (kind === '{') {
      page = Number(line.slice(1));
      open.length = 0;
      scale = (preamble.Unit * preamble.Magnification) / 1000 / SP_PER_BP;
    } else if (kind === '}') {
      page = 0;
    } else if (kind === ']' || kind === ')') {
      open.pop();
    } else if (!page) {
      const field = PREAMBLE.exec(line);
      if (field) preamble[field[1]] = Number(field[2]);
    } else {
      const match = RECORD.exec(line);
      if (!match) continue;
      const [, type, tag, lineNumber, h, v, width = '0', height = '0', depth = '0'] = match;
      const node: SyncNode = {
        page,
        file: inputs.get(tag) ?? '',
        line: Number(lineNumber),
        box: '[(vh'.includes(type),
        horizontal: type === '(' || type === 'h',
        x: (Number(h) + preamble['X Offset']) * scale,
        y: (Number(v) + preamble['Y Offset']) * scale,
        width: type === 'k' ? 0 : Number(width) * scale,
        height: Number(height) * scale,
        depth: Number(depth) * scale,
        parent: open.at(-1) ?? -1,
      };
      const index = sync.nodes.push(node) - 1;
      append(sync.byPage, page, index);
      append(sync.byLine, `${node.file}:${node.line}`, index);
      if (type === '[' || type === '(') open.push(index);
    }
  }
  return sync;
}

const rectOf = (node: SyncNode): Rect => ({
  x: Math.min(node.x, node.x + node.width),
  y: node.y - node.height,
  width: Math.abs(node.width),
  height: node.height + node.depth,
});

const area = (node: SyncNode) => Math.abs(node.width) * (node.height + node.depth);

function distance(node: SyncNode, x: number, y: number): number {
  const { x: left, y: top, width, height } = rectOf(node);
  const dx = Math.max(left - x, 0, x - left - width);
  const dy = Math.max(top - y, 0, y - top - height);
  return Math.hypot(dx, dy);
}

const inside = (outer: Rect, inner: Rect) =>
  inner !== outer && inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;

/** Where a source line was typeset: the page and the line boxes to highlight. */
export function sourceToPdf(sync: Synctex, file: string, line: number): { page: number; rects: Rect[] } | null {
  // Lines inside display math, tables and the like are recorded at the line that closes them, and blank
  // lines or comments produce nothing, so look ahead before looking back.
  const ahead = Array.from({ length: 30 }, (_, i) => line + i + 1);
  const behind = Array.from({ length: 30 }, (_, i) => line - i - 1);
  for (const candidate of [line, ...ahead, ...behind]) {
    const hits = sync.byLine.get(`${file}:${candidate}`);
    if (!hits) continue;
    const page = sync.nodes[hits[0]].page;
    const boxes = new Set<number>();
    for (const index of hits) {
      const node = sync.nodes[index];
      const box = node.horizontal ? index : node.box ? -1 : node.parent;
      if (node.page === page && box >= 0 && sync.nodes[box].horizontal) boxes.add(box);
    }
    let rects = [...boxes].map((index) => rectOf(sync.nodes[index])).filter((rect) => rect.width > 0 && rect.height > 0);
    // Prefer line-sized boxes to the tables or minipages that contain them.
    const lines = rects.filter((rect) => rect.height <= 40);
    if (lines.length) rects = lines;
    rects = rects.filter((rect) => !rects.some((other) => inside(other, rect))).sort((a, b) => a.y - b.y);
    if (rects.length) return { page, rects };
  }
  return null;
}

/** The source line behind a PDF position. `accept` limits the answer to files the editor can open. */
export function pdfToSource(sync: Synctex, page: number, x: number, y: number, accept: (file: string) => boolean): SourceLocation | null {
  const onPage = sync.byPage.get(page) ?? [];
  const nodes = sync.nodes;
  // The innermost line box under the point, or else the nearest one.
  let target = -1;
  for (const index of onPage) {
    const node = nodes[index];
    if (!node.horizontal || distance(node, x, y) > 0) continue;
    if (target < 0 || area(node) < area(nodes[target])) target = index;
  }
  if (target < 0) {
    let best = Infinity;
    for (const index of onPage) {
      const gap = nodes[index].horizontal ? distance(nodes[index], x, y) : Infinity;
      if (gap < best) [best, target] = [gap, index];
    }
  }
  if (target < 0) return null;

  // A paragraph's line boxes carry the line where the paragraph ended; the glue, kern and math records inside carry
  // the line each piece of text came from. The line breaker's own glue at either edge (\leftskip, \rightskip,
  // \parfillskip) carries the paragraph's end too, so skip those edge records unless nothing else is there.
  const box = nodes[target];
  const points = onPage
    .filter((index) => nodes[index].parent === target && !nodes[index].box && accept(nodes[index].file))
    .sort((a, b) => nodes[a].x - nodes[b].x);
  const endsParagraph = (index: number) => nodes[index].file === box.file && nodes[index].line === box.line;
  let first = 0;
  let last = points.length;
  while (first < last && endsParagraph(points[first])) first += 1;
  while (last > first && endsParagraph(points[last - 1])) last -= 1;
  const inner = first < last ? points.slice(first, last) : points;
  // The space after a word was read on the word's own line; the one before it may end the previous source line.
  const point = inner.find((index) => nodes[index].x >= x) ?? inner.at(-1) ?? -1;
  for (let index = point >= 0 ? point : target; index >= 0; index = nodes[index].parent) {
    if (accept(nodes[index].file)) return { file: nodes[index].file, line: nodes[index].line };
  }
  return null;
}

/** Text around a click in the PDF, from its text layer. */
export interface ClickedText {
  word: string;
  before: string;
  after: string;
}

// Words for matching PDF text to source: letters only, case-folded, with ligatures expanded and BibTeX's
// case-protecting braces ({U}nlearning) removed.
const wordsOf = (text: string) =>
  text
    .normalize('NFKC')
    .replace(/\{(\p{L}+)\}(?=\p{L})/gu, '$1')
    .toLowerCase()
    .match(/\p{L}+/gu) ?? [];
const stripComment = (line: string) => line.replace(/(^|[^\\])%.*$/, '$1');

/**
 * The line in `from`…`to` that contains the clicked word and the most of its neighbours, nearest to `near` and
 * preferring lines above it; null when the word is not there.
 */
export function findClickedText(source: string, clicked: ClickedText, near: number, from = 1, to = Number.MAX_SAFE_INTEGER): number | null {
  const word = wordsOf(clicked.word).at(-1);
  if (!word || word.length < 2) return null;
  // A word hyphenated at the end of a PDF line is only the start of the source word.
  const partial = /^-(\s|$)/.test(clicked.after);
  const context = [...wordsOf(clicked.before).slice(-4), ...wordsOf(clicked.after).slice(0, 4)].filter((item) => item.length >= 3);
  const lines = source.split('\n').map((text) => wordsOf(stripComment(text)));
  let best: { line: number; score: number; distance: number } | null = null;
  for (let candidate = Math.max(1, from); candidate <= Math.min(lines.length, to); candidate += 1) {
    if (!lines[candidate - 1].some((item) => item === word || (partial && item.startsWith(word)))) continue;
    // The neighbouring words may have wrapped onto the adjacent source lines.
    const nearby = new Set([...(lines[candidate - 2] ?? []), ...lines[candidate - 1], ...(lines[candidate] ?? [])]);
    const score = context.filter((item) => nearby.has(item)).length;
    const distance = candidate <= near ? near - candidate : 2 * (candidate - near);
    if (!best || score > best.score || (score === best.score && distance < best.distance)) best = { line: candidate, score, distance };
  }
  return best?.line ?? null;
}

/**
 * SyncTeX reports where TeX was reading when it typeset the text. For a macro argument (\rev{…}, \caption{…}) or
 * \title{…} that is where the argument ended or was used, sometimes many lines below the words themselves. This moves
 * to the line, at or just above the reported one, that contains the clicked words.
 */
export function refineLine(source: string, line: number, clicked: ClickedText): number {
  return findClickedText(source, clicked, line, line - 150, line + 3) ?? line;
}
