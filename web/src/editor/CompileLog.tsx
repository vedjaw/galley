import { AlertTriangle, CheckCircle2, ChevronDown, ChevronUp, CircleAlert, Info, Loader2 } from 'lucide-react';
import { useState } from 'react';
import { timeAgo } from '../api.ts';
import type { Build, Diagnostic } from '../api.ts';

interface Props {
  build: Build | null;
  compiling: boolean;
  open: boolean;
  onToggle: () => void;
  onJump: (file: string | undefined, line: number) => void;
  logUrl: string;
}

const ICONS = { error: CircleAlert, warning: AlertTriangle, typesetting: Info };

function DiagnosticRow({ diagnostic, onJump }: { diagnostic: Diagnostic; onJump: Props['onJump'] }) {
  const Icon = ICONS[diagnostic.severity];
  const where = diagnostic.file ? `${diagnostic.file}${diagnostic.line ? `:${diagnostic.line}` : ''}` : diagnostic.line ? `line ${diagnostic.line}` : '';
  return (
    <div
      className={`diag diag-${diagnostic.severity}`}
      onClick={() => diagnostic.line && onJump(diagnostic.file, diagnostic.line)}
      title={diagnostic.line ? 'Jump to this line' : undefined}
    >
      <Icon size={15} />
      <div>
        <div>{diagnostic.message}</div>
        {where && <div className="where">{where}</div>}
        {diagnostic.context && <pre>{diagnostic.context}</pre>}
      </div>
    </div>
  );
}

export function CompileLog({ build, compiling, open, onToggle, onJump, logUrl }: Props) {
  const [showBoxes, setShowBoxes] = useState(false);
  const [rawLog, setRawLog] = useState<string | null>(null);

  let summary = 'Not compiled yet';
  let icon = <Info size={15} className="faint" />;
  if (compiling) {
    summary = 'Compiling…';
    icon = <Loader2 size={15} className="spin" />;
  } else if (build) {
    const parts = [];
    if (build.errors.length) parts.push(`${build.errors.length} error${build.errors.length === 1 ? '' : 's'}`);
    if (build.warnings.length) parts.push(`${build.warnings.length} warning${build.warnings.length === 1 ? '' : 's'}`);
    summary = build.status === 'success' && !parts.length ? 'Compiled without problems' : parts.join(', ') || 'Compiled';
    if (build.status === 'timeout') summary = 'Timed out';
    if (build.status === 'unavailable') summary = 'LaTeX is not installed on the server';
    icon = build.errors.length ? (
      <CircleAlert size={15} style={{ color: 'var(--danger)' }} />
    ) : build.warnings.length ? (
      <AlertTriangle size={15} style={{ color: 'var(--warning)' }} />
    ) : (
      <CheckCircle2 size={15} style={{ color: 'var(--success)' }} />
    );
  }

  async function toggleRaw() {
    if (rawLog !== null) return setRawLog(null);
    const response = await fetch(logUrl, { credentials: 'same-origin' });
    setRawLog(response.ok ? await response.text() : 'No log available yet.');
  }

  return (
    <div className="log-panel">
      <button className="log-summary" onClick={onToggle} aria-expanded={open}>
        {icon}
        <span>{summary}</span>
        <span className="spacer" />
        {build && !compiling && (
          <span className="faint small">
            {(build.durationMs / 1000).toFixed(1)} s · {build.compiledBy ? `${build.compiledBy}, ` : ''}
            {timeAgo(build.compiledAt)}
          </span>
        )}
        {open ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
      </button>
      {open && build && (
        <div className="log-body">
          {build.errors.map((diagnostic, i) => (
            <DiagnosticRow key={`e${i}`} diagnostic={diagnostic} onJump={onJump} />
          ))}
          {build.warnings.map((diagnostic, i) => (
            <DiagnosticRow key={`w${i}`} diagnostic={diagnostic} onJump={onJump} />
          ))}
          {build.typesetting.length > 0 && (
            <button className="btn btn-ghost btn-small" onClick={() => setShowBoxes((value) => !value)}>
              {showBoxes ? 'Hide' : 'Show'} {build.typesetting.length} overfull/underfull box warning{build.typesetting.length === 1 ? '' : 's'}
            </button>
          )}
          {showBoxes && build.typesetting.map((diagnostic, i) => <DiagnosticRow key={`t${i}`} diagnostic={diagnostic} onJump={onJump} />)}
          <div>
            <button className="btn btn-ghost btn-small" onClick={toggleRaw}>
              {rawLog === null ? 'Show raw log' : 'Hide raw log'}
            </button>
          </div>
          {rawLog !== null && <pre className="raw-log">{rawLog}</pre>}
        </div>
      )}
    </div>
  );
}
