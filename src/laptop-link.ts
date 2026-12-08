// The server's side of the tunnel: it asks the laptop's client through the forwarded socket. What the laptop sends is
// checked here as well: the paths of a parcel by allowlist, and the folder it makes by the same manifest check `accept`
// runs on a push.
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import type { Method } from './client-api.js';
import { readParcel, writeParcel } from './parcel.js';
import { parseSessionId, type SessionId } from './session-id.js';
import { isAllowedPath } from './settings.js';
import { BUNDLE, parseTransferManifest, readTransfer, SETTINGS_DIR, TRANSCRIPT, writeManifest } from './transfer.js';

const MAX_JSON = 16 * 1024 * 1024;
const MAX_GET_BYTES = 4 * 1024 * 1024 * 1024;
const TIMEOUT_MS = 30 * 60_000;

/** What the laptop found that stops a send: a file, a line, a kind; never the value. */
export interface LinkFinding {
  file: string;
  line: number | null;
  what: string;
}

export type LinkFailure = { ok: false; reason: string; message: string; findings?: LinkFinding[] };

const MAX_FINDINGS = 100;

function findingsOf(v: unknown): LinkFinding[] {
  if (!Array.isArray(v)) return [];
  return v.slice(0, MAX_FINDINGS).flatMap((f): LinkFinding[] => {
    if (typeof f !== 'object' || f === null) return [];
    const { file, line, what } = f as Record<string, unknown>;
    if (typeof file !== 'string' || typeof what !== 'string' || (line !== null && (typeof line !== 'number' || !Number.isSafeInteger(line)))) return [];
    return [{ file: file.slice(0, 1024), line, what: what.slice(0, 100) }];
  });
}

type Answer = { kind: 'json'; status: number; body: unknown } | { kind: 'parcel'; meta: unknown };

/** One request to the laptop: JSON or a parcel out, JSON or a parcel (read into `into`) back. */
function call({ socket, method, send, into, allowed, timeoutMs = TIMEOUT_MS }: { socket: string; method: Method; send: { json: object } | { parcel: { meta: object; dir: string; paths: string[] } }; into?: string; allowed?: (p: string) => boolean; timeoutMs?: number }): Promise<Answer | LinkFailure> {
  return new Promise((resolve) => {
    const req = http.request({ socketPath: socket, method: 'POST', path: `/${method}`, timeout: timeoutMs }, (res) => {
      void (async () => {
        if (res.headers['content-type'] === 'application/x-cchand-parcel') {
          if (into === undefined || allowed === undefined) return resolve({ ok: false, reason: 'unexpected_parcel', message: `the laptop answered ${method} with files` });
          const read = await readParcel({ input: res, dir: into, allowed, maxBytes: MAX_GET_BYTES });
          return resolve(read.ok ? { kind: 'parcel', meta: read.meta } : { ok: false, reason: 'bad_parcel', message: read.message });
        }
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const c of res) {
          size += (c as Buffer).length;
          if (size > MAX_JSON) return resolve({ ok: false, reason: 'too_large', message: 'the answer is too large' });
          chunks.push(c as Buffer);
        }
        try {
          resolve({ kind: 'json', status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown });
        } catch {
          resolve({ ok: false, reason: 'bad_answer', message: `the laptop's answer to ${method} is not JSON` });
        }
      })().catch((e: unknown) => resolve({ ok: false, reason: 'link', message: e instanceof Error ? e.message : String(e) }));
    });
    req.on('timeout', () => req.destroy(new Error(`no answer to ${method} in ${Math.round(timeoutMs / 1000)} s`)));
    req.on('error', (e) => resolve({ ok: false, reason: 'not_connected', message: `the laptop is not connected: ${e.message}` }));
    if ('json' in send) req.end(JSON.stringify(send.json));
    else writeParcel({ out: req, ...send.parcel }).catch((e: unknown) => req.destroy(e instanceof Error ? e : new Error(String(e))));
  });
}

/** A JSON answer that says no, as the failure it names; anything unexpected as one too. */
function failureOf(a: Answer, method: Method): LinkFailure {
  if (a.kind === 'json' && typeof a.body === 'object' && a.body !== null && 'reason' in a.body && 'message' in a.body) {
    const failure: LinkFailure = { ok: false, reason: String(a.body.reason).slice(0, 64), message: String(a.body.message).slice(0, 500) };
    const findings = 'findings' in a.body ? findingsOf(a.body.findings) : [];
    return findings.length > 0 ? { ...failure, findings } : failure;
  }
  return { ok: false, reason: 'bad_answer', message: `the laptop's answer to ${method} is not one cchand reads` };
}

/** The laptop's sessions, as it sends them (unchecked). A list is quick, so the wait is short: a dead tunnel says so soon. */
export async function laptopList({ socket, timeoutMs = 15_000 }: { socket: string; timeoutMs?: number }): Promise<{ ok: true; sessions: unknown[] } | LinkFailure> {
  const a = await call({ socket, method: 'list', send: { json: {} }, timeoutMs });
  if ('ok' in a) return a;
  if (a.kind === 'json' && a.status === 200 && typeof a.body === 'object' && a.body !== null && 'sessions' in a.body && Array.isArray(a.body.sessions)) return { ok: true, sessions: a.body.sessions };
  return failureOf(a, 'list');
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Asks the laptop for a session and its code, into `dir` (new, empty) laid out as a push lays it out, so `accept`
 * takes it the same way. `base` is a commit this server has, for the bundle to start from; null for the whole history.
 */
export async function fetchSession({ socket, id, base, dir }: { socket: string; id: SessionId; base: string | null; dir: string }): Promise<{ ok: true } | LinkFailure> {
  await fs.promises.mkdir(dir, { recursive: true });
  const session = await call({ socket, method: 'get-session', send: { json: { id } }, into: dir, allowed: (p) => p === TRANSCRIPT || (p.startsWith(`${SETTINGS_DIR}/`) && isAllowedPath(p.slice(SETTINGS_DIR.length + 1))) });
  if ('ok' in session) return session;
  if (session.kind !== 'parcel') return failureOf(session, 'get-session');
  const code = await call({ socket, method: 'get-code', send: { json: { id, base } }, into: dir, allowed: (p) => p === BUNDLE });
  if ('ok' in code) return code;
  if (code.kind !== 'parcel') return failureOf(code, 'get-code');
  const s = session.meta;
  const c = code.meta;
  if (!isRecord(s) || !isRecord(c) || s['id'] !== id || c['id'] !== id) return { ok: false, reason: 'bad_answer', message: 'the laptop answered for another session' };
  const manifest = parseTransferManifest({
    id,
    transcriptSha256: s['transcriptSha256'],
    code: { repo: c['repo'], subdir: c['subdir'], branch: c['branch'], head: c['head'], base: c['base'], bundle: c['bundle'] },
    settings: s['settings'],
  });
  if (manifest === null) return { ok: false, reason: 'bad_answer', message: 'what the laptop sent is not in a form cchand takes' };
  await writeManifest({ dir, manifest });
  const checked = await readTransfer({ dir, id });
  return checked.ok ? { ok: true } : { ok: false, reason: 'bad_transfer', message: checked.message };
}

/** Tells the laptop the server now runs the session (after `accept`): it records the handoff, or says it changed since. */
export async function confirmHandoff({ socket, id, transcriptSha256 }: { socket: string; id: SessionId; transcriptSha256: string }): Promise<{ ok: true } | LinkFailure> {
  const a = await call({ socket, method: 'confirm-handoff', send: { json: { id, transcriptSha256 } } });
  if ('ok' in a) return a;
  return a.kind === 'json' && a.status === 200 ? { ok: true } : failureOf(a, 'confirm-handoff');
}

export type ReturnOutcome = 'created' | 'updated' | 'unchanged' | 'here-ahead' | 'forked';
const OUTCOMES: readonly string[] = ['created', 'updated', 'unchanged', 'here-ahead', 'forked'];
const isOutcome = (v: unknown): v is ReturnOutcome => typeof v === 'string' && OUTCOMES.includes(v);

export interface Returned {
  ok: true;
  outcome: ReturnOutcome;
  /** When the two copies split: the id the server's copy goes on under, on the laptop. */
  forkId: SessionId | null;
  /** The branch the server's work is on, in the laptop's repository; null when no code came. */
  branch: string | null;
  /** The laptop's copy was written after it was sent: two machines wrote the session. */
  writtenHereAfterHandoff: boolean;
}

/** Gives the laptop what `release` packed in `dir`: the code first, then the transcript, which ends the handoff there. */
export async function returnSession({ socket, id, dir }: { socket: string; id: SessionId; dir: string }): Promise<Returned | LinkFailure> {
  const read = await readTransfer({ dir, id });
  if (!read.ok) return { ok: false, reason: 'bad_transfer', message: read.message };
  const code = await call({ socket, method: 'put-code', send: { parcel: { meta: { id, head: read.manifest.code.head }, dir, paths: read.manifest.code.bundle ? [BUNDLE] : [] } } });
  if ('ok' in code) return code;
  if (code.kind !== 'json' || code.status !== 200 || !isRecord(code.body)) return failureOf(code, 'put-code');
  const session = await call({ socket, method: 'put-session', send: { parcel: { meta: { id }, dir, paths: [TRANSCRIPT] } } });
  if ('ok' in session) return session;
  if (session.kind !== 'json' || session.status !== 200 || !isRecord(session.body)) return failureOf(session, 'put-session');
  const { outcome, forkId, writtenHereAfterHandoff } = session.body;
  const branch = code.body['branch'];
  if (!isOutcome(outcome) || (branch !== null && typeof branch !== 'string')) return { ok: false, reason: 'bad_answer', message: "the laptop's answer to put-session is not one cchand reads" };
  const fork = forkId === null || forkId === undefined ? null : parseSessionId(forkId);
  return { ok: true, outcome, forkId: fork, branch: branch === null ? null : branch.slice(0, 255), writtenHereAfterHandoff: writtenHereAfterHandoff === true };
}

export const laptopSocket = (stateDir: string): string => path.join(stateDir, 'laptop.sock');
