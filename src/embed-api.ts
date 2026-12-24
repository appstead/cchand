// The calls of the plugin's page on the laptop: what it asks of this laptop's cchand, and of each server through its
// link (`/api/servers/<name>/<call>`). Send, Bring back and Take of this laptop's sessions run here, as `push`, `pull`
// and `take` do, in jobs the page follows; those of other laptops go through a server, as from the phone.
import type { EmbedFallback, EmbedReply, EmbedRoutes } from './embed.js';
import { localRows, mergeServers, parseMovedList, parseServerList, type ServerView } from './embed-sessions.js';
import { allHandoffs, markMoved, readHandoff } from './handoff.js';
import type { ServerLinks } from './host-link.js';
import { installWork, INSTALL_STEPS } from './install-there.js';
import { NewsReader, type News } from './embed-news.js';
import { localRunner } from './exec.js';
import { readClientLog } from './connect.js';
import { MAX_NAME, parseLaptopId, parseLaptopName, type Laptop } from './laptop-id.js';
import type { PhoneTunnels } from './phone-links.js';
import { checkSend, laptopNamed, pullSession, pushSession, serverLaptops, PULL_STEPS, PUSH_STEPS, type Failure, type SendCheckItem } from './laptop.js';
import type { Remote } from './remote.js';
import { chooseCheckout, forgetCheckout, listCheckouts } from './checkouts.js';
import * as os from 'node:os';
import { actOnTask, machineOf, MAX_FEEDBACK, OPTION, serverTasks, taskQuestion, TASK_ID, type ServerTasks, type TaskAction } from './claudestrator-tasks.js';
import { addServer, claudestratorMachines, claudestratorTaskMachines, knownServers, readServers, removeServer, setReachableForPhone, type Server, type TaskMachine } from './servers.js';
import { parseSessionId, type SessionId } from './session-id.js';
import { MAX_TRASHED, restoreSessions, trashSessions } from './session-trash.js';
import { takeSession, TAKE_STEPS } from './take.js';
import type { Job, JobFailure, Jobs, JobWork } from './web-jobs.js';

export interface EmbedContext {
  claudeDir: string;
  stateDir: string;
  home: string;
  /** This laptop, as `laptop.json` has it now; `rename` writes a new name there. */
  me: () => Laptop;
  rename: (name: string) => Promise<Laptop>;
  phone: PhoneTunnels;
  version: string;
  links: ServerLinks;
  jobs: Jobs;
  /** node and cchand's script here, for the hook that warns when a session sent away is opened here. */
  cli: { node: string; script: string };
  /** The server by its ssh host, as push, pull and take reach it. */
  remoteOf: (ssh: string) => Remote;
  nowMs: () => number;
}

const field = (body: unknown, key: string): unknown => (typeof body === 'object' && body !== null && key in body ? (body as Record<string, unknown>)[key] : undefined);
const refuse = (status: number, reason: string, message: string): EmbedReply => ({ status, body: { ok: false, reason, message } });

/** `{ ids: [...] }`: session ids, none out of form, at least one and not too many; else null. */
function idsOf(body: unknown): SessionId[] | null {
  const v = field(body, 'ids');
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_TRASHED) return null;
  const ids = v.map(parseSessionId);
  return ids.every((id): id is SessionId => id !== null) ? ids : null;
}

/** `{ action, option?, feedback?, yes? }`: an action on a task; null for one out of form. */
function actionOf(body: unknown): TaskAction | null {
  const kind = field(body, 'action');
  if (kind === 'stop' || kind === 'resume') return { kind };
  // Offered to this machine as Claudestrator here names itself, which takes in what is offered to it.
  if (kind === 'bring') return { kind, to: os.hostname() };
  if (kind !== 'answer') return null;
  const option = field(body, 'option');
  const feedback = field(body, 'feedback');
  if (typeof option !== 'string' || !OPTION.test(option)) return null;
  if (feedback !== undefined && feedback !== null && (typeof feedback !== 'string' || feedback.length > MAX_FEEDBACK)) return null;
  return { kind, option, feedback: typeof feedback === 'string' && feedback.trim() !== '' ? feedback : null, yes: field(body, 'yes') === true };
}

/** A failure for the page: credentials by file, line and kind, never the value. */
function jobFailure(f: Failure): { ok: false } & JobFailure {
  const findings = f.findings?.map((x) => ({ file: x.file, line: x.line ?? null, what: x.what }));
  return { ok: false, reason: f.reason, message: f.message, ...(findings !== undefined && { findings }) };
}

/** The page's calls, and what Claudestrator is told waits here. */
export function embedApi(ctx: EmbedContext): { routes: EmbedRoutes; news: () => Promise<News | null> } {
  const { stateDir, links, jobs, phone } = ctx;
  /** Each server's list as last read, shown while it cannot be reached. */
  const lastListed = new Map<string, { list: NonNullable<ServerView['list']>; at: number }>();
  const tasksOf = serverTasks({ remoteOf: ctx.remoteOf, nowMs: ctx.nowMs });

  /** A server of the list that is one of Claudestrator's machines, and a task id. */
  async function taskAt(server: unknown, taskId: unknown): Promise<{ ok: true; server: string; machine: TaskMachine; taskId: string } | { ok: false; reply: EmbedReply }> {
    const s = await serverNamed(server);
    if (s === null || typeof taskId !== 'string' || !TASK_ID.test(taskId)) return { ok: false, reply: refuse(400, 'bad_request', 'name a server in the list and a task') };
    const machine = machineOf({ server: s, machines: await claudestratorTaskMachines({ home: ctx.home }) });
    if (machine === null) return { ok: false, reply: refuse(404, 'not_a_machine', `${s.name} is not one of Claudestrator's machines`) };
    return { ok: true, server: s.name, machine, taskId };
  }

  const servers = async (): Promise<Server[]> => {
    const all = await knownServers({ stateDir });
    links.sync(all);
    return all;
  };
  const serverNamed = async (value: unknown): Promise<Server | null> => (typeof value === 'string' ? ((await servers()).find((s) => s.name === value) ?? null) : null);

  async function viewOf(s: Server): Promise<ServerView> {
    const link = links.get(s.name);
    const state = link?.state() ?? { state: 'connecting' as const };
    let list: ServerView['list'] = null;
    if (link !== undefined && state.state === 'ready') {
      const r = await link.call({ method: 'GET', route: 'sessions', query: new URLSearchParams(), body: null });
      list = r.status === 200 ? parseServerList(r.body) : null;
      if (list !== null) lastListed.set(s.name, { list, at: ctx.nowMs() });
    }
    const cached = list === null ? lastListed.get(s.name) : undefined;
    return {
      name: s.name,
      state: state.state,
      ...('error' in state && { error: state.error }),
      list: list ?? cached?.list ?? null,
      ...(cached !== undefined && { cachedAt: new Date(cached.at).toISOString() }),
    };
  }

  /**
   * Asks each server reachable which of the sessions this laptop sent it another laptop took, and records it as a
   * bring-back that met it would: the list says "moved to", and a send of it is refused, before anyone tries.
   */
  async function learnMoves({ all, me }: { all: readonly Server[]; me: Laptop }): Promise<void> {
    const away = (await allHandoffs({ stateDir })).filter((h) => h.moved === undefined);
    await Promise.all(
      all.map(async (s) => {
        const ids = away.filter((h) => h.host === s.ssh).map((h) => h.id);
        const link = links.get(s.name);
        if (ids.length === 0 || link === undefined || link.state().state !== 'ready') return;
        const r = await link.call({ method: 'GET', route: 'moved', query: new URLSearchParams({ ids: ids.join(',') }), body: null });
        for (const m of parseMovedList(r.body)) if (ids.includes(m.id) && m.to.id !== me.id) await markMoved({ stateDir, id: m.id, to: m.to.name, at: m.at });
      }),
    );
  }

  /** Whether the server can take a session now: reachable, and for one that runs there, Claude signed in. */
  async function serverCheck({ server, waits }: { server: Server; waits: boolean }): Promise<SendCheckItem> {
    const link = links.get(server.name);
    const state = link?.state();
    if (link === undefined || state?.state !== 'ready') return { key: 'server', ok: false, label: `${server.name} is not reachable now`, ...(state !== undefined && 'error' in state && { detail: state.error }) };
    if (waits) return { key: 'server', ok: true, label: `${server.name} is reachable; the session waits there, Claude does not start` };
    const r = await link.call({ method: 'GET', route: 'status', query: new URLSearchParams(), body: null });
    const ready = field(field(r.body, 'claude'), 'ready') === true;
    return { key: 'server', ok: ready, label: ready ? `${server.name} is ready: Claude installed and signed in` : `Claude on ${server.name} is not signed in`, ...(!ready && { detail: 'Sign it in under the server → Claude account' }) };
  }

  /** One move of a session at a time: a second waits for the first to end. */
  function start({ kind, id, steps, work }: { kind: Job['kind']; id: SessionId; steps: readonly { key: string; label: string }[]; work: JobWork }): EmbedReply {
    const running = jobs.runningFor(id);
    if (running !== undefined) return { status: 409, body: { ok: false, reason: 'busy', message: 'this session is being moved already', job: running } };
    return { status: 202, body: { ok: true, job: jobs.start({ kind, session: id, steps, work }).job } };
  }

  const allTasks = async (): Promise<ServerTasks[]> => {
    const [all, machines] = await Promise.all([servers(), claudestratorTaskMachines({ home: ctx.home })]);
    return tasksOf.list({ servers: all, machines });
  };
  const listed = async (me: Laptop) => mergeServers({ me, servers: await Promise.all((await servers()).map(viewOf)) });
  const reader = new NewsReader({ sessions: () => listed(ctx.me()), tasks: allTasks, nowMs: ctx.nowMs });
  /** An install under way, by its server: a second try follows the first. */
  const installing = new Map<string, string>();

  const routes: EmbedRoutes = {
    'GET /api/me': async () => ({ status: 200, body: { ok: true, laptop: ctx.me(), version: ctx.version } }),

    /** Renames this laptop; its tunnels say hello again, so the servers show the new name. */
    'POST /api/me/name': async ({ body }) => {
      const name = parseLaptopName(field(body, 'name'));
      if (name === null) return refuse(400, 'bad_name', `a laptop's name is 1 to ${MAX_NAME} characters, without control characters`);
      const laptop = await ctx.rename(name);
      await phone.reconnect();
      return { status: 200, body: { ok: true, laptop } };
    },

    /** Turns this laptop's tunnel to a server on or off while the plugin is open. */
    'POST /api/servers/phone': async ({ body }) => {
      const server = await serverNamed(field(body, 'server'));
      const on = field(body, 'on');
      if (server === null || typeof on !== 'boolean') return refuse(400, 'bad_request', 'name a server in the list, and on: true or false');
      await setReachableForPhone({ stateDir, server, on });
      await phone.sync((await servers()).filter((s) => s.reachableForPhone));
      return { status: 200, body: { ok: true, phone: phone.state(server.name) } };
    },

    /** What the servers asked of this laptop: the last lines of `client.log`, which holds no contents. */
    'GET /api/client-log': async () => ({ status: 200, body: { ok: true, entries: await readClientLog({ stateDir, max: 50 }) } }),

    // The list is read again on each call: a server added in another window, or a session sent from a terminal, shows.
    'GET /api/servers': async () => {
      const [all, added, machines] = await Promise.all([servers(), readServers({ stateDir }), claudestratorMachines({ home: ctx.home })]);
      const listed = new Set(added.flatMap((s) => [s.name, s.ssh]));
      return {
        status: 200,
        body: {
          ok: true,
          servers: all.map((s) => ({ ...s, added: added.some((a) => a.name === s.name), ...(links.get(s.name)?.state() ?? { state: 'connecting' }), phone: phone.state(s.name) })),
          // Offered, not added: Claudestrator's machine and cchand's server are not always the same.
          suggested: machines.filter((m) => !listed.has(m.name) && !listed.has(m.ssh)),
        },
      };
    },

    'POST /api/servers/add': async ({ body }) => {
      const ssh = field(body, 'ssh');
      const name = field(body, 'name');
      if (typeof ssh !== 'string') return refuse(400, 'bad_request', 'name the server by its ssh host');
      const r = await addServer({ stateDir, name: typeof name === 'string' && name !== '' ? name : ssh, ssh });
      if (!r.ok) return refuse(r.reason === 'exists' ? 409 : 400, r.reason, r.message);
      await servers();
      return { status: 200, body: { ok: true } };
    },

    /** Tries a server that is not reachable again now, rather than when its pause ends. */
    'POST /api/servers/retry': async ({ body }) => {
      const server = await serverNamed(field(body, 'server'));
      const link = server === null ? undefined : links.get(server.name);
      if (link === undefined) return refuse(400, 'bad_request', 'name a server in the list');
      link.retry();
      return { status: 200, body: { ok: true } };
    },

    /** Installs this laptop's cchand on a server that has none, once the user agreed. */
    'POST /api/servers/install': async ({ body }) => {
      const server = await serverNamed(field(body, 'server'));
      if (server === null) return refuse(400, 'bad_request', 'name a server in the list');
      if (field(body, 'confirmed') !== true) return refuse(409, 'needs_confirmation', `installing cchand on ${server.name} needs your yes`);
      const running = jobs.get(installing.get(server.name) ?? '');
      if (running?.state === 'running') return { status: 202, body: { ok: true, job: running } };
      const work = installWork({ remote: ctx.remoteOf(server.ssh), runner: localRunner });
      const { job, done } = jobs.start({ kind: 'install', session: null, steps: INSTALL_STEPS, work });
      installing.set(server.name, job.id);
      void done.then(() => (job.state === 'done' ? links.get(server.name)?.retry() : undefined));
      return { status: 202, body: { ok: true, job } };
    },

    'POST /api/servers/remove': async ({ body }) => {
      const name = field(body, 'name');
      if (typeof name !== 'string') return refuse(400, 'bad_request', 'name the server');
      await removeServer({ stateDir, name });
      const all = await servers();
      await phone.sync(all.filter((s) => s.reachableForPhone));
      return { status: 200, body: { ok: true, stillListed: all.some((s) => s.name === name) } };
    },

    /** Claudestrator's tasks on each server that is one of its machines, as `claudestrator tasks` says there. */
    'GET /api/tasks': async () => {
      return { status: 200, body: { ok: true, servers: await allTasks() } };
    },

    /** The question a task there waits on, with its options. */
    'GET /api/tasks/question': async ({ query }) => {
      const at = await taskAt(query.get('server'), query.get('task'));
      if (!at.ok) return at.reply;
      const r = await taskQuestion({ remote: ctx.remoteOf(at.machine.ssh), machine: at.machine, taskId: at.taskId });
      return r.ok ? { status: 200, body: r } : refuse(502, r.code, r.message);
    },

    /** Stop, resume, answer a task there, or bring it here: Claudestrator in this editor takes it in. */
    'POST /api/tasks/act': async ({ body }) => {
      const at = await taskAt(field(body, 'server'), field(body, 'taskId'));
      if (!at.ok) return at.reply;
      const action = actionOf(body);
      if (action === null) return refuse(400, 'bad_request', `the action is stop, resume, bring, or answer with an option (and feedback up to ${MAX_FEEDBACK} characters)`);
      const r = await actOnTask({ remote: ctx.remoteOf(at.machine.ssh), machine: at.machine, taskId: at.taskId, action });
      tasksOf.forget(at.server);
      reader.forget();
      return r.ok ? { status: 200, body: { ok: true, value: r.value } } : refuse(r.code === 'needs_yes' ? 409 : 502, r.code, r.message);
    },

    'GET /api/checkouts': async () => ({ status: 200, body: { ok: true, checkouts: await listCheckouts({ stateDir }) } }),

    'POST /api/checkouts/choose': async ({ body }) => {
      const remote = field(body, 'remote');
      const dir = field(body, 'dir');
      if (typeof remote !== 'string' || typeof dir !== 'string') return refuse(400, 'bad_request', 'name the origin and the checkout');
      const r = await chooseCheckout({ stateDir, remote, dir });
      return r.ok ? { status: 200, body: r } : refuse(400, r.reason, r.message);
    },

    'POST /api/checkouts/forget': async ({ body }) => {
      const remote = field(body, 'remote');
      if (typeof remote !== 'string') return refuse(400, 'bad_request', 'name the origin');
      await forgetCheckout({ stateDir, remote });
      return { status: 200, body: { ok: true } };
    },

    'GET /api/sessions': async () => {
      const me = ctx.me();
      const all = await servers();
      const merged = await listed(me);
      await learnMoves({ all, me });
      const local = await localRows({ claudeDir: ctx.claudeDir, stateDir, nowMs: ctx.nowMs() });
      return { status: 200, body: { ok: true, me, laptop: local, ...merged } };
    },

    /** What a send would meet, nothing sent: the session here, its code and settings, and the server. */
    'POST /api/send/check': async ({ body }) => {
      const id = parseSessionId(field(body, 'id'));
      const server = await serverNamed(field(body, 'server'));
      if (id === null || server === null) return refuse(400, 'bad_request', 'name the session and a server in the list');
      const check = await checkSend({ claudeDir: ctx.claudeDir, stateDir, home: ctx.home, id, nowMs: ctx.nowMs(), fork: field(body, 'fork') === true });
      if (!check.ok) return refuse(404, check.reason, check.message);
      const forId = field(body, 'for');
      const checks = [...check.checks, await serverCheck({ server, waits: typeof forId === 'string' })];
      return { status: 200, body: { ok: true, checks, blocked: checks.some((c) => c.ok === false) } };
    },

    /** Send to a server, or (`for`, a laptop's id) to wait there for another laptop. */
    'POST /api/send': async ({ body }) => {
      const id = parseSessionId(field(body, 'id'));
      const server = await serverNamed(field(body, 'server'));
      const forId = field(body, 'for');
      if (id === null || server === null || (forId !== undefined && forId !== null && parseLaptopId(forId) === null)) {
        return refuse(400, 'bad_request', 'name the session, a server in the list, and the laptop by its id if any');
      }
      const fork = field(body, 'fork') === true;
      return start({
        kind: 'send',
        id,
        steps: PUSH_STEPS,
        work: async (step) => {
          const remote = ctx.remoteOf(server.ssh);
          let forLaptop: Laptop | null = null;
          if (typeof forId === 'string') {
            const listed = await serverLaptops(remote);
            if (!listed.ok) return jobFailure(listed);
            const found = laptopNamed({ laptops: listed.laptops, named: forId });
            if (!found.ok) return jobFailure(found);
            forLaptop = found.laptop;
          }
          const r = await pushSession({ claudeDir: ctx.claudeDir, stateDir, home: ctx.home, remote, cli: ctx.cli, nowMs: ctx.nowMs(), id, cwd: '', laptop: ctx.me(), forLaptop, fork, onStep: step });
          if (!r.ok) return jobFailure(r);
          const { ok: _ok, ...result } = r;
          return { ok: true, result: { ...result, server: server.name, ...(forLaptop !== null && { for: forLaptop }) } };
        },
      });
    },

    /** Bring a session of this laptop back from the server it went to. */
    /** Deletes sessions of this laptop: into cchand's trash, from where `restore` puts them back. */
    'POST /api/sessions/delete': async ({ body }) => {
      const ids = idsOf(body);
      if (ids === null) return refuse(400, 'bad_request', `name up to ${MAX_TRASHED} sessions by their ids`);
      const r = await trashSessions({ claudeDir: ctx.claudeDir, stateDir, ids, nowMs: ctx.nowMs(), busy: (id) => jobs.runningFor(id) !== undefined });
      return { status: 200, body: { ok: true, ...r } };
    },

    'POST /api/sessions/restore': async ({ body }) => {
      const ids = idsOf(body);
      if (ids === null) return refuse(400, 'bad_request', `name up to ${MAX_TRASHED} sessions by their ids`);
      return { status: 200, body: { ok: true, ...(await restoreSessions({ stateDir, ids })) } };
    },

    'POST /api/bring-back': async ({ body }) => {
      const id = parseSessionId(field(body, 'id'));
      if (id === null) return refuse(400, 'bad_request', 'name the session by its id');
      const handoff = await readHandoff({ stateDir, id });
      if (handoff === null || handoff.moved !== undefined) return refuse(404, 'not_handed_off', `session ${id} is not on a server`);
      return start({
        kind: 'bring-back',
        id,
        steps: PULL_STEPS,
        work: async (step) => {
          const r = await pullSession({ claudeDir: ctx.claudeDir, stateDir, remote: ctx.remoteOf(handoff.host), id, onStep: step });
          if (!r.ok) return jobFailure(r);
          const { ok: _ok, ...result } = r;
          return { ok: true, result };
        },
      });
    },

    /** Take here a session that waits on a server: for this laptop, or with `anyway` for another. */
    'POST /api/take': async ({ body }) => {
      const id = parseSessionId(field(body, 'id'));
      const server = await serverNamed(field(body, 'server'));
      const into = field(body, 'into');
      if (id === null || server === null || (into !== undefined && into !== null && typeof into !== 'string')) {
        return refuse(400, 'bad_request', 'name the session, a server in the list, and a checkout path if any');
      }
      return start({
        kind: 'take',
        id,
        steps: TAKE_STEPS,
        work: async (step) => {
          const dir = typeof into === 'string' && into !== '' ? into : null;
          const r = await takeSession({ claudeDir: ctx.claudeDir, stateDir, remote: ctx.remoteOf(server.ssh), id, laptop: ctx.me(), into: dir, anyway: field(body, 'anyway') === true, onStep: step });
          if (!r.ok) return { ...jobFailure(r), ...(r.candidates !== undefined && { candidates: r.candidates }) };
          const { ok: _ok, ...result } = r;
          return { ok: true, result: { ...result, server: server.name } };
        },
      });
    },

    'GET /api/job': async ({ query }) => {
      const job = jobs.get(query.get('id') ?? '');
      return job === undefined ? refuse(404, 'not_found', 'no such job') : { status: 200, body: { ok: true, job } };
    },
  };
  return { routes, news: () => reader.read() };
}

const PROXIED = /^\/api\/servers\/([^/]{1,300})\/([a-z][a-z/-]{0,40})$/;

/** `/api/servers/<name>/<call>`: the call, through the link to that server. */
export function proxyToServers({ links }: { links: ServerLinks }): EmbedFallback {
  return async ({ method, path, query, body }) => {
    const m = PROXIED.exec(path);
    if (m === null || m[1] === undefined || m[2] === undefined) return null;
    let name: string;
    try {
      name = decodeURIComponent(m[1]);
    } catch {
      return null;
    }
    const link = links.get(name);
    if (link === undefined) return { status: 404, body: { ok: false, reason: 'unknown_server', message: `no server ${name} in the list` } };
    return link.call({ method, route: m[2], query, body });
  };
}
