// What cchand has for you, for Claudestrator's side rail, its Home and the phone: sessions and tasks on the servers that
// ask you something, sessions that wait for this laptop. Asked every minute, so tasks, read over ssh, less often.
import type { ServerTasks, TaskRow } from './claudestrator-tasks.js';
import type { RemoteRow } from './embed-sessions.js';

export interface NewsItem {
  page: 'sessions' | 'servers' | 'tasks';
  id: string;
  title: string;
  text: string;
  action: string;
}

export interface News {
  title: string;
  count: number;
  tone: 'you' | 'run' | 'plain';
  items: NewsItem[];
}

export interface NewsDeps {
  /** What the servers list now. */
  sessions: () => Promise<{ waiting: readonly (RemoteRow & { server: string })[]; servers: readonly { name: string; state: string; sessions: readonly RemoteRow[] | null }[] }>;
  tasks: () => Promise<readonly ServerTasks[]>;
  nowMs: () => number;
  /** How long the first answer waits for the tasks: a server may take its time, and the next minute has them. */
  patienceMs?: number;
}

const TASKS_FRESH_MS = 5 * 60_000;
const MOST = 5;
const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const named = (r: RemoteRow): string => r.title ?? r.project ?? r.id.slice(0, 8);

const asks = ({ server, row }: { server: string; row: RemoteRow }): NewsItem => ({ page: 'sessions', id: `${server}/${row.id}`, title: row.question?.split('\n')[0] ?? 'Claude waits for your answer', text: `${named(row)} · on ${server}`, action: 'Answer' });
const parked = (r: RemoteRow & { server: string }): NewsItem => ({ page: 'sessions', id: `${r.server}/${r.id}`, title: `${named(r)} waits for this laptop`, text: `on ${r.server}${r.from ? `, from ${r.from.name}` : ''}`, action: 'Take' });
const task = ({ server, t }: { server: string; t: TaskRow }): NewsItem => ({ page: 'tasks', id: `${server}/${t.id}`, title: t.title, text: `${t.status || 'Waits for you'} · on ${server}`, action: 'Answer' });

export class NewsReader {
  readonly #d: NewsDeps;
  #tasks: { at: number; value: readonly ServerTasks[] } | null = null;
  #reading: Promise<void> | null = null;

  constructor(deps: NewsDeps) {
    this.#d = deps;
  }

  /** Something was done to a task here: they are read again at the next question. */
  forget(): void {
    this.#tasks = null;
  }

  async #readTasks(): Promise<void> {
    const value = await this.#d.tasks();
    this.#tasks = { at: this.#d.nowMs(), value };
  }

  async #waitingTasks(): Promise<{ server: string; t: TaskRow }[]> {
    if (this.#tasks === null || this.#d.nowMs() - this.#tasks.at >= TASKS_FRESH_MS) this.#reading ??= this.#readTasks().finally(() => (this.#reading = null));
    if (this.#tasks === null && this.#reading !== null) await Promise.race([this.#reading, new Promise((resolve) => setTimeout(resolve, this.#d.patienceMs ?? 1500).unref())]);
    return (this.#tasks?.value ?? []).flatMap((s) => (s.tasks ?? []).filter((t) => t.state === 'waiting').map((t) => ({ server: s.server, t })));
  }

  /** Null: nothing to say. */
  async read(): Promise<News | null> {
    const [{ waiting, servers }, tasks] = await Promise.all([this.#d.sessions(), this.#waitingTasks()]);
    // One not reachable shows its last list: what it asked then may be answered since.
    const rows = servers.filter((s) => s.state === 'ready').flatMap((s) => (s.sessions ?? []).map((row) => ({ server: s.name, row })));
    const asking = rows.filter((r) => r.row.state === 'waiting');
    const items = [...asking.map(asks), ...tasks.map(task), ...waiting.map(parked)];
    if (items.length > 0) {
      const said = [asking.length > 0 && `${count(asking.length, 'cloud session')} ${asking.length === 1 ? 'asks' : 'ask'} you`, tasks.length > 0 && `${count(tasks.length, 'task')} on your servers ${tasks.length === 1 ? 'waits' : 'wait'} for you`, waiting.length > 0 && `${count(waiting.length, 'session')} to take here`];
      return { title: said.filter((s) => s !== false).join(', '), count: items.length, tone: 'you', items: items.slice(0, MOST) };
    }
    const running = rows.filter((r) => r.row.state === 'running').length;
    return running === 0 ? null : { title: `${count(running, 'session')} running on your servers`, count: running, tone: 'run', items: [] };
  }
}
