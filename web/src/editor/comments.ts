import { Prec, StateEffect, StateField } from '@codemirror/state';
import type { EditorState, Extension } from '@codemirror/state';
import { Decoration, EditorView, keymap, showTooltip } from '@codemirror/view';
import type { DecorationSet, Tooltip } from '@codemirror/view';
import * as Y from 'yjs';

/** A comment thread's passage, in the editor's document. */
export interface CommentRange {
  id: string;
  from: number;
  to: number;
}

export interface Selection {
  from: number;
  to: number;
  quote: string;
}

export const setCommentRanges = StateEffect.define<{ ranges: CommentRange[]; activeId: string | null }>();

/** Highlights for comment threads; they map through edits until the next setCommentRanges. */
const commentMarks = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, tr) {
    marks = marks.map(tr.changes);
    for (const effect of tr.effects) {
      if (!effect.is(setCommentRanges)) continue;
      const { ranges, activeId } = effect.value;
      marks = Decoration.set(
        ranges
          .filter((range) => range.to > range.from)
          .map((range) =>
            Decoration.mark({
              class: range.id === activeId ? 'cm-comment cm-comment-active' : 'cm-comment',
              attributes: { 'data-thread': range.id },
            }).range(range.from, range.to),
          ),
        true,
      );
    }
    return marks;
  },
  provide: (field) => EditorView.decorations.from(field),
});

function threadRanges(state: EditorState): (CommentRange & { size: number })[] {
  const ranges: (CommentRange & { size: number })[] = [];
  state.field(commentMarks).between(0, state.doc.length, (from, to, value) => {
    const id = value.spec.attributes?.['data-thread'];
    if (id) ranges.push({ id, from, to, size: to - from });
  });
  return ranges;
}

/** The thread at a document position; the innermost one when passages overlap. */
export function commentAt(state: EditorState, pos: number): string | null {
  const hits = threadRanges(state).filter((range) => range.from <= pos && pos <= range.to);
  return hits.sort((a, b) => a.size - b.size)[0]?.id ?? null;
}

/** Scrolls a thread's passage into view. False when the thread has no passage in this document. */
export function revealComment(view: EditorView, id: string): boolean {
  const range = threadRanges(view.state).find((item) => item.id === id);
  if (!range) return false;
  view.dispatch({ effects: EditorView.scrollIntoView(range.from, { y: 'center' }) });
  return true;
}

/** Where an anchor stored by the server is in a Yjs document, or null if the document doesn't know it. */
export function resolveAnchor(ydoc: Y.Doc, encoded: string): number | null {
  try {
    const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
    return Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(bytes), ydoc)?.index ?? null;
  } catch {
    return null;
  }
}

function selectionTooltip(state: EditorState, start: (view: EditorView) => boolean): readonly Tooltip[] {
  const range = state.selection.main;
  if (range.empty) return [];
  return [
    {
      pos: range.from,
      above: true,
      arrow: false,
      create: (view) => {
        const dom = document.createElement('button');
        dom.type = 'button';
        dom.className = 'comment-add-btn';
        dom.textContent = 'Comment';
        dom.title = 'Comment on the selected text (⌘⌥M / Ctrl+Alt+M)';
        // mousedown, and no default, so the editor keeps its selection.
        dom.addEventListener('mousedown', (event) => {
          event.preventDefault();
          start(view);
        });
        return { dom, class: 'cm-comment-tooltip' };
      },
    },
  ];
}

/**
 * Comment highlights, plus a Comment button above any selection (also Mod-Alt-m). `onLines` reports each thread's
 * current line whenever edits move one.
 */
export function commentExtension(onComment: (selection: Selection) => void, onLines: (lines: Record<string, number>) => void): Extension {
  let reported = '';
  const reportLines = EditorView.updateListener.of((update) => {
    if (!update.docChanged && !update.transactions.some((tr) => tr.effects.some((effect) => effect.is(setCommentRanges)))) return;
    const lines = Object.fromEntries(threadRanges(update.state).map((range) => [range.id, update.state.doc.lineAt(range.from).number]));
    const key = JSON.stringify(lines);
    if (key === reported) return;
    reported = key;
    onLines(lines);
  });
  const start = (view: EditorView) => {
    const { from, to } = view.state.selection.main;
    if (from === to) return false;
    onComment({ from, to, quote: view.state.sliceDoc(from, to) });
    return true;
  };
  const tooltip = StateField.define<readonly Tooltip[]>({
    create: (state) => selectionTooltip(state, start),
    update: (tooltips, tr) => (tr.docChanged || tr.selection ? selectionTooltip(tr.state, start) : tooltips),
    provide: (field) => showTooltip.computeN([field], (state) => state.field(field)),
  });
  return [commentMarks, tooltip, reportLines, Prec.high(keymap.of([{ key: 'Mod-Alt-m', run: start }]))];
}
