// The laptop's client: the only things the server may ask of this machine through the tunnel. Six methods and no
// more: no method reads a path the server names or runs what it says. A session is named by id, checked as a UUID and
// then looked up in this machine's own list; every request is written to the client's log.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Readable } from 'node:stream';
import { exportCode, importCode } from './code.js';
import { Git } from './git.js';
import { remoteOf } from './git-remote.js';
import { readHandoff, recordHandoff } from './handoff.js';
import { sha256File } from './hash.js';
import { cchandCommand, cchandHooks, isCchandGroup } from './hook.js';
import { readParcel } from './parcel.js';
import { pullTranscript } from './pull.js';
import { parseSessionId, type SessionId } from './session-id.js';
import { findSession, isActive, listSessions } from './sessions.js';
import { addHooks, collectSettings } from './settings.js';
import { BUNDLE, SETTINGS_DIR, TRANSCRIPT } from './transfer.js';

export const METHODS = ['list', 'get-session', 'get-code', 'confirm-handoff', 'put-session', 'put-code'] as const;
export type Method = (typeof METHODS)[number];
export const isMethod = (word: string): word is Method => (METHODS as readonly string[]).includes(word);

export interface ClientContext {
  claudeDir: string;
  /** cchand's own folder here: handoff records, the log. */
  stateDir: string;
  home: string;
  nowMs: () => number;
  /** The ssh host the tunnel goes to: the server a confirmed session is now on. */
  host: string;
  /** node and cchand's script, for the hook that warns when a handed-off session is opened here. */
  cli: { node: string; script: string };
}

/** What goes back: a JSON answer, or a parcel of files from a folder the caller removes once it is sent. */
export type Reply =
  | { kind: 'json'; status: number; body: Record<string, unknown> }
  | { kind: 'parcel'; meta: Record<string, unknown>; dir: string; paths: string[] };

const MAX_ARGS = 64 * 1024;
const MAX_PUT_BYTES = 4 * 1024 * 1024 * 1024;

const refuse = (status: number, reason: string, message: string, extra: Record<string, unknown> = {}): Reply => ({ kind: 'json', status, body: { ok: false, reason, message, ...extra } });

async function readArgs(input: Readable): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buf.length;
    if (size > MAX_ARGS) return null;
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') return {};
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const onlyKeys = (v: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(v).every((k) => keys.includes(k));

/** The session id of the request, if it is one and this machine has it: a session here, or one it handed off. */
async function knownSession({ ctx, value }: { ctx: ClientContext; value: unknown }): Promise<{ id: SessionId; cwd: string | null } | Reply> {
  const id = parseSessionId(value);
  if (id === null) return refuse(400, 'bad_id', 'not a session id');
  const session = await findSession({ claudeDir: ctx.claudeDir, id });
  const handoff = await readHandoff({ stateDir: ctx.stateDir, id });
  if (session === null && handoff === null) return refuse(404, 'unknown_session', `no session ${id} on this machine`);
  return { id, cwd: handoff?.cwd ?? session?.cwd ?? null };
}

const stage = (): Promise<string> => fs.promises.mkdtemp(path.join(os.tmpdir(), 'cchand-client-'));

async function list(ctx: ClientContext): Promise<Reply> {
  const sessions = await listSessions({ claudeDir: ctx.claudeDir });
  const nowMs = ctx.nowMs();
  const out = [];
  for (const s of sessions) {
    const handoff = await readHandoff({ stateDir: ctx.stateDir, id: s.id });
    out.push({ id: s.id, cwd: s.cwd, mtimeMs: s.mtimeMs, size: s.size, active: isActive({ session: s, nowMs }), handedTo: handoff?.host ?? null });
  }
  return { kind: 'json', status: 200, body: { ok: true, sessions: out } };
}

async function getSession(ctx: ClientContext, args: Record<string, unknown>): Promise<Reply> {
  if (!onlyKeys(args, ['id'])) return refuse(400, 'bad_args', 'get-session takes only an id');
  const id = parseSessionId(args['id']);
  if (id === null) return refuse(400, 'bad_id', 'not a session id');
  const session = await findSession({ claudeDir: ctx.claudeDir, id });
  if (session === null) return refuse(404, 'unknown_session', `no session ${id} on this machine`);
  if (isActive({ session, nowMs: ctx.nowMs() })) return refuse(409, 'active', `session ${id} is being written`);
  if ((await readHandoff({ stateDir: ctx.stateDir, id })) !== null) return refuse(409, 'handed_off', `session ${id} is already away`);
  const settings = await collectSettings({ claudeDir: ctx.claudeDir, home: ctx.home });
  if (!settings.ok) {
    return settings.reason === 'secrets'
      ? refuse(422, 'secrets', 'the settings hold credentials', { findings: settings.findings.map((f) => ({ file: f.file, line: f.line ?? null, what: f.what })) })
      : refuse(413, settings.reason, settings.message);
  }
  const dir = await stage();
  await fs.promises.copyFile(session.file, path.join(dir, TRANSCRIPT));
  const paths = [TRANSCRIPT];
  for (const f of settings.manifest.files) {
    const target = path.join(dir, SETTINGS_DIR, ...f.path.split('/'));
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.copyFile(path.join(ctx.claudeDir, ...f.path.split('/')), target);
    paths.push(`${SETTINGS_DIR}/${f.path}`);
  }
  const meta = { id, cwd: session.cwd, transcriptSha256: await sha256File(path.join(dir, TRANSCRIPT)), settings: settings.manifest };
  return { kind: 'parcel', meta, dir, paths };
}

async function getCode(ctx: ClientContext, args: Record<string, unknown>): Promise<Reply> {
  if (!onlyKeys(args, ['id', 'base'])) return refuse(400, 'bad_args', 'get-code takes an id and a base');
  const base = args['base'] ?? null;
  if (base !== null && (typeof base !== 'string' || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(base))) return refuse(400, 'bad_args', 'the base is not a commit');
  const id = parseSessionId(args['id']);
  if (id === null) return refuse(400, 'bad_id', 'not a session id');
  const session = await findSession({ claudeDir: ctx.claudeDir, id });
  if (session === null) return refuse(404, 'unknown_session', `no session ${id} on this machine`);
  // The code is taken from where the session ran, as its own transcript says: never from a folder the server names.
  if (session.cwd === null) return refuse(409, 'no_cwd', `the transcript of ${id} does not say where it ran`);
  const probe = new Git(session.cwd);
  const top = await probe.run(['rev-parse', '--show-toplevel']);
  if (top.code !== 0) return refuse(409, 'not_repo', `session ${id} did not run in a git repository`);
  const dir = await stage();
  const code = await exportCode({ cwd: session.cwd, id, out: path.join(dir, BUNDLE), base });
  if (!code.ok) {
    await fs.promises.rm(dir, { recursive: true, force: true });
    return code.reason === 'secrets'
      ? refuse(422, 'secrets', 'the unsaved work holds credentials', { findings: (code.findings ?? []).map((f) => ({ file: f.file, line: f.line ?? null, what: f.what })) })
      : refuse(409, code.reason, `the code of ${id} cannot go: ${code.reason}`);
  }
  const subdir = (await probe.out(['rev-parse', '--show-prefix'])).replace(/\/$/, '');
  const meta = { id, repo: path.basename(top.stdout.trim()), subdir, branch: code.branch, head: code.head, base: code.base, bundle: code.bundle !== null, remote: await remoteOf(top.stdout.trim()) };
  return { kind: 'parcel', meta, dir, paths: code.bundle === null ? [] : [BUNDLE] };
}

/**
 * The server has the session running: from now on it is the server's. Recorded only if the copy here is still the one
 * `get-session` gave (by its hash) and nobody is writing it, so the two never both go on unnoticed.
 */
async function confirmHandoff(ctx: ClientContext, args: Record<string, unknown>): Promise<Reply> {
  if (!onlyKeys(args, ['id', 'transcriptSha256'])) return refuse(400, 'bad_args', 'confirm-handoff takes an id and the hash of the transcript');
  const sha256 = args['transcriptSha256'];
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return refuse(400, 'bad_args', 'not a sha256');
  const id = parseSessionId(args['id']);
  if (id === null) return refuse(400, 'bad_id', 'not a session id');
  const session = await findSession({ claudeDir: ctx.claudeDir, id });
  if (session === null || session.cwd === null) return refuse(404, 'unknown_session', `no session ${id} on this machine`);
  if ((await readHandoff({ stateDir: ctx.stateDir, id })) !== null) return refuse(409, 'handed_off', `session ${id} is already recorded as away`);
  if (isActive({ session, nowMs: ctx.nowMs() }) || (await sha256File(session.file)) !== sha256) {
    return refuse(409, 'changed_here', `session ${id} was written here after it was sent: stop it on the server, and send it again`);
  }
  await recordHandoff({ stateDir: ctx.stateDir, handoff: { id, host: ctx.host, sha256, at: new Date(ctx.nowMs()).toISOString(), cwd: session.cwd } });
  await addHooks({ claudeDir: ctx.claudeDir, hooks: cchandHooks({ command: cchandCommand(ctx.cli), role: 'laptop' }), stale: isCchandGroup });
  return { kind: 'json', status: 200, body: { ok: true } };
}

/** A parcel that arrived, into a fresh folder; its meta must be an object with only `keys`. */
async function receive({ input, only, keys }: { input: Readable; only: string; keys: readonly string[] }): Promise<{ dir: string; meta: Record<string, unknown>; files: string[] } | Reply> {
  const dir = await stage();
  const read = await readParcel({ input, dir, allowed: (p) => p === only, maxBytes: MAX_PUT_BYTES });
  const meta = read.ok ? read.meta : null;
  if (!read.ok || typeof meta !== 'object' || meta === null || Array.isArray(meta) || !onlyKeys(meta as Record<string, unknown>, keys)) {
    await fs.promises.rm(dir, { recursive: true, force: true });
    return refuse(400, 'bad_parcel', read.ok ? 'the parcel says what this method does not take' : read.message);
  }
  return { dir, meta: meta as Record<string, unknown>, files: read.files.map((f) => f.path) };
}

async function putSession(ctx: ClientContext, input: Readable): Promise<Reply> {
  const got = await receive({ input, only: TRANSCRIPT, keys: ['id'] });
  if ('kind' in got) return got;
  try {
    const known = await knownSession({ ctx, value: got.meta['id'] });
    if ('kind' in known) return known;
    if (known.cwd === null) return refuse(409, 'no_cwd', `where session ${known.id} ran is not known here`);
    if (!got.files.includes(TRANSCRIPT)) return refuse(400, 'bad_parcel', 'no transcript in the parcel');
    // Only under this machine's Claude folder, and never over a version: the old copy is kept, a split becomes a fork.
    const pulled = await pullTranscript({ claudeDir: ctx.claudeDir, stateDir: ctx.stateDir, id: known.id, cwd: known.cwd, source: path.join(got.dir, TRANSCRIPT) });
    const forkId = pulled.outcome.kind === 'forked' ? pulled.outcome.fork.id : null;
    return { kind: 'json', status: 200, body: { ok: true, outcome: pulled.outcome.kind, forkId, writtenHereAfterHandoff: pulled.writtenHereAfterHandoff } };
  } finally {
    await fs.promises.rm(got.dir, { recursive: true, force: true });
  }
}

async function putCode(ctx: ClientContext, input: Readable): Promise<Reply> {
  const got = await receive({ input, only: BUNDLE, keys: ['id', 'head'] });
  if ('kind' in got) return got;
  try {
    const known = await knownSession({ ctx, value: got.meta['id'] });
    if ('kind' in known) return known;
    const head = got.meta['head'];
    if (typeof head !== 'string' || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(head)) return refuse(400, 'bad_parcel', 'the head is not a commit');
    if (known.cwd === null) return refuse(409, 'no_cwd', `where session ${known.id} ran is not known here`);
    const top = await new Git(known.cwd).run(['rev-parse', '--show-toplevel']);
    if (top.code !== 0) return refuse(409, 'not_repo', `${known.cwd} is not in a git repository`);
    // Only into the session's own repository, as the branch handoff/<id>, moved only forward; the checkout is not touched.
    const imported = await importCode({ dir: top.stdout.trim(), id: known.id, bundle: got.files.includes(BUNDLE) ? path.join(got.dir, BUNDLE) : null, head });
    if (!imported.ok) return refuse(409, imported.reason, imported.message);
    return { kind: 'json', status: 200, body: { ok: true, branch: imported.branch, head: imported.head } };
  } finally {
    await fs.promises.rm(got.dir, { recursive: true, force: true });
  }
}

/** Answers one request. A method not in the list is refused before anything is read. */
export async function handle({ method, input, ctx }: { method: string; input: Readable; ctx: ClientContext }): Promise<Reply> {
  if (!isMethod(method)) return refuse(404, 'no_such_method', `the client answers ${METHODS.join(', ')}`);
  switch (method) {
    case 'list':
    case 'get-session':
    case 'get-code':
    case 'confirm-handoff': {
      const args = await readArgs(input);
      if (args === null) return refuse(400, 'bad_args', 'the arguments are not a small JSON object');
      if (method === 'list') return list(ctx);
      if (method === 'get-session') return getSession(ctx, args);
      return method === 'get-code' ? getCode(ctx, args) : confirmHandoff(ctx, args);
    }
    case 'put-session':
      return putSession(ctx, input);
    case 'put-code':
      return putCode(ctx, input);
    default: {
      const unreachable: never = method;
      throw new Error(`unhandled method: ${String(unreachable)}`);
    }
  }
}
