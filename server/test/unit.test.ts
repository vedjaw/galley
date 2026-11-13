import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { parseBibliographyLog, parseLatexLog } from '../src/logparser.ts';
import { applyTextChange, numberLines, replaceExact, threeWayMerge } from '../src/textops.ts';
import { normalizePath } from '../src/util.ts';
import { findClickedText, refineLine } from '../../web/src/editor/synctex.ts';

describe('PDF click refinement', () => {
  it('moves to the clicked words when SyncTeX reports where a title or macro argument ended', () => {
    const source = [
      '\\title{Sparse Lattice Methods}',
      '\\begin{document}',
      '\\maketitle',
      '\\rev{First words of a long',
      'revised paragraph that ends',
      'here.}',
      '% Sparse lattice, in a comment',
    ].join('\n');
    // \maketitle typesets the title, and every word of \rev{…} is reported at its closing brace.
    expect(refineLine(source, 3, { word: 'Sparse', before: '', after: ' Lattice Methods' })).toBe(1);
    expect(refineLine(source, 6, { word: 'revised', before: 'of a long ', after: ' paragraph that' })).toBe(5);
    expect(refineLine(source, 6, { word: 'absent', before: '', after: '' })).toBe(6);
  });

  it('finds references in .bib files despite case-protecting braces and hyphenation', () => {
    const bib = '@article{key,\n  title = {Graph {L}attices for Retention},\n}';
    expect(findClickedText(bib, { word: 'Lattices', before: 'Graph ', after: ' for' }, 1)).toBe(2);
    expect(findClickedText(bib, { word: 'Reten', before: 'for ', after: '-' }, 1)).toBe(2);
  });
});

describe('textops', () => {
  it('applies minimal changes to a Y.Text', () => {
    const doc = new Y.Doc();
    const text = doc.getText('content');
    text.insert(0, 'Hello world\nsecond line\n');
    applyTextChange(text, text.toString(), 'Hello brave world\nline two\n');
    expect(text.toString()).toBe('Hello brave world\nline two\n');
  });

  it('merges independent changes and refuses conflicting ones', () => {
    const base = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n';
    const ours = base.replace('two', 'TWO');
    expect(threeWayMerge(base, ours, base.replace('six', 'SIX'))).toBe('one\nTWO\nthree\nfour\nfive\nSIX\nseven\n');
    expect(threeWayMerge('a b c', 'a X c', 'completely different text')).toBeNull();
    // Both sides changed the same word: a conflict, not a guess applied to the similar text.
    expect(threeWayMerge('\\section{Method}', '\\section{Methods}', '\\section{Methodology}')).toBeNull();
    expect(threeWayMerge('The cat sat.', 'The dog sat.', 'The cat sat down.')).toBe('The dog sat down.');
  });

  it('replaces literally, even with $ patterns', () => {
    expect(replaceExact('x = 1', 'f', 'x = 1', '$& and $1', false)).toBe('$& and $1');
    expect(() => replaceExact('a a', 'f', 'a', 'b', false)).toThrow(/matches 2 places/);
    expect(replaceExact('a a', 'f', 'a', 'b', true)).toBe('b b');
  });

  it('numbers lines like cat -n', () => {
    expect(numberLines('a\nb\nc\n', 2, 1)).toEqual({ body: '     2\tb', total: 3, from: 2, to: 2 });
  });

  it('normalizes and rejects paths', () => {
    expect(normalizePath('./chapters/intro.tex')).toBe('chapters/intro.tex');
    expect(() => normalizePath('chapters/../../x')).toThrow();
    expect(() => normalizePath('.latexmkrc')).toThrow();
  });
});

describe('log parsing', () => {
  it('extracts errors, warnings, boxes and page count', () => {
    const log = [
      '(./main.tex',
      'LaTeX2e <2025-06-01>',
      '(./chapters/intro.tex',
      './chapters/intro.tex:7: Undefined control sequence.',
      'l.7 \\foo',
      '         bar',
      '',
      'Package natbib Warning: Citation `x\' on page 1 undefined on input line 9.',
      'LaTeX Warning: Reference `fig:a\' on page 2 undefined on input line 30.',
      'Overfull \\hbox (12.3pt too wide) in paragraph at lines 40--42',
      ')',
      'Output written on main.pdf (3 pages, 12345 bytes).',
    ].join('\n');
    const parsed = parseLatexLog(log, new Set(['main.tex', 'chapters/intro.tex']));
    expect(parsed.errors).toEqual([
      { severity: 'error', file: 'chapters/intro.tex', line: 7, message: 'Undefined control sequence.', context: 'l.7 \\foo\n         bar' },
    ]);
    expect(parsed.warnings.map((w) => [w.message.slice(0, 16), w.line])).toEqual([
      ['natbib: Citation', 9],
      ['Reference `fig:a', 30],
    ]);
    expect(parsed.typesetting[0]).toMatchObject({ message: 'Overfull \\hbox (12.3pt too wide)', line: 40 });
    expect(parsed.pages).toBe(3);
  });

  it('reads BibTeX and Biber problems', () => {
    const problems = parseBibliographyLog("I couldn't open database file refs.bib\nWarning--I didn't find a database entry for \"x\"\n[12] Biber.pm:123> ERROR - bad entry");
    expect(problems.map((p) => p.severity)).toEqual(['error', 'warning', 'error']);
  });
});
