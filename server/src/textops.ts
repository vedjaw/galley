import { createTwoFilesPatch, diffLines } from 'diff';
import DiffMatchPatch from 'diff-match-patch';
import type * as Y from 'yjs';
import { HttpError } from './util.ts';

const dmp = new DiffMatchPatch();
dmp.Diff_Timeout = 2;

/** Turns `before` into `after` with minimal inserts/deletes so collaborators' cursors and concurrent edits survive. */
export function applyTextChange(ytext: Y.Text, before: string, after: string): void {
  if (before === after) return;
  const diffs = dmp.diff_main(before, after);
  dmp.diff_cleanupSemantic(diffs);
  let index = 0;
  for (const [op, text] of diffs) {
    if (op === 0) {
      index += text.length;
    } else if (op === -1) {
      ytext.delete(index, text.length);
    } else {
      ytext.insert(index, text);
      index += text.length;
    }
  }
}

interface Edit {
  /** Range of the original text that is replaced. */
  start: number;
  end: number;
  text: string;
}

function editsBetween(from: string, to: string): Edit[] {
  const diffs = dmp.diff_main(from, to);
  dmp.diff_cleanupSemantic(diffs);
  const edits: Edit[] = [];
  let index = 0;
  let open: Edit | null = null;
  for (const [op, text] of diffs) {
    if (op === 0) {
      if (open) edits.push(open);
      open = null;
      index += text.length;
      continue;
    }
    open ??= { start: index, end: index, text: '' };
    if (op === -1) {
      open.end += text.length;
      index += text.length;
    } else {
      open.text += text;
    }
  }
  if (open) edits.push(open);
  return edits;
}

/**
 * Re-applies the change base → ours on top of theirs, like diff3. Returns null when both sides changed the same or
 * touching text, rather than guessing: fuzzy patching would happily apply an edit to merely similar words.
 */
export function threeWayMerge(base: string, ours: string, theirs: string): string | null {
  if (theirs === base || theirs === ours) return ours;
  if (ours === base) return theirs;
  const mine = editsBetween(base, ours);
  const others = editsBetween(base, theirs);
  for (const a of mine) for (const b of others) if (a.start <= b.end && b.start <= a.end) return null;
  let merged = '';
  let index = 0;
  for (const edit of [...mine, ...others].sort((a, b) => a.start - b.start)) {
    merged += base.slice(index, edit.start) + edit.text;
    index = edit.end;
  }
  return merged + base.slice(index);
}

export function countOccurrences(text: string, needle: string): number {
  let count = 0;
  for (let index = text.indexOf(needle); index !== -1; index = text.indexOf(needle, index + needle.length)) count += 1;
  return count;
}

export function replaceExact(text: string, path: string, oldString: string, newString: string, replaceAll: boolean): string {
  if (!oldString) throw new HttpError(400, 'old_string must not be empty. Use write_file to create a file or replace its whole content.');
  if (oldString === newString) throw new HttpError(400, 'old_string and new_string are identical, so there is nothing to change.');
  const count = countOccurrences(text, oldString);
  if (count === 0) {
    throw new HttpError(
      400,
      `old_string was not found in ${path}. It must match the file exactly, including whitespace and line breaks, and must not include the line-number prefixes shown by read_file. Re-read the file and try again.`,
    );
  }
  if (count > 1 && !replaceAll) {
    throw new HttpError(400, `old_string matches ${count} places in ${path}. Include more surrounding text to make it unique, or set replace_all to true.`);
  }
  // A replacer function keeps `$&`-style patterns in LaTeX (math!) from being interpreted.
  return replaceAll ? text.split(oldString).join(newString) : text.replace(oldString, () => newString);
}

export function unifiedDiff(path: string, before: string | null, after: string | null, maxLines = 200): string {
  const patch = createTwoFilesPatch(
    before === null ? '/dev/null' : `a/${path}`,
    after === null ? '/dev/null' : `b/${path}`,
    before ?? '',
    after ?? '',
    undefined,
    undefined,
    { context: 3 },
  );
  const lines = patch.split('\n').filter((line) => !line.startsWith('====') && !line.startsWith('Index:') && !line.startsWith('\\ No newline'));
  while (lines.length && lines.at(-1) === '') lines.pop();
  if (lines.length <= maxLines) return lines.join('\n');
  return [...lines.slice(0, maxLines), `… ${lines.length - maxLines} more diff lines not shown`].join('\n');
}

export function diffStats(before: string | null, after: string | null): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const part of diffLines(before ?? '', after ?? '')) {
    if (part.added) added += part.count ?? 0;
    else if (part.removed) removed += part.count ?? 0;
  }
  return { added, removed };
}

/** `cat -n` style numbering, matching what Claude Code's own Read tool shows. */
export function numberLines(text: string, offset = 1, limit = 2000): { body: string; total: number; from: number; to: number } {
  const lines = text.split('\n');
  if (text.endsWith('\n')) lines.pop();
  const total = lines.length;
  const from = Math.min(Math.max(1, offset), Math.max(1, total));
  const to = Math.min(total, from + Math.max(1, limit) - 1);
  const body = lines
    .slice(from - 1, to)
    .map((line, i) => `${String(from + i).padStart(6)}\t${line}`)
    .join('\n');
  return { body, total, from, to };
}
