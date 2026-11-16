import type { User } from './auth.ts';
import { readText, updateText } from './collab.ts';
import { db } from './db.ts';
import { proposalEvents, publish } from './events.ts';
import { deleteFile } from './fileops.ts';
import type { FileMeta, Project } from './store.ts';
import { getFile, getFileByPath, insertTextFile } from './store.ts';
import { diffStats, threeWayMerge, unifiedDiff } from './textops.ts';
import { HttpError, newId } from './util.ts';

/**
 * AI edits arrive through MCP. In 'review' projects each author gets one pending proposal per file that
 * accumulates their edits (like a working copy); a collaborator accepts or rejects it in the editor.
 * In 'direct' projects the change is applied immediately and recorded as already accepted.
 * An accepted change can later be revoked (undone in the file), and a rejected or revoked one reopened for review.
 */
export type ProposalKind = 'edit' | 'create' | 'delete';
export type ProposalStatus = 'pending' | 'accepted' | 'rejected' | 'withdrawn' | 'revoked';

export interface Proposal {
  id: string;
  project_id: string;
  file_id: string | null;
  path: string;
  kind: ProposalKind;
  base_content: string | null;
  proposed_content: string | null;
  summary: string;
  author_id: string;
  client_label: string | null;
  status: ProposalStatus;
  reviewer_id: string | null;
  review_note: string | null;
  modified: boolean;
  /** The live text just before and just after accepting (null for a file that did not exist), so it can be revoked. */
  applied_before: string | null;
  applied_after: string | null;
  created_at: Date;
  updated_at: Date;
  resolved_at: Date | null;
}

export interface ProposalSummary {
  id: string;
  path: string;
  kind: ProposalKind;
  status: ProposalStatus;
  summary: string;
  author_id: string;
  /** Who suggested it. People see the person, never the assistant or token they used. */
  author_name: string;
  reviewer_name: string | null;
  review_note: string | null;
  modified: boolean;
  /** Accepted, and Galley knows exactly what was applied, so it can undo it. */
  revocable: boolean;
  added: number;
  removed: number;
  created_at: Date;
  updated_at: Date;
  resolved_at: Date | null;
}

export interface Actor {
  user: User;
  /** Name of the API token used, e.g. "Claude Code on laptop". */
  clientLabel: string | null;
}

export interface ChangeOutcome {
  mode: 'review' | 'direct';
  proposal: Proposal | null;
  path: string;
  /** Diff of this single change (not the accumulated proposal). */
  diff: string;
  note?: string;
}

/** Receives the author's current view of the file (null = does not exist) and returns the new text (null = delete). */
export type Transform = (current: string | null) => string | null;

/**
 * The author's pending change to a file. What someone suggests in the browser (client_label null) and what their
 * Claude Code suggests through MCP stay separate suggestions, each reviewed on its own.
 */
async function pendingFor(projectId: string, path: string, authorId: string, viaMcp: boolean): Promise<Proposal | null> {
  return db.one<Proposal>(
    `SELECT * FROM proposals WHERE project_id = $1 AND path = $2 AND author_id = $3 AND status = 'pending' AND (client_label IS NOT NULL) = $4
     ORDER BY created_at DESC LIMIT 1`,
    [projectId, path, authorId, viaMcp],
  );
}

/** Moves a pending edit onto the latest live text when it still applies cleanly, so its author works on fresh content. */
async function rebase(proposal: Proposal): Promise<Proposal> {
  if (proposal.kind !== 'edit' || !proposal.file_id || proposal.base_content === null || proposal.proposed_content === null) return proposal;
  const file = await getFile(proposal.file_id);
  if (!file) return proposal;
  const live = await readText(file.id);
  if (live === proposal.base_content) return proposal;
  const merged = threeWayMerge(proposal.base_content, proposal.proposed_content, live);
  if (merged === null) return proposal;
  await db.query('UPDATE proposals SET base_content = $2, proposed_content = $3 WHERE id = $1', [proposal.id, live, merged]);
  return { ...proposal, base_content: live, proposed_content: merged };
}

export interface AuthorView {
  file: FileMeta | null;
  pending: Proposal | null;
  /** The text the author should see: live text with their pending change applied. Null when the file does not exist for them. */
  text: string | null;
}

export async function authorView(projectId: string, path: string, authorId: string, viaMcp = true): Promise<AuthorView> {
  const file = await getFileByPath(projectId, path);
  const found = await pendingFor(projectId, path, authorId, viaMcp);
  if (found) {
    const pending = await rebase(found);
    return { file, pending, text: pending.kind === 'delete' ? null : pending.proposed_content };
  }
  if (!file || file.kind !== 'text') return { file, pending: null, text: null };
  return { file, pending: null, text: await readText(file.id) };
}

/** Path → text for every pending MCP change by this author (null = pending deletion). Used for preview builds and search. */
export async function authorOverrides(projectId: string, authorId: string): Promise<Map<string, string | null>> {
  const rows = await db.query<Proposal>(
    `SELECT * FROM proposals WHERE project_id = $1 AND author_id = $2 AND status = 'pending' AND client_label IS NOT NULL`,
    [projectId, authorId],
  );
  const overrides = new Map<string, string | null>();
  for (const row of rows) {
    const proposal = await rebase(row);
    overrides.set(proposal.path, proposal.kind === 'delete' ? null : proposal.proposed_content);
  }
  return overrides;
}

const appendSummary = (existing: string, next?: string) =>
  [existing, next?.trim()].filter((part): part is string => Boolean(part)).join('\n');

export async function proposeChange(project: Project, actor: Actor, path: string, transform: Transform, summary?: string): Promise<ChangeOutcome> {
  return project.ai_edit_mode === 'direct'
    ? applyDirectly(project, actor, path, transform, summary)
    : recordProposal(project, actor, path, transform, summary);
}

/**
 * Records what someone wrote in the browser's suggesting mode as a suggestion, whatever the project's setting for AI
 * edits. `base` is the text they started from; edits others made since are merged in, so accepting the suggestion
 * changes only what its author changed.
 */
export async function suggestEdit(project: Project, actor: Actor, path: string, base: string, content: string): Promise<ChangeOutcome> {
  return recordProposal(project, actor, path, (current) => {
    if (current === null) throw new HttpError(409, `${path} was deleted while you were suggesting changes to it`);
    if (current === base) return content;
    const merged = threeWayMerge(base, content, current);
    if (merged === null) throw new HttpError(409, 'Someone changed the same lines while you were suggesting. Copy your text, discard the suggestion and start again from the current version.');
    return merged;
  });
}

async function recordProposal(project: Project, actor: Actor, path: string, transform: Transform, summary?: string): Promise<ChangeOutcome> {
  const view = await authorView(project.id, path, actor.user.id, actor.clientLabel !== null);
  // Lets the author's own browser skip the toast; Claude's suggestions are announced even though it acts as them.
  const by = { by: actor.user.id, viaMcp: actor.clientLabel !== null };
  if (view.file?.kind === 'binary') throw new HttpError(400, `${path} is a binary file and cannot be edited as text`);
  const before = view.text;
  const after = transform(before);
  if (after === before) throw new HttpError(400, 'That change does not alter the file');
  const diff = unifiedDiff(path, before, after);
  const label = actor.user.name;
  const pending = view.pending;

  if (pending) {
    const kind: ProposalKind | null = after === null ? (view.file ? 'delete' : null) : view.file ? 'edit' : 'create';
    if (kind === null || (kind === 'edit' && after === pending.base_content)) {
      await resolve(pending, 'withdrawn', null, 'The author undid the change');
      return { mode: 'review', proposal: null, path, diff, note: `Your pending change to ${path} now matches the current file, so it was withdrawn.` };
    }
    const updated = await db.one<Proposal>(
      `UPDATE proposals SET kind = $2, proposed_content = $3, summary = $4, client_label = $5, updated_at = now()
       WHERE id = $1 RETURNING *`,
      [pending.id, kind, after, appendSummary(pending.summary, summary), actor.clientLabel],
    );
    publish(project.id, 'proposals', { message: `${label} updated their suggested change to ${path}`, proposalId: pending.id, ...by });
    return { mode: 'review', proposal: updated, path, diff };
  }

  const kind: ProposalKind = after === null ? 'delete' : view.file ? 'edit' : 'create';
  const created = await db.one<Proposal>(
    `INSERT INTO proposals (id, project_id, file_id, path, kind, base_content, proposed_content, summary, author_id, client_label)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
    [newId(), project.id, view.file?.id ?? null, path, kind, before, after, summary?.trim() ?? '', actor.user.id, actor.clientLabel],
  );
  publish(project.id, 'proposals', { message: `${label} suggested a change to ${path}`, proposalId: created!.id, ...by });
  return { mode: 'review', proposal: created, path, diff };
}

async function applyDirectly(project: Project, actor: Actor, path: string, transform: Transform, summary?: string): Promise<ChangeOutcome> {
  const file = await getFileByPath(project.id, path);
  if (file?.kind === 'binary') throw new HttpError(400, `${path} is a binary file and cannot be edited as text`);
  let before: string | null = null;
  let after: string | null;
  if (file) {
    let deleting = false;
    const result = await updateText(file.id, (current) => {
      const next = transform(current);
      if (next === null) {
        deleting = true;
        return current;
      }
      if (next === current) throw new HttpError(400, 'That change does not alter the file');
      return next;
    });
    before = result.before;
    after = deleting ? null : result.after;
    if (deleting) await deleteFile(file);
  } else {
    after = transform(null);
    if (after === null) throw new HttpError(404, `${path} does not exist`);
    await insertTextFile(project.id, path, after);
    publish(project.id, 'files');
  }
  const kind: ProposalKind = after === null ? 'delete' : file ? 'edit' : 'create';
  const record = await db.one<Proposal>(
    `INSERT INTO proposals (id, project_id, file_id, path, kind, base_content, proposed_content, summary, author_id, client_label,
                            status, review_note, resolved_at, applied_before, applied_after)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'accepted', 'Applied directly (this project lets AI edits skip review)', now(), $6, $7)
     RETURNING *`,
    [newId(), project.id, file?.id ?? null, path, kind, before, after, summary?.trim() ?? '', actor.user.id, actor.clientLabel],
  );
  const verb = kind === 'delete' ? 'deleted' : kind === 'create' ? 'created' : 'edited';
  publish(project.id, 'activity', { message: `${actor.user.name} ${verb} ${path}` });
  publish(project.id, 'proposals');
  return { mode: 'direct', proposal: record, path, diff: unifiedDiff(path, before, after) };
}

interface Applied {
  before: string | null;
  after: string | null;
}

async function resolve(
  proposal: Proposal,
  status: ProposalStatus,
  reviewerId: string | null,
  note: string | null,
  modified = false,
  applied: Applied = { before: null, after: null },
): Promise<Proposal> {
  const row = await db.one<Proposal>(
    `UPDATE proposals SET status = $2, reviewer_id = $3, review_note = $4, modified = $5, applied_before = $6, applied_after = $7,
                          resolved_at = now(), updated_at = now()
     WHERE id = $1 RETURNING *`,
    [proposal.id, status, reviewerId, note, modified, applied.before, applied.after],
  );
  proposalEvents.emit('resolved', proposal.id);
  publish(proposal.project_id, 'proposals');
  return row!;
}

async function findProposal(projectId: string, proposalId: string): Promise<Proposal> {
  const proposal = await db.one<Proposal>('SELECT * FROM proposals WHERE id = $1 AND project_id = $2', [proposalId, projectId]);
  if (!proposal) throw new HttpError(404, 'Suggested change not found');
  return proposal;
}

async function pendingProposal(projectId: string, proposalId: string): Promise<Proposal> {
  const proposal = await findProposal(projectId, proposalId);
  if (proposal.status !== 'pending') throw new HttpError(409, `This change was already ${proposal.status}`);
  return proposal;
}

/**
 * What accepting did to the live file. Changes accepted before Galley recorded this are known only when they were
 * applied as proposed; one the reviewer modified cannot be reconstructed.
 */
function appliedChange(proposal: Proposal): Applied | null {
  if (proposal.applied_before !== null || proposal.applied_after !== null) return { before: proposal.applied_before, after: proposal.applied_after };
  return proposal.modified ? null : { before: proposal.base_content, after: proposal.proposed_content };
}

export interface ReviewInput {
  /** Final text chosen by the reviewer (after accepting/rejecting individual hunks). Omit to accept as proposed. */
  content?: string;
  /** The live text the reviewer compared against; lets edits made during the review be merged back in. */
  reviewedAgainst?: string;
}

export async function acceptProposal(project: Project, proposalId: string, reviewer: User, input: ReviewInput = {}): Promise<Proposal> {
  const proposal = await pendingProposal(project.id, proposalId);
  let modified = false;
  let applied: Applied;

  if (proposal.kind === 'edit') {
    const file = proposal.file_id ? await getFile(proposal.file_id) : null;
    if (!file) throw new HttpError(409, 'The file was deleted, so this change can no longer be applied');
    applied = await updateText(file.id, (current) => {
      const base = proposal.base_content ?? '';
      const proposed = proposal.proposed_content ?? '';
      if (input.content === undefined) {
        const merged = threeWayMerge(base, proposed, current);
        if (merged === null) throw new HttpError(409, 'This change conflicts with edits made since it was suggested. Open it to review the differences.');
        return merged;
      }
      const against = input.reviewedAgainst ?? current;
      modified = input.content !== (threeWayMerge(base, proposed, against) ?? proposed);
      if (against === current) return input.content;
      const merged = threeWayMerge(against, input.content, current);
      if (merged === null) throw new HttpError(409, 'The file changed while you were reviewing and your result could not be merged. Re-open the review.');
      return merged;
    });
  } else if (proposal.kind === 'create') {
    if (await getFileByPath(project.id, proposal.path)) throw new HttpError(409, `${proposal.path} already exists, so it cannot be created`);
    const content = input.content ?? proposal.proposed_content ?? '';
    modified = content !== proposal.proposed_content;
    const file = await insertTextFile(project.id, proposal.path, content);
    await db.query('UPDATE proposals SET file_id = $2 WHERE id = $1', [proposal.id, file.id]);
    publish(project.id, 'files');
    applied = { before: null, after: content };
  } else {
    const file = proposal.file_id ? await getFile(proposal.file_id) : null;
    applied = { before: file ? await readText(file.id) : proposal.base_content, after: null };
    if (file) await deleteFile(file, { exceptProposalId: proposal.id });
  }
  return resolve(proposal, 'accepted', reviewer.id, null, modified, applied);
}

export async function rejectProposal(project: Project, proposalId: string, reviewer: User, note?: string): Promise<Proposal> {
  const proposal = await pendingProposal(project.id, proposalId);
  return resolve(proposal, 'rejected', reviewer.id, note?.trim() || null);
}

/** Undoes an accepted change in the live file, keeping edits made since wherever they don't overlap it. */
export async function revokeProposal(project: Project, proposalId: string, user: User, note?: string): Promise<Proposal> {
  const proposal = await findProposal(project.id, proposalId);
  if (proposal.status !== 'accepted') {
    throw new HttpError(409, proposal.status === 'revoked' ? 'This change was already revoked' : 'Only accepted changes can be revoked');
  }
  const applied = appliedChange(proposal);
  if (!applied) {
    throw new HttpError(409, 'This change was accepted with modifications before Galley recorded them, so it cannot be undone automatically. Edit the file instead.');
  }
  const file = proposal.file_id ? await getFile(proposal.file_id) : null;
  if (proposal.kind === 'edit') {
    if (!file) throw new HttpError(409, `${proposal.path} was deleted, so this change can no longer be undone`);
    await updateText(file.id, (current) => {
      const reverted = threeWayMerge(applied.after ?? '', applied.before ?? '', current);
      if (reverted === null) {
        throw new HttpError(409, `${file.path} was edited where this change was made, so it cannot be undone automatically. Undo it by hand instead.`);
      }
      return reverted;
    });
  } else if (proposal.kind === 'create') {
    if (file) {
      if ((await readText(file.id)) !== applied.after) {
        throw new HttpError(409, `${file.path} was edited after it was created, so Galley won't delete it. Delete it from the file list if you no longer need it.`);
      }
      await deleteFile(file);
    }
  } else {
    if (await getFileByPath(project.id, proposal.path)) throw new HttpError(409, `${proposal.path} exists again, so the deleted file cannot be restored`);
    const restored = await insertTextFile(project.id, proposal.path, applied.before ?? '');
    await db.query('UPDATE proposals SET file_id = $2 WHERE id = $1', [proposal.id, restored.id]);
    publish(project.id, 'files');
  }
  const row = await db.one<Proposal>(
    `UPDATE proposals SET status = 'revoked', reviewer_id = $2, review_note = $3, resolved_at = now(), updated_at = now()
     WHERE id = $1 RETURNING *`,
    [proposal.id, user.id, note?.trim() || null],
  );
  publish(project.id, 'proposals');
  return row!;
}

/** Puts a rejected or revoked change back up for review, so it can still be accepted. */
export async function reopenProposal(project: Project, proposalId: string): Promise<Proposal> {
  const proposal = await findProposal(project.id, proposalId);
  if (proposal.status !== 'rejected' && proposal.status !== 'revoked') {
    throw new HttpError(409, `Only rejected or revoked changes can be reopened; this one is ${proposal.status}`);
  }
  const file = proposal.file_id ? await getFile(proposal.file_id) : null;
  if (proposal.kind !== 'create' && !file) throw new HttpError(409, `${proposal.path} no longer exists, so this change cannot be reopened`);
  // The file may have been renamed since; history rows keep the old path.
  const path = file?.path ?? proposal.path;
  if (await pendingFor(project.id, path, proposal.author_id, proposal.client_label !== null)) {
    throw new HttpError(409, `The same author has a newer suggestion for ${path} waiting for review. Accept or reject that one first.`);
  }
  const row = await db.one<Proposal>(
    `UPDATE proposals SET status = 'pending', path = $2, reviewer_id = NULL, review_note = NULL, modified = false,
                          applied_before = NULL, applied_after = NULL, resolved_at = NULL, updated_at = now()
     WHERE id = $1 RETURNING *`,
    [proposal.id, path],
  );
  publish(project.id, 'proposals');
  return row!;
}

export async function withdrawProposal(projectId: string, path: string, authorId: string): Promise<Proposal | null> {
  const proposal = await pendingFor(projectId, path, authorId, true);
  return proposal ? resolve(proposal, 'withdrawn', null, 'Withdrawn by the author') : null;
}

/** What a reviewer needs: the live text and the proposal re-applied on top of it (or as written, on conflict). */
export async function reviewData(project: Project, proposalId: string) {
  const proposal = await findProposal(project.id, proposalId);
  const file = proposal.kind === 'create' ? await getFileByPath(project.id, proposal.path) : proposal.file_id ? await getFile(proposal.file_id) : null;
  const current = file?.kind === 'text' ? await readText(file.id) : null;
  let proposed: string | null = proposal.proposed_content;
  let conflict = false;
  if (proposal.kind === 'edit') {
    const merged = current === null ? null : threeWayMerge(proposal.base_content ?? '', proposal.proposed_content ?? '', current);
    conflict = merged === null;
    proposed = merged ?? proposal.proposed_content;
  } else if (proposal.kind === 'create') {
    conflict = current !== null;
  }
  const [summary] = await summarize([proposal]);
  return { proposal: summary, current, proposed, conflict };
}

export async function listProposals(
  projectId: string,
  options: { status?: ProposalStatus; authorId?: string; viaMcp?: boolean; limit?: number } = {},
): Promise<ProposalSummary[]> {
  const params: unknown[] = [projectId];
  let where = 'project_id = $1';
  if (options.viaMcp !== undefined) where += options.viaMcp ? ' AND client_label IS NOT NULL' : ' AND client_label IS NULL';
  if (options.status) {
    params.push(options.status);
    where += ` AND status = $${params.length}`;
  }
  if (options.authorId) {
    params.push(options.authorId);
    where += ` AND author_id = $${params.length}`;
  }
  params.push(options.limit ?? 100);
  const rows = await db.query<Proposal>(`SELECT * FROM proposals WHERE ${where} ORDER BY updated_at DESC LIMIT $${params.length}`, params);
  return summarize(rows);
}

export async function summarizeProposal(proposal: Proposal): Promise<ProposalSummary> {
  return (await summarize([proposal]))[0];
}

async function summarize(rows: Proposal[]): Promise<ProposalSummary[]> {
  const userIds = [...new Set(rows.flatMap((row) => [row.author_id, row.reviewer_id].filter((id): id is string => Boolean(id))))];
  const users = userIds.length ? await db.query<{ id: string; name: string }>('SELECT id, name FROM users WHERE id = ANY($1)', [userIds]) : [];
  const names = new Map(users.map((user) => [user.id, user.name]));
  return rows.map((row) => ({
    id: row.id,
    path: row.path,
    kind: row.kind,
    status: row.status,
    summary: row.summary,
    author_id: row.author_id,
    author_name: names.get(row.author_id) ?? 'Unknown',
    reviewer_name: row.reviewer_id ? (names.get(row.reviewer_id) ?? null) : null,
    review_note: row.review_note,
    modified: row.modified,
    revocable: row.status === 'accepted' && appliedChange(row) !== null,
    ...diffStats(row.base_content, row.proposed_content),
    created_at: row.created_at,
    updated_at: row.updated_at,
    resolved_at: row.resolved_at,
  }));
}

/** Resolves when any of the given proposals is accepted/rejected/withdrawn, or after the timeout. */
export function waitForResolution(ids: string[], timeoutMs: number): Promise<void> {
  if (!ids.length || timeoutMs <= 0) return Promise.resolve();
  return new Promise((done) => {
    const onResolved = (id: string) => {
      if (ids.includes(id)) finish();
    };
    const finish = () => {
      clearTimeout(timer);
      proposalEvents.off('resolved', onResolved);
      done();
    };
    const timer = setTimeout(finish, timeoutMs);
    proposalEvents.on('resolved', onResolved);
  });
}
