import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete';
import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import { defaultKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, HighlightStyle, indentOnInput, StreamLanguage, syntaxHighlighting } from '@codemirror/language';
import { stex } from '@codemirror/legacy-modes/mode/stex';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import { EditorState, StateEffect, StateField } from '@codemirror/state';
import type { Extension } from '@codemirror/state';
import {
  crosshairCursor,
  Decoration,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from '@codemirror/view';
import { tags } from '@lezer/highlight';

const latexLanguage = StreamLanguage.define({
  ...stex,
  languageData: { commentTokens: { line: '%' }, closeBrackets: { brackets: ['(', '[', '{', '$'] } },
});

const latexHighlight = HighlightStyle.define([
  { tag: tags.tagName, color: 'var(--syn-command)' },
  { tag: tags.keyword, color: 'var(--syn-keyword)' },
  { tag: [tags.atom, tags.special(tags.variableName)], color: 'var(--syn-atom)' },
  { tag: tags.comment, color: 'var(--syn-comment)', fontStyle: 'italic' },
  { tag: tags.number, color: 'var(--syn-number)' },
  { tag: tags.bracket, color: 'var(--syn-bracket)' },
  { tag: tags.invalid, color: 'var(--syn-error)' },
]);

const flashEffect = StateEffect.define<number | null>();
const flashField = StateField.define({
  create: () => Decoration.none,
  update(decorations, transaction) {
    decorations = decorations.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (effect.is(flashEffect)) {
        decorations = effect.value === null ? Decoration.none : Decoration.set([Decoration.line({ class: 'cm-flash-line' }).range(effect.value)]);
      }
    }
    return decorations;
  },
  provide: (field) => EditorView.decorations.from(field),
});

/** Moves the cursor to a line, centres it and briefly highlights it (used by "jump to error"). */
export function revealLine(view: EditorView, lineNumber: number): void {
  const line = view.state.doc.line(Math.min(Math.max(1, lineNumber), view.state.doc.lines));
  view.dispatch({
    selection: { anchor: line.from },
    effects: [EditorView.scrollIntoView(line.from, { y: 'center' }), flashEffect.of(line.from)],
  });
  view.focus();
  setTimeout(() => view.dispatch({ effects: flashEffect.of(null) }), 1500);
}

/** Editor setup shared by the live editor and the review editor. Undo history is added by the caller. */
export function editorBase(): Extension[] {
  return [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    syntaxHighlighting(latexHighlight),
    bracketMatching(),
    closeBrackets(),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    EditorView.lineWrapping,
    // Colours come from CSS variables; this tells CodeMirror (and the merge view) which base theme to use.
    EditorView.darkTheme.of(window.matchMedia('(prefers-color-scheme: dark)').matches),
    flashField,
    keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...completionKeymap, indentWithTab]),
    latexLanguage,
  ];
}

const COMMANDS = [
  'section', 'subsection', 'subsubsection', 'paragraph', 'chapter', 'part', 'label', 'ref', 'eqref', 'cref', 'autoref', 'pageref',
  'cite', 'citep', 'citet', 'textbf', 'textit', 'emph', 'underline', 'texttt', 'textsc', 'textrm', 'footnote', 'url', 'href',
  'includegraphics', 'caption', 'centering', 'item', 'begin', 'end', 'frac', 'dfrac', 'sqrt', 'sum', 'int', 'prod', 'lim',
  'infty', 'partial', 'nabla', 'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'varepsilon', 'theta', 'lambda', 'mu', 'pi',
  'sigma', 'phi', 'varphi', 'omega', 'Gamma', 'Delta', 'Omega', 'mathbb', 'mathcal', 'mathrm', 'mathbf', 'operatorname',
  'left', 'right', 'cdot', 'cdots', 'ldots', 'times', 'leq', 'geq', 'neq', 'approx', 'equiv', 'in', 'notin', 'subset',
  'subseteq', 'cup', 'cap', 'to', 'mapsto', 'rightarrow', 'Rightarrow', 'iff', 'forall', 'exists', 'usepackage',
  'documentclass', 'title', 'author', 'date', 'maketitle', 'tableofcontents', 'newcommand', 'renewcommand', 'input',
  'include', 'bibliography', 'bibliographystyle', 'printbibliography', 'addbibresource', 'hline', 'toprule', 'midrule',
  'bottomrule', 'multicolumn', 'vspace', 'hspace', 'newpage', 'clearpage', 'noindent', 'quad', 'qquad', 'text', 'today',
  'appendix', 'textwidth', 'linewidth', 'small', 'large', 'Large', 'tiny', 'footnotesize', 'normalsize',
];

const ENVIRONMENTS = [
  'document', 'abstract', 'figure', 'figure*', 'table', 'table*', 'tabular', 'equation', 'equation*', 'align', 'align*',
  'gather', 'multline', 'split', 'cases', 'itemize', 'enumerate', 'description', 'center', 'theorem', 'lemma', 'corollary',
  'proof', 'definition', 'remark', 'example', 'quote', 'verbatim', 'minipage', 'frame', 'matrix', 'pmatrix', 'bmatrix',
  'thebibliography', 'tikzpicture', 'algorithm', 'lstlisting', 'subfigure',
];

const commandOptions: Completion[] = COMMANDS.map((label) => ({ label, type: 'keyword' }));

function environmentOption(name: string): Completion {
  return {
    label: name,
    type: 'type',
    apply: (view, _completion, from, to) => {
      const closing = view.state.sliceDoc(to, to + 1) === '}' ? 1 : 0;
      const indent = /^\s*/.exec(view.state.doc.lineAt(from).text)![0];
      const insert = `${name}}\n${indent}  \n${indent}\\end{${name}}`;
      view.dispatch({ changes: { from, to: to + closing, insert }, selection: { anchor: from + name.length + 2 + indent.length + 2 } });
    },
  };
}

function latexCompletions(getCitationKeys: () => string[]) {
  return (context: CompletionContext): CompletionResult | null => {
    const environment = context.matchBefore(/\\begin\{[\w*]*$/);
    if (environment) {
      return { from: environment.from + 7, options: ENVIRONMENTS.map(environmentOption), validFor: /^[\w*]*$/ };
    }
    const reference = context.matchBefore(/\\(?:eq|auto|page|c|C|name)?ref\{[^}]*$/);
    if (reference) {
      const labels = new Set<string>();
      for (const match of context.state.doc.toString().matchAll(/\\label\{([^}]+)\}/g)) labels.add(match[1]);
      return { from: reference.from + reference.text.indexOf('{') + 1, options: [...labels].map((label) => ({ label, type: 'variable' })) };
    }
    const citation = context.matchBefore(/\\(?:cite[tp]?|citeauthor|citeyear|parencite|textcite|autocite|footcite)\*?(?:\[[^\]]*\])*\{[^}]*$/);
    if (citation) {
      const from = citation.from + Math.max(citation.text.lastIndexOf('{'), citation.text.lastIndexOf(',')) + 1;
      return { from, options: getCitationKeys().map((key) => ({ label: key, type: 'text' })), validFor: /^[^,}\s]*$/ };
    }
    const command = context.matchBefore(/\\[a-zA-Z]*$/);
    if (command && (command.text.length > 1 || context.explicit)) {
      return { from: command.from + 1, options: commandOptions, validFor: /^[a-zA-Z]*$/ };
    }
    return null;
  };
}

export function latexAutocomplete(getCitationKeys: () => string[]): Extension {
  return autocompletion({ override: [latexCompletions(getCitationKeys)], icons: false });
}

export function citationKeys(bib: string): string[] {
  return [...bib.matchAll(/@\w+\s*\{\s*([^,\s]+)\s*,/g)].map((match) => match[1]);
}
