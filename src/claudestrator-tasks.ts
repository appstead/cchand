// Claudestrator's tasks on each server: the server is the machine of `~/.claudestrator/machines.yaml` with its ssh host
// or name, and its list is what `claudestrator tasks --json` says there, run over ssh; so are the actions on a task:
// stop, resume, answer its question, bring it to this laptop.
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
  /** The Jira or Linear issue it is of, and the repositories it works in; from a Claudestrator that says them. */
  issue: string | null;
  repos: string[];
  /** Its way, done and to come. */
  steps: TaskStep[];
}

export interface TaskStep {
  kind: string;
  status: string;
  agent: string;
  repo: string;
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
const MAX_STEPS = 200;
const MAX_TEXT = 500;
const READ_MS = 30_000;
/** A list read this recently is shown as it is: the page asks every few seconds, a list over ssh takes one. */
const FRESH_MS = 15_000;

const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v.slice(0, MAX_TEXT) : null);

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v.slice(0, MAX_STEPS) : []);

function stepOf(v: unknown): TaskStep[] {
  if (typeof v !== 'object' || v === null) return [];
  const s: Record<string, unknown> = { ...v };
  const [kind, status] = [text(s['kind']), text(s['status'])];
  return kind === null || status === null ? [] : [{ kind, status, agent: text(s['agent']) ?? '', repo: text(s['repo']) ?? '' }];
}

/** What `claudestrator tasks --json` says: an array of task lines; one out of form is left out. Null when not a list. */
export function parseTaskList(parsed: unknown): TaskRow[] | null {
  if (!Array.isArray(parsed)) return null;
  return parsed.slice(0, MAX_TASKS).flatMap((v: unknown): TaskRow[] => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return [];
    const r: Record<string, unknown> = { ...v };
    const id = text(r['taskId']);
    if (id === null) return [];
    return [{ id, title: text(r['title']) ?? id, status: text(r['status']) ?? '', state: text(r['state']) ?? '', scenario: text(r['scenario']), updatedAt: text(r['updatedAt']), offeredTo: text(r['offeredTo']), issue: text(r['issue']), repos: list(r['repos']).flatMap((v) => text(v) ?? []), steps: list(r['steps']).flatMap(stepOf) }];
  });
}

/** A path of the machine as the command runs in its home: `~/x` is `x`. */
const inHome = (p: string): string => (p === '~' ? '.' : p.startsWith('~/') ? p.slice(2) : p);

export const machineOf = ({ server, machines }: { server: Server; machines: readonly TaskMachine[] }): TaskMachine | null =>
  machines.find((m) => m.ssh === server.ssh) ?? machines.find((m) => m.name === server.name) ?? null;

/** What `claudestrator … --json` said: its value, or its error as it puts it on stderr (`{"error":{code,message}}`). */
type CliAnswer = { ok: true; value: unknown } | { ok: false; code: string; message: string };

function failure(stderr: string, code: number): { ok: false; code: string; message: string } {
  const last = stderr.trim().split('\n').pop() ?? '';
  try {
    const parsed: unknown = JSON.parse(last);
    const e = typeof parsed === 'object' && parsed !== null && 'error' in parsed ? (parsed as { error: unknown }).error : null;
    if (typeof e === 'object' && e !== null) {
      const { code: c, message } = e as Record<string, unknown>;
      if (typeof c === 'string' && typeof message === 'string') return { ok: false, code: c, message: message.slice(0, MAX_TEXT * 4) };
    }
  } catch {
    // Not its JSON: ssh's own words, or a build of it that has no --json for this.
  }
  return { ok: false, code: 'failed', message: last.replace(/^claudestrator: /, '').slice(0, MAX_TEXT) || `claudestrator exited with ${code}` };
}

/** Runs `claudestrator <args> --json` in the machine's workspace there. */
async function cli({ remote, machine, args }: { remote: Remote; machine: TaskMachine; args: readonly string[] }): Promise<CliAnswer> {
  try {
    const r = await remote.run(inHome(machine.cli), [...args, '--json', '--workspace', inHome(machine.workspace)], { timeoutMs: READ_MS });
    if (r.code !== 0) return failure(r.stderr, r.code);
    try {
      return { ok: true, value: JSON.parse(r.stdout) as unknown };
    } catch {
      return { ok: false, code: 'failed', message: 'claudestrator there did not answer in JSON' };
    }
  } catch (e) {
    return { ok: false, code: 'unreachable', message: e instanceof Error ? e.message : String(e) };
  }
}

/** Reads the machine's list there; why not, when it cannot. */
export async function readTasks({ remote, machine }: { remote: Remote; machine: TaskMachine }): Promise<{ ok: true; tasks: TaskRow[] } | { ok: false; error: string }> {
  const r = await cli({ remote, machine, args: ['tasks'] });
  if (!r.ok) return { ok: false, error: r.message };
  const tasks = parseTaskList(r.value);
  return tasks === null ? { ok: false, error: 'claudestrator there did not answer with a list of tasks' } : { ok: true, tasks };
}

/** A task id as Claudestrator makes them (never one that reads as an option), and an option of a question. */
export const TASK_ID = /^(?!-)[\w.-]{1,200}$/;
export const OPTION = /^[a-z][a-z0-9-]{0,40}$/;
export const MAX_FEEDBACK = 4000;

/** What can be done to a task there, from the laptop: each is a `claudestrator` command run on the machine. */
export type TaskAction =
  | { kind: 'stop' | 'resume' }
  /** Stops it there and offers it to `to`, the Claudestrator here, which takes it in when it next reads the list. */
  | { kind: 'bring'; to: string }
  /** `yes`: an answer that pushes, opens PRs or posts to Jira goes out; without it, the machine refuses with why. */
  | { kind: 'answer'; option: string; feedback: string | null; yes: boolean };

const argsOf = (taskId: string, a: TaskAction): string[] => {
  switch (a.kind) {
    case 'stop':
    case 'resume':
      return [a.kind, taskId];
    case 'bring':
      return ['handoff', 'offer', taskId, '--to', a.to];
    case 'answer':
      return ['answer', taskId, a.option, ...(a.feedback === null ? [] : ['--feedback', a.feedback]), ...(a.yes ? ['--yes'] : [])];
    default: {
      const never: never = a;
      throw new Error(`unknown action ${JSON.stringify(never)}`);
    }
  }
};

export function actOnTask({ remote, machine, taskId, action }: { remote: Remote; machine: TaskMachine; taskId: string; action: TaskAction }): Promise<CliAnswer> {
  if (!TASK_ID.test(taskId)) return Promise.resolve({ ok: false, code: 'bad_task', message: 'not a task id' });
  return cli({ remote, machine, args: argsOf(taskId, action) });
}

export interface Question {
  id: string;
  options: string[];
  text: string;
}

/** The question the task waits on there, with its options; null when it waits for none. */
export async function taskQuestion({ remote, machine, taskId }: { remote: Remote; machine: TaskMachine; taskId: string }): Promise<{ ok: true; question: Question | null; status: string } | { ok: false; code: string; message: string }> {
  if (!TASK_ID.test(taskId)) return { ok: false, code: 'bad_task', message: 'not a task id' };
  const r = await cli({ remote, machine, args: ['status', taskId] });
  if (!r.ok) return r;
  const v = typeof r.value === 'object' && r.value !== null ? (r.value as Record<string, unknown>) : {};
  const status = text(v['status']) ?? '';
  const c = typeof v['checkpoint'] === 'object' && v['checkpoint'] !== null ? (v['checkpoint'] as Record<string, unknown>) : null;
  const id = c === null ? null : text(c['id']);
  const options = c !== null && Array.isArray(c['options']) ? c['options'].filter((o): o is string => typeof o === 'string' && OPTION.test(o)) : [];
  if (c === null || id === null || options.length === 0) return { ok: true, question: null, status };
  return { ok: true, question: { id, options, text: typeof c['text'] === 'string' ? c['text'].slice(0, 100_000) : '' }, status };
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

  const list = async ({ servers, machines }: { servers: readonly Server[]; machines: readonly TaskMachine[] }): Promise<ServerTasks[]> =>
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
  /** After an action there: its list is read again at the next ask. */
  const forget = (server: string): void => void tried.delete(server);
  return { list, forget };
}
