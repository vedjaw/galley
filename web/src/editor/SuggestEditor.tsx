import { history, historyKeymap } from '@codemirror/commands';
import { unifiedMergeView } from '@codemirror/merge';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { useEffect, useRef } from 'react';
import { editorBase, latexAutocomplete } from './latex.ts';

interface Props {
  /** The text suggesting started from. Changes against it are marked as they will be in the review. */
  base: string;
  /** The suggestion so far, when coming back to the file. */
  initial: string;
  getCitationKeys: () => string[];
  onChange: (text: string) => void;
}

/**
 * A private editor for suggesting changes: nothing typed here reaches the shared document. The page sends the text
 * as a suggestion, which changes the file only once someone who can edit accepts it. Remount it (by key) per file.
 */
export function SuggestEditor(props: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  latest.current = props;

  useEffect(() => {
    const { base, initial } = latest.current;
    const view = new EditorView({
      parent: hostRef.current!,
      state: EditorState.create({
        doc: initial,
        extensions: [
          editorBase(),
          history(),
          keymap.of(historyKeymap),
          latexAutocomplete(() => latest.current.getCitationKeys()),
          unifiedMergeView({ original: base, mergeControls: false, gutter: true, highlightChanges: true }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) latest.current.onChange(update.state.doc.toString());
          }),
        ],
      }),
    });
    view.focus();
    return () => view.destroy();
  }, []);

  return <div className="editor-host" ref={hostRef} />;
}
