export interface Diagnostic {
  severity: 'error' | 'warning' | 'typesetting';
  message: string;
  file?: string;
  line?: number;
  context?: string;
}

export interface ParsedLog {
  errors: Diagnostic[];
  warnings: Diagnostic[];
  typesetting: Diagnostic[];
  pages: number | null;
}

// Logs are produced with -file-line-error and max_print_line=10000, so messages are not wrapped.
const FILE_LINE_ERROR = /^(?:\.\/)?([^\s:()][^:()]*?\.[A-Za-z0-9]+):(\d+): (.*)$/;
const WARNING = /^(LaTeX|Package|Class|Module)\s+(?:([\w.\-/]+)\s+)?Warning:\s*(.*)$/;
const ENGINE_WARNING = /^(?:pdfTeX|XeTeX|LuaTeX|dvipdfmx)\s+warning(?:\s*\(([^)]*)\))?:\s*(.*)$/i;
const BADBOX = /^((?:Over|Under)full \\[hv]box \([^)]*\))(?:.*? at lines? (\d+)(?:--\d+)?)?/;
const INPUT_LINE = /on input line (\d+)/;
const OUTPUT_WRITTEN = /^Output written on .*?\((\d+) pages?/;
const OPENED_FILE = /\((?:\.\/)?([^\s()]+\.(?:tex|ltx))/g;
const NOISE = /^(Emergency stop|==> Fatal error occurred|Fatal error occurred)/;

function contextAfter(lines: string[], index: number): string | undefined {
  const context: string[] = [];
  for (let i = index + 1; i < Math.min(lines.length, index + 8); i++) {
    const line = lines[i];
    if (!line.trim() || /^(?:\.\/)?[^\s:]+:\d+: /.test(line) || line.startsWith('! ')) break;
    context.push(line);
    if (/^l\.\d+/.test(line)) {
      if (lines[i + 1]?.trim()) context.push(lines[i + 1]);
      break;
    }
  }
  return context.length ? context.join('\n') : undefined;
}

function lineReferenceAfter(lines: string[], index: number): number | undefined {
  for (let i = index + 1; i < Math.min(lines.length, index + 12); i++) {
    const match = /^l\.(\d+)/.exec(lines[i]);
    if (match) return Number(match[1]);
  }
  return undefined;
}

export function parseLatexLog(log: string, projectPaths: Set<string>): ParsedLog {
  const lines = log.split(/\r?\n/);
  const result: ParsedLog = { errors: [], warnings: [], typesetting: [], pages: null };
  let currentFile: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Heuristic: remember the last project file TeX opened, for warnings that carry only a line number.
    for (const match of line.matchAll(OPENED_FILE)) if (projectPaths.has(match[1])) currentFile = match[1];

    const fileLine = FILE_LINE_ERROR.exec(line);
    if (fileLine) {
      result.errors.push({ severity: 'error', file: fileLine[1], line: Number(fileLine[2]), message: fileLine[3], context: contextAfter(lines, i) });
      continue;
    }
    if (line.startsWith('! ')) {
      result.errors.push({ severity: 'error', message: line.slice(2).trim(), file: currentFile, line: lineReferenceAfter(lines, i), context: contextAfter(lines, i) });
      continue;
    }
    const warning = WARNING.exec(line);
    if (warning) {
      const [, kind, name, first] = warning;
      let message = first;
      while (name && lines[i + 1]?.startsWith(`(${name})`)) message += ` ${lines[++i].slice(name.length + 2).trim()}`;
      const lineNumber = INPUT_LINE.exec(message);
      result.warnings.push({
        severity: 'warning',
        message: kind !== 'LaTeX' && name ? `${name}: ${message}` : message,
        file: currentFile,
        line: lineNumber ? Number(lineNumber[1]) : undefined,
      });
      continue;
    }
    const engineWarning = ENGINE_WARNING.exec(line);
    if (engineWarning) {
      result.warnings.push({ severity: 'warning', message: engineWarning[2], file: currentFile });
      continue;
    }
    const badbox = BADBOX.exec(line);
    if (badbox) {
      result.typesetting.push({ severity: 'typesetting', message: badbox[1], file: currentFile, line: badbox[2] ? Number(badbox[2]) : undefined });
      continue;
    }
    const output = OUTPUT_WRITTEN.exec(line);
    if (output) result.pages = Number(output[1]);
    else if (line.startsWith('No pages of output')) result.pages = 0;
  }

  if (result.errors.some((error) => !NOISE.test(error.message))) {
    result.errors = result.errors.filter((error) => !NOISE.test(error.message));
  }
  return result;
}

/** Problems reported by BibTeX (.blg) or Biber (.blg) that LaTeX itself does not surface clearly. */
export function parseBibliographyLog(blg: string): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const line of blg.split(/\r?\n/)) {
    const biber = /\b(ERROR|WARN) - (.*)$/.exec(line);
    if (biber) {
      diagnostics.push({ severity: biber[1] === 'ERROR' ? 'error' : 'warning', message: `Biber: ${biber[2]}` });
    } else if (/^(I couldn't open|I found no|Illegal, another \\bib|Repeated entry)/.test(line)) {
      diagnostics.push({ severity: 'error', message: `BibTeX: ${line.trim()}` });
    } else if (line.startsWith('Warning--')) {
      diagnostics.push({ severity: 'warning', message: `BibTeX: ${line.slice('Warning--'.length).trim()}` });
    }
  }
  return diagnostics;
}
