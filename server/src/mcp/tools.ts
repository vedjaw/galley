import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Role } from '../access.ts';
import { canEdit, getProjectAccess } from '../access.ts';
import type { TokenAuth } from '../auth.ts';
import { buildProject } from '../builds.ts';
import { readText } from '../collab.ts';
import type { ThreadView } from '../comments.ts';
import { addReply, createThread, listThreads, setResolved } from '../comments.ts';
import { db } from '../db.ts';
import type { Diagnostic } from '../logparser.ts';
import type { Actor, ChangeOutcome, ProposalStatus } from '../proposals.ts';
import { authorOverrides, authorView, listProposals, proposeChange, waitForResolution, withdrawProposal } from '../proposals.ts';
import type { Project } from '../store.ts';
import { getFileByPath, listFiles } from '../store.ts';
import { numberLines, replaceExact } from '../textops.ts';
import { HttpError, MAX_TEXT_BYTES, normalizeNewlines, normalizePath } from '../util.ts';

const INSTRUCTIONS = `Galley hosts LaTeX projects that people edit together in a web editor. Use these tools to read and change those projects directly instead of operating a browser.

Typical workflow:
1. list_projects, then list_files / read_file / search to understand the project.
2. Change files with edit_file (replace an exact string, which must match the file exactly once unless replace_all is set), write_file (create or replace a whole file) or delete_file. Always read a file before editing it.
3. Run compile and fix any errors it reports.
4. In projects whose AI edits are "held for review", each change becomes a suggestion that a person accepts or rejects in Galley. Your later edits to the same file join the same pending suggestion, and read_file, search and compile already include your pending suggestions. Share the review link with the user and call get_review_status (optionally with wait_seconds) to learn the outcome.
5. People leave comments on passages of the text. Read them with list_comments, answer with reply_to_comment, and call resolve_comment once you have addressed one. add_comment attaches your own comment to an exact passage without changing the file.

read_file prefixes each line with its line number and a tab; never include that prefix in old_string.`;

interface McpContext {
  auth: TokenAuth;
  baseUrl: string;
}

const projectParam = z.string().min(1).describe('Project id (preferred) or exact project name, as shown by list_projects');
const pathParam = z.string().min(1).describe('File path relative to the project root, e.g. "main.tex" or "chapters/intro.tex"');
const summaryParam = z.string().max(500).optional().describe('One short sentence telling the reviewer what this change does and why');

function reply(text: string, isError = false): CallToolResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError } : {}) };
}

async function run(task: () => Promise<string>): Promise<CallToolResult> {
  try {
    return reply(await task());
  } catch (error) {
    if (error instanceof HttpError) return reply(error.message, true);
    console.error('[mcp] tool failed:', error);
    return reply('Galley hit an unexpected server error while running this tool.', true);
  }
}

const size = (bytes: number) => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`);

function ago(date: Date | string | null): string {
  if (!date) return '';
  const minutes = Math.round((Date.now() - new Date(date).getTime()) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
}

const editMode = (project: Pick<Project, 'ai_edit_mode'>) =>
  project.ai_edit_mode === 'review' ? 'held for review by a person' : 'applied directly (no review)';

function formatThread(thread: ThreadView): string {
  const quote = thread.quote.length > 120 ? `${thread.quote.slice(0, 120)}…` : thread.quote;
  const where =
    thread.path === null
      ? 'general comment on the whole project'
      : `${thread.detached ? `${thread.path} (the text it was on has been deleted)` : `${thread.path}:${thread.line}`}, on ${JSON.stringify(quote)}`;
  const status = thread.resolved ? ` — RESOLVED${thread.resolved_by_name ? ` by ${thread.resolved_by_name}` : ''}` : '';
  return [
    `[thread ${thread.id}] ${where}${status}`,
    ...thread.comments.map((comment) => {
      const author = comment.client_label ? `${comment.client_label} (${comment.author_name})` : comment.author_name;
      return `  ${author}, ${ago(comment.created_at)}: ${comment.body.split('\n').join('\n    ')}`;
    }),
  ].join('\n');
}

function formatDiagnostic(diagnostic: Diagnostic): string {
  const where = diagnostic.file ? `${diagnostic.file}${diagnostic.line ? `:${diagnostic.line}` : ''}: ` : diagnostic.line ? `line ${diagnostic.line}: ` : '';
  const context = diagnostic.context ? `\n${diagnostic.context.split('\n').map((line) => `    ${line}`).join('\n')}` : '';
  return `- ${where}${diagnostic.message}${context}`;
}

export function createMcpServer({ auth, baseUrl }: McpContext): McpServer {
  const server = new McpServer({ name: 'galley', version: '0.1.0' }, { instructions: INSTRUCTIONS });
  const user = auth.user;
  const actor: Actor = { user, clientLabel: auth.tokenName };
  const projectUrl = (projectId: string, proposalId?: string) =>
    `${baseUrl}/project/${projectId}${proposalId ? `?review=${encodeURIComponent(proposalId)}` : ''}`;

  async function resolveProject(ref: string): Promise<{ project: Project; role: Role }> {
    const direct = await getProjectAccess(ref.trim(), user.id);
    if (direct) return direct;
    const matches = await db.query<{ id: string }>(
      `SELECT p.id FROM projects p JOIN project_members m ON m.project_id = p.id AND m.user_id = $1
       WHERE lower(p.name) = lower($2)`,
      [user.id, ref.trim()],
    );
    if (matches.length === 1) return (await getProjectAccess(matches[0].id, user.id))!;
    if (matches.length > 1) throw new HttpError(400, `More than one project is named "${ref}". Pass the project id from list_projects instead.`);
    throw new HttpError(404, `No project matches "${ref}". Call list_projects to see the projects you can access.`);
  }

  async function editableProject(ref: string): Promise<Project> {
    const { project, role } = await resolveProject(ref);
    if (!canEdit(role)) throw new HttpError(403, `You have view-only access to "${project.name}", so you cannot change it.`);
    return project;
  }

  function describe(project: Project, outcome: ChangeOutcome): string {
    if (outcome.mode === 'direct') {
      return `Applied to ${outcome.path} in "${project.name}" (this project applies AI edits directly). Collaborators see the change immediately.\n\n\`\`\`diff\n${outcome.diff}\n\`\`\``;
    }
    if (!outcome.proposal) return outcome.note ?? 'There is no pending change left for this file.';
    return [
      `Suggested change to ${outcome.path} recorded (change id ${outcome.proposal.id}). It is NOT applied yet: someone with edit access must accept it in Galley.`,
      `Review link: ${projectUrl(project.id, outcome.proposal.id)}`,
      `Further edits to ${outcome.path} join this same pending change, and read_file, search and compile already include it. Call get_review_status to learn the decision.`,
      '',
      'Diff of this edit:',
      '```diff',
      outcome.diff,
      '```',
    ].join('\n');
  }

  server.registerTool(
    'list_projects',
    {
      title: 'List projects',
      description: 'List the LaTeX projects you can access in Galley, with your role and whether AI edits are applied directly or held for review.',
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () =>
      run(async () => {
        const rows = await db.query<Project & { role: Role; mine: number }>(
          `SELECT p.*, m.role,
                  (SELECT count(*)::int FROM proposals x WHERE x.project_id = p.id AND x.author_id = $1 AND x.status = 'pending') AS mine
           FROM projects p JOIN project_members m ON m.project_id = p.id AND m.user_id = $1
           ORDER BY p.updated_at DESC`,
          [user.id],
        );
        if (!rows.length) return `You have no projects yet. Create one at ${baseUrl}`;
        return [
          `${rows.length} project${rows.length === 1 ? '' : 's'}:`,
          ...rows.map(
            (row) =>
              `- "${row.name}" (id: ${row.id}) — your role: ${row.role}; main file: ${row.main_file}; compiler: ${row.compiler}; AI edits: ${editMode(row)}` +
              (row.mine ? `; ${row.mine} pending change${row.mine === 1 ? '' : 's'} from you` : ''),
          ),
        ].join('\n');
      }),
  );

  server.registerTool(
    'list_files',
    {
      title: 'List files',
      description: 'List the files in a project with their sizes, marking files that have your pending (unreviewed) changes.',
      inputSchema: { project: projectParam },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ project: ref }) =>
      run(async () => {
        const { project, role } = await resolveProject(ref);
        const files = await listFiles(project.id);
        const pending = new Map((await listProposals(project.id, { status: 'pending', authorId: user.id, viaMcp: true })).map((p) => [p.path, p]));
        const lines = files.map((file) => {
          const mine = pending.get(file.path);
          const mark = mine ? (mine.kind === 'delete' ? '  [you proposed deleting it]' : '  [has your pending change]') : '';
          return `${file.path}  (${file.kind === 'binary' ? 'binary, ' : ''}${size(file.size)})${mark}`;
        });
        for (const proposal of pending.values()) {
          if (proposal.kind === 'create') lines.push(`${proposal.path}  [new file you proposed; not created yet]`);
        }
        return [
          `Project "${project.name}" (id: ${project.id}). Your role: ${role}. Main file: ${project.main_file}. Compiler: ${project.compiler}. AI edits: ${editMode(project)}.`,
          `${files.length} file${files.length === 1 ? '' : 's'}:`,
          ...lines,
        ].join('\n');
      }),
  );

  server.registerTool(
    'read_file',
    {
      title: 'Read file',
      description:
        'Read a text file. Each line is prefixed with its line number and a tab (like cat -n). By default the result includes your pending, not-yet-reviewed changes; pass version "live" to see exactly what collaborators currently see.',
      inputSchema: {
        project: projectParam,
        path: pathParam,
        offset: z.number().int().min(1).optional().describe('First line to return (1-based)'),
        limit: z.number().int().min(1).max(5000).optional().describe('Maximum number of lines to return (default 2000)'),
        version: z.enum(['yours', 'live']).optional().describe('"yours" (default) includes your pending changes; "live" shows the shared document'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ project: ref, path: rawPath, offset, limit, version }) =>
      run(async () => {
        const path = normalizePath(rawPath);
        const { project } = await resolveProject(ref);
        let text: string;
        let note = '';
        if (version === 'live') {
          const file = await getFileByPath(project.id, path);
          if (!file) throw new HttpError(404, `${path} does not exist in "${project.name}". Use list_files to see the files.`);
          if (file.kind === 'binary') return `${path} is a binary file (${size(file.size)}) and cannot be shown as text.`;
          text = await readText(file.id);
        } else {
          const view = await authorView(project.id, path, user.id);
          if (view.file?.kind === 'binary') return `${path} is a binary file (${size(view.file.size)}) and cannot be shown as text.`;
          if (view.text === null) {
            if (view.pending?.kind === 'delete') throw new HttpError(404, `You have a pending change that deletes ${path}. Use discard_change to keep the file.`);
            throw new HttpError(404, `${path} does not exist in "${project.name}". Use list_files to see the files.`);
          }
          text = view.text;
          if (view.pending) note = ' Includes your pending change (not reviewed yet); pass version "live" to see the shared document.';
        }
        const { body, total, from, to } = numberLines(text, offset, limit);
        if (total === 0) return `${path} is empty.${note}`;
        return `${path}: lines ${from}-${to} of ${total}.${note}\n${body}`;
      }),
  );

  server.registerTool(
    'search',
    {
      title: 'Search project',
      description: 'Search every text file in a project for a string or regular expression. Returns matching lines as path:line: text (your pending changes included).',
      inputSchema: {
        project: projectParam,
        query: z.string().min(1).max(500).describe('Text to find (or a JavaScript regular expression when regex is true)'),
        regex: z.boolean().optional(),
        ignore_case: z.boolean().optional(),
        path_prefix: z.string().optional().describe('Only search files whose path starts with this, e.g. "chapters/"'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ project: ref, query, regex, ignore_case, path_prefix }) =>
      run(async () => {
        const { project } = await resolveProject(ref);
        let matches: (line: string) => boolean;
        if (regex) {
          let pattern: RegExp;
          try {
            pattern = new RegExp(query, ignore_case ? 'i' : '');
          } catch (error) {
            throw new HttpError(400, `Invalid regular expression: ${(error as Error).message}`);
          }
          matches = (line) => pattern.test(line);
        } else {
          const needle = ignore_case ? query.toLowerCase() : query;
          matches = (line) => (ignore_case ? line.toLowerCase() : line).includes(needle);
        }
        const overrides = await authorOverrides(project.id, user.id);
        const files = new Map((await listFiles(project.id)).filter((file) => file.kind === 'text').map((file) => [file.path, file.id]));
        const paths = [...new Set([...files.keys(), ...overrides.keys()])].filter((path) => !path_prefix || path.startsWith(path_prefix)).sort();
        const results: string[] = [];
        for (const path of paths) {
          const content = overrides.has(path) ? overrides.get(path) : await readText(files.get(path)!);
          if (content == null) continue;
          content.split('\n').forEach((line, index) => {
            if (results.length < 200 && matches(line)) results.push(`${path}:${index + 1}: ${line.length > 300 ? `${line.slice(0, 300)}…` : line}`);
          });
          if (results.length >= 200) break;
        }
        if (!results.length) return `No matches for ${JSON.stringify(query)} in "${project.name}".`;
        return `${results.length}${results.length >= 200 ? '+' : ''} matching line${results.length === 1 ? '' : 's'}:\n${results.join('\n')}`;
      }),
  );

  server.registerTool(
    'edit_file',
    {
      title: 'Edit file',
      description:
        'Replace an exact string in a text file. old_string must match the file exactly (including whitespace and line breaks, without read_file line-number prefixes) and be unique unless replace_all is true. In projects that hold AI edits for review, the edit becomes (or joins) your pending suggestion for this file and only takes effect once a person accepts it.',
      inputSchema: {
        project: projectParam,
        path: pathParam,
        old_string: z.string().describe('Exact text to replace'),
        new_string: z.string().describe('Replacement text'),
        replace_all: z.boolean().optional().describe('Replace every occurrence instead of requiring a unique match'),
        summary: summaryParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ project: ref, path: rawPath, old_string, new_string, replace_all, summary }) =>
      run(async () => {
        const project = await editableProject(ref);
        const path = normalizePath(rawPath);
        const outcome = await proposeChange(
          project,
          actor,
          path,
          (current) => {
            if (current === null) throw new HttpError(404, `${path} does not exist in "${project.name}". Use write_file to create it.`);
            return replaceExact(current, path, normalizeNewlines(old_string), normalizeNewlines(new_string), replace_all ?? false);
          },
          summary,
        );
        return describe(project, outcome);
      }),
  );

  server.registerTool(
    'write_file',
    {
      title: 'Write file',
      description:
        'Create a new text file, or replace the entire content of an existing one. Prefer edit_file for changes to existing files. Subject to review like edit_file.',
      inputSchema: { project: projectParam, path: pathParam, content: z.string().describe('Complete new file content'), summary: summaryParam },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    ({ project: ref, path: rawPath, content, summary }) =>
      run(async () => {
        const project = await editableProject(ref);
        const path = normalizePath(rawPath);
        const text = normalizeNewlines(content);
        if (Buffer.byteLength(text) > MAX_TEXT_BYTES) throw new HttpError(413, 'That file is too large (limit 2 MB).');
        return describe(project, await proposeChange(project, actor, path, () => text, summary));
      }),
  );

  server.registerTool(
    'delete_file',
    {
      title: 'Delete file',
      description: 'Delete a text file from a project. Subject to review like edit_file.',
      inputSchema: { project: projectParam, path: pathParam, summary: summaryParam },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    ({ project: ref, path: rawPath, summary }) =>
      run(async () => {
        const project = await editableProject(ref);
        const path = normalizePath(rawPath);
        const outcome = await proposeChange(
          project,
          actor,
          path,
          (current) => {
            if (current === null) throw new HttpError(404, `${path} does not exist in "${project.name}".`);
            return null;
          },
          summary,
        );
        return describe(project, outcome);
      }),
  );

  server.registerTool(
    'compile',
    {
      title: 'Compile project',
      description:
        "Compile the project with LaTeX (the project's compiler and main file) and report errors and warnings with file:line locations. By default your pending changes are included in a private test build that leaves the collaborators' PDF unchanged.",
      inputSchema: {
        project: projectParam,
        include_pending: z.boolean().optional().describe('Include your pending changes (default true)'),
        log_lines: z.number().int().min(1).max(500).optional().describe('Also return the last N lines of the raw TeX log'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ project: ref, include_pending, log_lines }) =>
      run(async () => {
        const { project } = await resolveProject(ref);
        const overrides = include_pending === false ? new Map<string, string | null>() : await authorOverrides(project.id, user.id);
        const preview = overrides.size > 0;
        const { result, summary } = await buildProject(project, { by: user, overrides, previewFor: preview ? user.id : undefined });
        const headline = {
          success: 'Compiled successfully',
          error: summary.hasPdf ? 'Compiled with errors (a PDF was still produced)' : 'Compilation failed',
          timeout: 'Compilation timed out',
          unavailable: 'LaTeX is not available on the Galley server',
        }[summary.status];
        const lines = [
          `${headline}: ${project.compiler}, main file ${summary.mainFile ?? '(none)'}, ${(summary.durationMs / 1000).toFixed(1)} s` +
            (summary.pages !== null ? `, ${summary.pages} page${summary.pages === 1 ? '' : 's'}.` : '.'),
          preview
            ? "This was a private test build including your pending changes; the PDF collaborators see is unchanged."
            : `The shared PDF was updated: ${projectUrl(project.id)}`,
        ];
        if (summary.errors.length) lines.push('', `Errors (${summary.errors.length}):`, ...summary.errors.slice(0, 25).map(formatDiagnostic));
        if (summary.warnings.length) {
          lines.push('', `Warnings (${summary.warnings.length}):`, ...summary.warnings.slice(0, 25).map(formatDiagnostic));
          if (summary.warnings.length > 25) lines.push(`… and ${summary.warnings.length - 25} more`);
        }
        if (summary.typesetting.length) lines.push('', `${summary.typesetting.length} overfull/underfull box warning(s) not listed.`);
        if (log_lines) {
          const texLog = result.log.split('\n===== ')[0].split('\n');
          lines.push('', `Last ${Math.min(log_lines, texLog.length)} lines of the TeX log:`, '```', texLog.slice(-log_lines).join('\n'), '```');
        }
        return lines.join('\n');
      }),
  );

  server.registerTool(
    'get_review_status',
    {
      title: 'Get review status',
      description:
        'Report whether your suggested changes were accepted, accepted with modifications, rejected (with the reviewer note), revoked (accepted, then undone) or are still pending. A rejected or revoked change can be reopened, which makes it pending again. Set wait_seconds to wait for a decision before returning.',
      inputSchema: {
        project: projectParam.optional(),
        change_id: z.string().optional().describe('Only report this change id'),
        wait_seconds: z.number().int().min(0).max(50).optional().describe('Wait up to this long for a pending change to be decided'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ project: ref, change_id, wait_seconds }) =>
      run(async () => {
        const projectId = ref ? (await resolveProject(ref)).project.id : null;
        const load = () =>
          db.query<{
            id: string; path: string; kind: string; status: ProposalStatus; review_note: string | null; modified: boolean;
            created_at: Date; resolved_at: Date | null; project_id: string; project_name: string; reviewer_name: string | null;
          }>(
            `SELECT p.id, p.path, p.kind, p.status, p.review_note, p.modified, p.created_at, p.resolved_at, p.project_id,
                    pr.name AS project_name, r.name AS reviewer_name
             FROM proposals p
             JOIN projects pr ON pr.id = p.project_id
             LEFT JOIN users r ON r.id = p.reviewer_id
             WHERE p.author_id = $1
               AND EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = pr.id AND m.user_id = $1)
               AND (p.status = 'pending' OR p.resolved_at > now() - interval '7 days')
               AND ($2::text IS NULL OR p.project_id = $2) AND ($3::text IS NULL OR p.id = $3)
             ORDER BY p.updated_at DESC LIMIT 25`,
            [user.id, projectId, change_id ?? null],
          );
        let rows = await load();
        const pendingIds = rows.filter((row) => row.status === 'pending').map((row) => row.id);
        if (wait_seconds && pendingIds.length) {
          await waitForResolution(pendingIds, wait_seconds * 1000);
          rows = await load();
        }
        if (!rows.length) return change_id ? `No change with id ${change_id} was found.` : 'You have no pending or recently reviewed changes.';
        const lines = rows.map((row) => {
          const where = `${row.path} (${row.kind}) in "${row.project_name}" [${row.id}]`;
          switch (row.status) {
            case 'pending':
              return `- ${where}: PENDING since ${ago(row.created_at)}. Review link: ${projectUrl(row.project_id, row.id)}`;
            case 'accepted':
              if (!row.reviewer_name) return `- ${where}: APPLIED DIRECTLY ${ago(row.resolved_at)}.`;
              return row.modified
                ? `- ${where}: ACCEPTED WITH CHANGES by ${row.reviewer_name} ${ago(row.resolved_at)}. The reviewer kept only part of it or adjusted it; re-read the file before editing it again.`
                : `- ${where}: ACCEPTED by ${row.reviewer_name} ${ago(row.resolved_at)}.`;
            case 'rejected':
              return `- ${where}: REJECTED${row.reviewer_name ? ` by ${row.reviewer_name}` : ''} ${ago(row.resolved_at)}${row.review_note ? `. Note: "${row.review_note}"` : '.'}`;
            case 'revoked':
              return (
                `- ${where}: REVOKED${row.reviewer_name ? ` by ${row.reviewer_name}` : ''} ${ago(row.resolved_at)}: it was accepted, then undone in the file` +
                `${row.review_note ? `. Note: "${row.review_note}"` : ''}. Re-read the file before editing it again.`
              );
            default:
              return `- ${where}: WITHDRAWN ${ago(row.resolved_at)}.`;
          }
        });
        const stillPending = rows.some((row) => row.status === 'pending');
        if (wait_seconds && stillPending) lines.push('', 'Still waiting for review. Call get_review_status again with wait_seconds to keep waiting, or continue with other work.');
        return lines.join('\n');
      }),
  );

  server.registerTool(
    'discard_change',
    {
      title: 'Discard pending change',
      description: 'Withdraw your pending (unreviewed) change to a file, for example to start over.',
      inputSchema: { project: projectParam, path: pathParam },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ project: ref, path: rawPath }) =>
      run(async () => {
        const { project } = await resolveProject(ref);
        const path = normalizePath(rawPath);
        return (await withdrawProposal(project.id, path, user.id))
          ? `Withdrew your pending change to ${path}.`
          : `You have no pending change to ${path} in "${project.name}".`;
      }),
  );

  const threadParam = z.string().min(1).describe('Thread id, as shown by list_comments');

  server.registerTool(
    'list_comments',
    {
      title: 'List comments',
      description:
        'List the comment threads people left in a project: the file and line, the text each one is attached to, and every reply. Shows open threads unless include_resolved is true.',
      inputSchema: {
        project: projectParam,
        path: pathParam.optional().describe('Only list comments on this file'),
        include_resolved: z.boolean().optional().describe('Also list resolved threads'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ project: ref, path: rawPath, include_resolved }) =>
      run(async () => {
        const { project } = await resolveProject(ref);
        let fileId: string | undefined;
        if (rawPath) {
          const path = normalizePath(rawPath);
          const file = await getFileByPath(project.id, path);
          if (!file) throw new HttpError(404, `${path} does not exist in "${project.name}". Use list_files to see the files.`);
          fileId = file.id;
        }
        const threads = await listThreads(project.id, { fileId, includeResolved: include_resolved ?? false });
        const which = include_resolved ? '' : 'open ';
        if (!threads.length) return `No ${which}comments${rawPath ? ` on ${normalizePath(rawPath)}` : ''} in "${project.name}".`;
        return [`${threads.length} ${which}comment thread${threads.length === 1 ? '' : 's'} in "${project.name}":`, '', ...threads.map(formatThread)].join('\n');
      }),
  );

  server.registerTool(
    'add_comment',
    {
      title: 'Add comment',
      description:
        'Attach a comment to a passage of a text file, as a reviewer would. Everyone sees it next to that text in the editor, and it does not change the document. quote must match the live document exactly and be unique, unless you pass occurrence.',
      inputSchema: {
        project: projectParam,
        path: pathParam,
        quote: z.string().min(1).max(5000).describe('Exact text to attach the comment to, as it appears in the live document, without read_file line-number prefixes'),
        occurrence: z.number().int().min(1).optional().describe('Which match to use when quote appears more than once (1 = first)'),
        body: z.string().min(1).max(10_000).describe('The comment'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ project: ref, path: rawPath, quote, occurrence, body }) =>
      run(async () => {
        const { project } = await resolveProject(ref);
        const path = normalizePath(rawPath);
        const file = await getFileByPath(project.id, path);
        if (!file) throw new HttpError(404, `${path} does not exist in "${project.name}". Use list_files to see the files.`);
        const thread = await createThread(project, file, actor, { quote: normalizeNewlines(quote), occurrence, body });
        return `Comment added on ${path}:${thread.line} (thread ${thread.id}). Collaborators see it next to that text in Galley: ${projectUrl(project.id)}`;
      }),
  );

  server.registerTool(
    'reply_to_comment',
    {
      title: 'Reply to comment',
      description: 'Reply in a comment thread, for example to say how you addressed it. Replying to a resolved thread reopens it.',
      inputSchema: { project: projectParam, thread_id: threadParam, body: z.string().min(1).max(10_000).describe('The reply') },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ project: ref, thread_id, body }) =>
      run(async () => {
        const { project } = await resolveProject(ref);
        const thread = await addReply(project, thread_id, actor, body);
        return `Replied in thread ${thread.id} on ${thread.path === null ? 'the project' : `${thread.path}${thread.detached ? '' : `:${thread.line}`}`}.`;
      }),
  );

  server.registerTool(
    'resolve_comment',
    {
      title: 'Resolve comment',
      description:
        'Mark a comment thread as resolved once it has been addressed, or reopen it by passing resolved false. Editors can resolve any thread; viewers only the threads they started.',
      inputSchema: { project: projectParam, thread_id: threadParam, resolved: z.boolean().optional().describe('false reopens the thread (default true)') },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ project: ref, thread_id, resolved }) =>
      run(async () => {
        const { project, role } = await resolveProject(ref);
        const thread = await setResolved(project, role, thread_id, user, resolved ?? true);
        return `${thread.resolved ? 'Resolved' : 'Reopened'} thread ${thread.id} on ${thread.path ?? 'the project'}.`;
      }),
  );

  return server;
}
