/**
 * Finding the source passage behind text selected in the PDF, so a comment can attach to it. Typeset text differs
 * from its source: no LaTeX commands, numbers in place of \cite and \ref, ligatures, and words hyphenated across
 * lines. So the selected words are matched in order, with spaces and markup allowed between them, nearest to the
 * line SyncTeX gives for the selection.
 */

/** Text selected in the PDF, with where it starts: a 1-based page and PDF points from the page's top-left corner. */
export interface PdfSelection {
  page: number;
  x: number;
  y: number;
  text: string;
}

/** What may sit between two words in the source: spaces and punctuation, and commands such as ~\cite{key} or \emph{. */
const GAP = String.raw`[^\p{L}\p{N}]*(?:\\\p{L}+(?:\{[^{}]*\})?[^\p{L}\p{N}]*)*`;

/** The selection's words; numbers are dropped, since in the PDF they mostly stand for \cite, \ref or footnote marks. */
function typesetWords(text: string): string[] {
  const joined = text.normalize('NFKC').replace(/(\p{L})-\s*\n\s*(\p{L})/gu, '$1$2');
  return (joined.match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => !/^\p{N}+$/u.test(word));
}

/** The first match of `words` in order at or after `from`, or the one nearest `near` when that is given. */
function find(source: string, words: string[], options: { near?: number; from?: number; to?: number }): { index: number; end: number } | null {
  const pattern = new RegExp(words.join(GAP), 'giu');
  pattern.lastIndex = options.from ?? 0;
  let best: { index: number; end: number } | null = null;
  for (let match = pattern.exec(source); match && match.index <= (options.to ?? source.length); match = pattern.exec(source)) {
    const found = { index: match.index, end: match.index + match[0].length };
    if (options.near === undefined) return found;
    if (!best || Math.abs(found.index - options.near) < Math.abs(best.index - options.near)) best = found;
  }
  return best;
}

/**
 * The span of `source` that the selected `text` was typeset from, nearest to the 1-based `line`; null when even its
 * first and last few words cannot be found. When only some words match (say, math or accented names in the middle),
 * the span runs from the first matching words to the last.
 */
export function findSelectionInSource(source: string, text: string, line: number): { from: number; to: number } | null {
  const words = typesetWords(text);
  if (!words.length) return null;
  const lines = source.split('\n');
  const near = lines.slice(0, Math.max(0, Math.min(line, lines.length) - 1)).reduce((offset, item) => offset + item.length + 1, 0);

  const whole = find(source, words, { near });
  if (whole) return { from: whole.index, to: whole.end };

  // Anchor on the first run of up to three words that matches, then on the last words that follow it closely.
  const run = Math.min(3, words.length);
  let start: { index: number; end: number } | null = null;
  let skipped = 0;
  for (let index = 0; index + run <= words.length && !start; index += 1) {
    start = find(source, words.slice(index, index + run), { near });
    skipped = index;
  }
  if (!start) return null;
  // Words before the anchor did not match as typeset (an accented name, say): take the rest of the source word too.
  let from = start.index;
  if (skipped > 0) while (from > 0 && from > start.index - 40 && !/\s/.test(source[from - 1])) from -= 1;
  const limit = start.index + text.length * 4 + 400;
  for (let size = run; size >= 1; size -= 1) {
    for (let last = words.length; last - size >= 0; last -= 1) {
      const end = find(source, words.slice(last - size, last), { from: start.end, to: limit });
      if (end) return { from, to: end.end };
    }
  }
  return { from, to: start.end };
}
