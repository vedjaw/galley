import { EventEmitter } from 'node:events';
import type { Response } from 'express';

/** In-process signal fired with a proposal id whenever a proposal leaves the pending state. */
export const proposalEvents = new EventEmitter();
proposalEvents.setMaxListeners(0);

/**
 * Server-sent events per project. Clients refetch whatever an event names; payloads stay small.
 * Event names: files, proposals, comments, project, members, compiled, activity, access.
 */
interface Subscriber {
  res: Response;
  userId: string;
}

const subscribers = new Map<string, Set<Subscriber>>();

export function subscribe(projectId: string, userId: string, res: Response): () => void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  const subscriber = { res, userId };
  let set = subscribers.get(projectId);
  if (!set) subscribers.set(projectId, (set = new Set()));
  set.add(subscriber);
  return () => {
    set.delete(subscriber);
    if (set.size === 0) subscribers.delete(projectId);
  };
}

export function publish(projectId: string, event: string, data: unknown = {}, onlyUserId?: string): void {
  const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const subscriber of subscribers.get(projectId) ?? []) {
    if (!onlyUserId || subscriber.userId === onlyUserId) subscriber.res.write(message);
  }
}

setInterval(() => {
  for (const set of subscribers.values()) for (const { res } of set) res.write(': ping\n\n');
}, 25_000).unref();
