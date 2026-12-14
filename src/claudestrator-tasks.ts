// Claudestrator's tasks on each server: the server is the machine of `~/.claudestrator/machines.yaml` with its ssh host
// or name, and its list is what `claudestrator tasks --json` says there, run over ssh. Only read: nothing is changed.
import type { Remote } from './remote.js';
import type { Server, TaskMachine } from './servers.js';

export interface TaskRow {
  id: string;
  title: string;
  /** What Claudestrator shows for it: "Plan approval", "Done", … */
  status: string;
  /** running, waiting, stopped, done, … */
  state: string;
  scenario: string | null;
  updatedAt: string | null;
  /** The machine it waits to be taken by, when it was returned. */
  offeredTo: string | null;
}

export interface ServerTasks {
  server: string;
  /** The Claudestrator machine it is; null when `machines.yaml` names none. */
  machine: string | null;
  tasks: TaskRow[] | null;
  error?: string;
  /** When the list was read, the last time it could be. */
  at?: string;
}

const MAX_TASKS = 1000;
const MAX_TEXT = 500;
const READ_MS = 30_000;
/** A list read this recently is shown as it is: the page asks every few seconds, a list over ssh takes one. */
const FRESH_MS = 15_000;

const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v.slice(0, MAX_TEXT) : null);

/** `claudestrator tasks --json`: an array of task lines; one out of form is left out. Null when it is not a list. */
export function parseTaskList(stdout: string): TaskRow[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  return parsed.slice(0, MAX_TASKS).flatMap((v: unknown): TaskRow[] => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return [];
    const r: Record<string, unknown> = { ...v };
    const id = text(r['taskId']);
    if (id === null) return [];
    return [{ id, title: text(r['title']) ?? id, status: text(r['status']) ?? '', state: text(r['state']) ?? '', scenario: text(r['scenario']), updatedAt: text(r['updatedAt']), offeredTo: text(r['offeredTo']) }];
  });
}

/** A path of the machine as the command runs in its home: `~/x` is `x`. */
const inHome = (p: string): string => (p === '~' ? '.' : p.startsWith('~/') ? p.slice(2) : p);

export const machineOf = ({ server, machines }: { server: Server; machines: readonly TaskMachine[] }): TaskMachine | null =>
  machines.find((m) => m.ssh === server.ssh) ?? machines.find((m) => m.name === server.name) ?? null;

/** Reads the machine's list there; why not, when it cannot. */
export async function readTasks({ remote, machine }: { remote: Remote; machine: TaskMachine }): Promise<{ ok: true; tasks: TaskRow[] } | { ok: false; error: string }> {
  try {
    const r = await remote.run(inHome(machine.cli), ['tasks', '--json', '--workspace', inHome(machine.workspace)], { timeoutMs: READ_MS });
    if (r.code !== 0) return { ok: false, error: r.stderr.trim().split('\n').pop()?.slice(0, MAX_TEXT) || `claudestrator exited with ${r.code}` };
    const tasks = parseTaskList(r.stdout);
    return tasks === null ? { ok: false, error: 'claudestrator there did not answer with a list of tasks' } : { ok: true, tasks };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Each server's tasks, kept a little and read once at a time; the last list read is shown while one cannot be. */
export function serverTasks({ remoteOf, nowMs }: { remoteOf: (ssh: string) => Remote; nowMs: () => number }) {
  const last = new Map<string, { tasks: TaskRow[]; at: number }>();
  const reading = new Map<string, Promise<ServerTasks>>();
  const tried = new Map<string, { view: ServerTasks; at: number }>();

  async function read(server: Server, machine: TaskMachine): Promise<ServerTasks> {
    const r = await readTasks({ remote: remoteOf(machine.ssh), machine });
    if (r.ok) last.set(server.name, { tasks: r.tasks, at: nowMs() });
    const kept = last.get(server.name);
    const view: ServerTasks = { server: server.name, machine: machine.name, tasks: kept?.tasks ?? null, ...(!r.ok && { error: r.error }), ...(kept !== undefined && { at: new Date(kept.at).toISOString() }) };
    tried.set(server.name, { view, at: nowMs() });
    return view;
  }

  return async ({ servers, machines }: { servers: readonly Server[]; machines: readonly TaskMachine[] }): Promise<ServerTasks[]> =>
    Promise.all(
      servers.map(async (server) => {
        const machine = machineOf({ server, machines });
        if (machine === null) return { server: server.name, machine: null, tasks: null };
        const fresh = tried.get(server.name);
        if (fresh !== undefined && nowMs() - fresh.at < FRESH_MS) return fresh.view;
        const going = reading.get(server.name) ?? read(server, machine).finally(() => reading.delete(server.name));
        reading.set(server.name, going);
        return going;
      }),
    );
}
