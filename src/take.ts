// `cchand take`: this laptop takes a session that waits on the server for a laptop, as `pull` takes one back. The code
// comes as the branch `handoff/<id>` in this laptop's own checkout of the repository, its working tree untouched; the
// transcript goes beside this laptop's sessions, and nothing here is overwritten.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { commitsHere, findCheckout } from './checkouts.js';
import { importCode } from './code.js';
import type { ExecResult } from './exec.js';
import { parseLaptopId, parseLaptopName, type Laptop } from './laptop-id.js';
import { remoteFailure, type Failure, type Step } from './laptop.js';
import { isRemote } from './git-remote.js';
import { MAX_HAVE } from './parked-records.js';
import { pullTranscript, type PullOutcome } from './pull.js';
import type { Remote } from './remote.js';
import { outgoingOf } from './server-paths.js';
import { parseSessionId, type SessionId } from './session-id.js';
import { BUNDLE, readTransfer, TRANSCRIPT } from './transfer.js';

export interface Waiting {
  id: SessionId;
  for: Laptop;
  from: Laptop | null;
  repo: string;
  remote: string | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const laptopOf = (v: unknown): Laptop | null => {
  if (!isRecord(v)) return null;
  const id = parseLaptopId(v['id']);
  const name = parseLaptopName(v['name']);
  return id === null || name === null ? null : { id, name };
};

/** The sessions that wait on the server, as `cchand parked` lists them. */
export async function waitingOn(remote: Remote): Promise<{ ok: true; waiting: Waiting[] } | Failure> {
  const r = await remote.run('cchand', ['parked']);
  if (r.code !== 0) return remoteFailure(`${remote.host} did not say what waits there`, r);
  let parsed: unknown;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    return { ok: false, reason: 'bad_answer', message: `${remote.host} answered with something that is not JSON` };
  }
  const list = isRecord(parsed) && Array.isArray(parsed['parked']) ? parsed['parked'] : [];
  const waiting = list.flatMap((v): Waiting[] => {
    const id = isRecord(v) ? parseSessionId(v['id']) : null;
    if (!isRecord(v) || id === null || typeof v['repo'] !== 'string') return [];
    const forLaptop = laptopOf(v['for']);
    const remote = typeof v['remote'] === 'string' && isRemote(v['remote']) ? v['remote'] : null;
    return forLaptop === null ? [] : [{ id, for: forLaptop, from: v['from'] === null ? null : laptopOf(v['from']), repo: v['repo'].slice(0, 255), remote }];
  });
  return { ok: true, waiting };
}

export interface TakeArgs {
  claudeDir: string;
  stateDir: string;
  remote: Remote;
  id: SessionId;
  /** This laptop. */
  laptop: Laptop;
  /** The checkout to take it into, when the user named one. */
  into: string | null;
  /** Take it though it waits for another laptop. */
  anyway: boolean;
  onStep?: Step;
}

export const TAKE_STEPS = [
  { key: 'find', label: 'Finding this laptop\'s checkout of the repository' },
  { key: 'pack', label: 'Packing the work on the server' },
  { key: 'download', label: 'Copying it here' },
  { key: 'code', label: 'Taking the work as the branch handoff/<id>' },
  { key: 'transcript', label: 'Putting the transcript in place' },
  { key: 'taken', label: 'Letting the server know' },
] as const;

export type TakeResult =
  | {
      ok: true;
      id: SessionId;
      outcome: PullOutcome;
      /** The checkout here it came into, and where in it the session runs. */
      checkout: string;
      cwd: string;
      branch: string | null;
      /** Set when the server could not let it go; the session is here all the same. */
      serverNote?: string;
    }
  | (Failure & { candidates?: string[] });

const failed = (what: string, r: ExecResult, remote: Remote): Failure => remoteFailure(`${remote.host} ${what}`, r);

export async function takeSession({ claudeDir, stateDir, remote, id, laptop, into, anyway, onStep = () => undefined }: TakeArgs): Promise<TakeResult> {
  onStep('find');
  const listed = await waitingOn(remote);
  if (!listed.ok) return listed;
  const waiting = listed.waiting.find((w) => w.id === id);
  if (waiting === undefined) return { ok: false, reason: 'not_parked', message: `session ${id} does not wait on ${remote.host} for a laptop` };
  if (waiting.for.id !== laptop.id && !anyway) return { ok: false, reason: 'not_for_you', message: `session ${id} waits for ${waiting.for.name}, not this laptop (${laptop.name}): take it anyway with --anyway` };

  const found = await findCheckout({ stateDir, claudeDir, remote: waiting.remote, repo: waiting.repo, into });
  if (!found.ok) return found;
  const checkout = found.dir;

  const parent = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cchand-take-'));
  try {
    const stage = path.join(parent, id);
    onStep('pack');
    // Packed from a commit this checkout has: the bundle holds only what it lacks.
    const have = await commitsHere({ dir: checkout, max: MAX_HAVE });
    const packed = await remote.run('cchand', ['bundle', id, '--have', ...have]);
    if (packed.code !== 0) return failed('did not pack it', packed, remote);
    onStep('download');
    await remote.download({ from: outgoingOf(id), to: stage });
    const read = await readTransfer({ dir: stage, id });
    if (!read.ok) return { ok: false, reason: 'bad_transfer', message: read.message };
    const { code } = read.manifest;
    onStep('code');
    const imported = await importCode({ dir: checkout, id, bundle: code.bundle ? path.join(stage, BUNDLE) : null, head: code.head });
    if (!imported.ok) return imported;

    const inRepo = path.join(checkout, ...code.subdir.split('/').filter((p) => p !== ''));
    // The folder may be gone from this checkout's own branch: the session then runs at its top.
    const cwd = await fs.promises.stat(inRepo).then(
      (st) => (st.isDirectory() ? inRepo : checkout),
      () => checkout,
    );
    onStep('transcript');
    const pulled = await pullTranscript({ claudeDir, stateDir, id, cwd, source: path.join(stage, TRANSCRIPT) });
    onStep('taken');
    const done = await remote.run('cchand', ['taken', id, '--by', laptop.id, '--name', laptop.name]);
    const result = { ok: true as const, id, outcome: pulled.outcome, checkout, cwd, branch: imported.branch };
    return done.code === 0 ? result : { ...result, serverNote: failed('still keeps it', done, remote).message };
  } finally {
    await fs.promises.rm(parent, { recursive: true, force: true });
  }
}
