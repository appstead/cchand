// What cchand did with a session on this server, written to `events.jsonl` beside what Claude's hooks write, so the
// bot of `cchand serve` tells it whether the page or the laptop's `push`/`pull` did it.
import { appendEvent, type EventKind } from './events.js';
import { serverPaths } from './server-paths.js';
import type { SessionId } from './session-id.js';
import { repoOfWorktree } from './web-sessions.js';

/** The repository of a session that runs here; null once its checkout is gone. */
export const projectHere = ({ home, id }: { home: string; id: SessionId }): Promise<string | null> => repoOfWorktree(serverPaths(home).workOf(id));

export interface MoveArgs {
  home: string;
  id: SessionId;
  kind: Extract<EventKind, 'handed' | 'returned' | 'conflict' | 'parked' | 'moved'>;
  nowMs: number;
  project: string | null;
  /** For `parked` and `moved`: the laptop's name. */
  laptop?: string;
}

export async function recordMove({ home, id, kind, nowMs, project, laptop }: MoveArgs): Promise<void> {
  await appendEvent({ stateDir: serverPaths(home).state, event: { at: new Date(nowMs).toISOString(), session: id, kind, ...(project !== null && { project }), ...(laptop !== undefined && { laptop }) } });
}
