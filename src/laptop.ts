// The laptop's side of a handoff: `push` packs a session and has the server accept it, `pull` has the server release it
// and takes it back. The record of the handoff is written only once the server has the session, and cleared only once
// it is back, so there is never a moment without one machine owning it.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { checkCode, exportCode, importCode, suggestBase } from './code.js';
import type { ExecResult } from './exec.js';
import { Git } from './git.js';
import { remoteOf } from './git-remote.js';
import { markMoved, readHandoff, recordHandoff, type Handoff } from './handoff.js';
import { parseLaptopId, parseLaptopName, type Laptop } from './laptop-id.js';
import { sha256File } from './hash.js';
import { cchandCommand, cchandHooks, isCchandGroup } from './hook.js';
import { freshId, pullTranscript, writeFork, type PullOutcome } from './pull.js';
import { checkReadiness, type Readiness } from './readiness.js';
import type { Remote } from './remote.js';
import { CLAUDE, REPOS, incomingOf, outgoingOf } from './server-paths.js';
import type { SessionId } from './session-id.js';
import { findSession, isActive, listSessions, type Session } from './sessions.js';
import { addHooks, collectSettings } from './settings.js';
import type { SecretFinding } from './secrets.js';
import { BUNDLE, readTransfer, SETTINGS_DIR, TRANSCRIPT, writeManifest } from './transfer.js';

export type Failure = { ok: false; reason: string; message: string; findings?: SecretFinding[]; readiness?: Readiness };

export interface LaptopArgs {
  claudeDir: string;
  /** cchand's own folder here. */
  stateDir: string;
  home: string;
  remote: Remote;
  /** node and cchand's script, for the hook that warns when a handed-off session is opened here. */
  cli: { node: string; script: string };
  nowMs: number;
}

export type PushResult =
  | {
      ok: true;
      id: SessionId;
      /** Set for `--fork`: the session it is a copy of. */
      forkOf?: SessionId;
      /** What to run on the server to join the session; null when it waits there for another laptop. */
      attach: string[] | null;
      /** Hooks whose commands name a path of this machine: they will not find it on the server. */
      hooksWithLocalPaths: string[];
      /** What of the settings was left behind, and why. */
      settingsSkipped: string[];
      /** Whether the whole history went, the server having none of it. */
      wholeHistory: boolean;
    }
  | Failure;

/** The session to send: the one named, else the one written last in this working directory. */
async function pick({ claudeDir, id, cwd }: { claudeDir: string; id: SessionId | null; cwd: string }): Promise<Session | null> {
  if (id !== null) return findSession({ claudeDir, id });
  return (await listSessions({ claudeDir })).find((s) => s.cwd === cwd) ?? null;
}

export function remoteFailure(what: string, r: ExecResult): Failure {
  // cchand on the server prints its answer as one JSON line; anything else is the error of ssh or of the shell.
  try {
    const parsed: unknown = JSON.parse(r.stdout);
    if (typeof parsed === 'object' && parsed !== null && 'reason' in parsed && 'message' in parsed && typeof parsed.reason === 'string' && typeof parsed.message === 'string') {
      return { ok: false, reason: parsed.reason, message: `${what}: ${parsed.message}` };
    }
  } catch {
    // Not cchand's answer: the stderr below says what went wrong.
  }
  return { ok: false, reason: 'remote', message: `${what}: ${r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`}` };
}

/** Event names of hooks whose command holds this machine's home folder. */
function hooksWithPath({ hooks, home }: { hooks: Record<string, unknown[]> | null; home: string }): string[] {
  if (hooks === null) return [];
  return Object.entries(hooks)
    .filter(([, groups]) => JSON.stringify(groups).includes(home))
    .map(([event]) => event);
}

/** The laptops that connected to the server, as `cchand laptop list` there answers. */
export async function serverLaptops(remote: Remote): Promise<{ ok: true; laptops: Laptop[] } | Failure> {
  const r = await remote.run('cchand', ['laptop', 'list']);
  if (r.code !== 0) return remoteFailure(`${remote.host} did not list its laptops`, r);
  let parsed: unknown;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    return { ok: false, reason: 'bad_answer', message: `${remote.host} answered with something that is not JSON` };
  }
  const list = typeof parsed === 'object' && parsed !== null && 'laptops' in parsed && Array.isArray(parsed.laptops) ? (parsed.laptops as unknown[]) : [];
  const laptops = list.flatMap((v): Laptop[] => {
    if (typeof v !== 'object' || v === null) return [];
    const l: Record<string, unknown> = { ...v };
    const lid = parseLaptopId(l['id']);
    const name = parseLaptopName(l['name']);
    return lid === null || name === null ? [] : [{ id: lid, name }];
  });
  return { ok: true, laptops };
}

/** The laptop `--for` names, by its id or its name, among those that connected to the server. */
export function laptopNamed({ laptops, named }: { laptops: readonly Laptop[]; named: string }): { ok: true; laptop: Laptop } | Failure {
  const byId = laptops.find((l) => l.id === named);
  if (byId !== undefined) return { ok: true, laptop: byId };
  const byName = laptops.filter((l) => l.name === named);
  const listed = laptops.map((l) => `${l.name} (${l.id})`).join(', ') || 'none';
  if (byName.length === 1 && byName[0] !== undefined) return { ok: true, laptop: byName[0] };
  return byName.length === 0
    ? { ok: false, reason: 'unknown_laptop', message: `no laptop named ${named} has connected to the server; these have: ${listed}` }
    : { ok: false, reason: 'ambiguous_laptop', message: `${byName.length} laptops are named ${named}: name one by its id: ${byName.map((l) => l.id).join(', ')}` };
}

/** The steps of a push, as a page shows them; `onStep` is told each as it starts. */
export const PUSH_STEPS = [
  { key: 'check', label: 'Checking the session and the server' },
  { key: 'pack', label: 'Packing its code, transcript and settings' },
  { key: 'upload', label: 'Copying them to the server' },
  { key: 'accept', label: 'Handing it over on the server' },
] as const;

export const PULL_STEPS = [
  { key: 'release', label: 'Stopping Claude and packing the work on the server' },
  { key: 'download', label: 'Copying it here' },
  { key: 'code', label: 'Taking the work as the branch handoff/<id>' },
  { key: 'transcript', label: 'Putting the transcript in place' },
  { key: 'done', label: 'Letting the server drop its checkout' },
] as const;

export type Step = (key: string) => void;
const noStep: Step = () => undefined;

export interface PushArgs extends LaptopArgs {
  id: SessionId | null;
  cwd: string;
  laptop: Laptop;
  /** Send it to wait on the server for this laptop, which takes it; Claude does not start on the server. */
  forLaptop: Laptop | null;
  /** Send a copy under a new id, the session here staying as it is: for one that went on on another laptop. */
  fork: boolean;
  onStep?: Step;
}

/** Why a session sent from here before may not go now: it is away, or went on elsewhere and only a copy may go. */
function handoffBlock({ handoff, fork }: { handoff: Handoff | null; fork: boolean }): Failure | null {
  if (handoff === null || (handoff.moved !== undefined && fork)) return null;
  if (handoff.moved !== undefined) return { ok: false, reason: 'moved', message: `session ${handoff.id} went on on ${handoff.moved.to}: send a copy of this one under a new id with --fork` };
  return { ok: false, reason: 'handed_off', message: `session ${handoff.id} is already on ${handoff.host}: bring it back first` };
}

/** One check before a send, as a page lists them: passed, failed, or (null) only told. */
export interface SendCheckItem {
  key: string;
  ok: boolean | null;
  label: string;
  detail?: string;
  /** Credentials found: by file, line and kind; never the value. */
  findings?: { file: string; line?: number; what: string }[];
}

export type SendCheck = { ok: true; id: SessionId; cwd: string | null; checks: SendCheckItem[]; blocked: boolean } | Failure;

const shownFindings = (findings: readonly SecretFinding[]): NonNullable<SendCheckItem['findings']> => findings.map(({ file, line, what }) => (line === undefined ? { file, what } : { file, line, what }));

/**
 * What a push of this session would meet on this laptop, every check told and nothing sent or saved: whether Claude
 * writes it, whether it is here to send, its repository, unsaved work, and credentials in that work or the settings.
 */
export async function checkSend({ claudeDir, stateDir, home, id, nowMs, fork }: { claudeDir: string; stateDir: string; home: string; id: SessionId; nowMs: number; fork: boolean }): Promise<SendCheck> {
  const session = await findSession({ claudeDir, id });
  if (session === null) return { ok: false, reason: 'no_session', message: `no session ${id} on this machine` };
  const checks: SendCheckItem[] = [];
  const active = isActive({ session, nowMs });
  checks.push({ key: 'active', ok: !active, label: active ? 'Claude is writing it' : 'Claude is not writing it', ...(active && { detail: 'Wait until it stops, or close claude.' }) });
  const away = handoffBlock({ handoff: await readHandoff({ stateDir, id }), fork });
  checks.push({ key: 'here', ok: away === null, label: away === null ? (fork ? 'A copy goes, under a new id' : 'It is on this laptop') : away.message });
  const gone = session.cwd !== null && (await fs.promises.lstat(session.cwd).catch(() => null)) === null;
  const code = session.cwd === null || gone ? null : await checkCode({ cwd: session.cwd });
  if (gone) checks.push({ key: 'repo', ok: false, label: 'The folder it ran in is gone, so its code cannot go', detail: `${session.cwd ?? ''} was removed or moved (a worktree, say).` });
  else if (code === null) checks.push({ key: 'repo', ok: false, label: 'The transcript does not say where it ran' });
  else if (!code.ok) checks.push({ key: 'repo', ok: false, label: code.reason === 'not_repo' ? `${session.cwd ?? ''} is not in a git repository` : code.reason === 'no_commits' ? 'The repository has no commit yet' : 'The checkout is on no branch (detached HEAD)' });
  else {
    checks.push({ key: 'repo', ok: true, label: `In git, on ${code.branch}` });
    checks.push({ key: 'unsaved', ok: null, label: code.unsaved ? 'Unsaved work goes as a WIP commit' : 'Nothing unsaved', ...(code.unsaved && { detail: 'Your branch, index and files are not touched.' }) });
    checks.push({ key: 'code_secrets', ok: code.findings.length === 0, label: code.findings.length === 0 ? 'No credential in the unsaved work' : 'Credentials in the unsaved work', ...(code.findings.length > 0 && { findings: shownFindings(code.findings) }) });
  }
  const settings = await collectSettings({ claudeDir, home });
  if (settings.ok) checks.push({ key: 'settings', ok: true, label: 'Settings by the allowlist', ...(settings.skipped.length > 0 && { detail: `${settings.skipped.length} left behind` }) });
  else if (settings.reason === 'secrets') checks.push({ key: 'settings', ok: false, label: 'Credentials in the settings', findings: shownFindings(settings.findings) });
  else checks.push({ key: 'settings', ok: false, label: settings.message });
  return { ok: true, id, cwd: session.cwd, checks, blocked: checks.some((c) => c.ok === false) };
}

export async function pushSession({ claudeDir, stateDir, home, remote, cli, nowMs, id, cwd, laptop, forLaptop, fork, onStep = noStep }: PushArgs): Promise<PushResult> {
  onStep('check');
  const session = await pick({ claudeDir, id, cwd });
  if (session === null) return { ok: false, reason: 'no_session', message: id === null ? `no session of ${cwd}` : `no session ${id} on this machine` };
  if (isActive({ session, nowMs })) return { ok: false, reason: 'active', message: `session ${session.id} is being written: close claude first` };
  const away = handoffBlock({ handoff: await readHandoff({ stateDir, id: session.id }), fork });
  if (away !== null) return away;
  if (session.cwd === null) return { ok: false, reason: 'no_cwd', message: `the transcript of ${session.id} does not say where it ran` };
  if (forLaptop?.id === laptop.id) return { ok: false, reason: 'self', message: `${laptop.name} is this laptop` };
  const sent = fork ? freshId() : session.id;

  const serverHome = (await remote.run('printenv', ['HOME'])).stdout.trim();
  if (!path.posix.isAbsolute(serverHome)) return { ok: false, reason: 'remote', message: `cannot reach ${remote.host}` };
  if (forLaptop === null) {
    // A session that waits for a laptop does not run on the server: it needs no Claude there.
    const readiness = await checkReadiness({ runner: { run: (c, a) => remote.run(c, a, { env: { CLAUDE_CONFIG_DIR: `${serverHome}/${CLAUDE}` } }) }, nowMs });
    if (!readiness.ready) return { ok: false, reason: 'server_not_ready', message: `${remote.host} cannot take a session yet`, readiness };
  }

  const probe = new Git(session.cwd);
  const top = await probe.run(['rev-parse', '--show-toplevel']);
  if (top.code !== 0) return { ok: false, reason: 'not_repo', message: `${session.cwd} is not in a git repository` };
  const repo = path.basename(top.stdout.trim());
  const subdir = (await probe.out(['rev-parse', '--show-prefix'])).replace(/\/$/, '');
  const candidate = await suggestBase({ cwd: session.cwd });
  const has = candidate !== null && (await remote.run('git', ['-C', `${REPOS}/${repo}`, 'cat-file', '-e', `${candidate}^{commit}`])).code === 0;

  onStep('pack');
  const stage = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cchand-push-'));
  try {
    const code = await exportCode({ cwd: session.cwd, id: sent, out: path.join(stage, BUNDLE), base: has ? candidate : null });
    if (!code.ok) return { ok: false, reason: code.reason, message: `the code of ${session.id} cannot go: ${code.reason}`, ...(code.findings === undefined ? {} : { findings: code.findings }) };
    const settings = await collectSettings({ claudeDir, home });
    if (!settings.ok) {
      return settings.reason === 'secrets'
        ? { ok: false, reason: 'secrets', message: 'the settings hold credentials', findings: settings.findings }
        : { ok: false, reason: settings.reason, message: settings.message };
    }
    for (const f of settings.manifest.files) {
      const target = path.join(stage, SETTINGS_DIR, ...f.path.split('/'));
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await fs.promises.copyFile(path.join(claudeDir, ...f.path.split('/')), target);
    }
    const transcript = path.join(stage, TRANSCRIPT);
    if (fork) await writeFork({ source: session.file, target: transcript, from: session.id, to: sent });
    else await fs.promises.copyFile(session.file, transcript);
    const sha256 = await sha256File(transcript);
    await writeManifest({
      dir: stage,
      manifest: {
        id: sent,
        transcriptSha256: sha256,
        code: { repo, subdir, branch: code.branch, head: code.head, base: code.base, bundle: code.bundle !== null, remote: await remoteOf(top.stdout.trim()) },
        settings: settings.manifest,
      },
    });

    onStep('upload');
    const incoming = incomingOf(sent);
    await remote.run('rm', ['-rf', '--', incoming]);
    await remote.run('mkdir', ['-p', '--', path.posix.dirname(incoming)]);
    await remote.upload({ from: stage, to: incoming });
    onStep('accept');
    const from = ['--from', laptop.id, '--name', laptop.name];
    const accepted = await remote.run('cchand', forLaptop === null ? ['accept', sent, ...from] : ['park', sent, '--for', forLaptop.id, ...from]);
    if (accepted.code !== 0) return remoteFailure(`${remote.host} did not take it`, accepted);

    const at = new Date(nowMs).toISOString();
    await recordHandoff({ stateDir, handoff: { id: sent, host: remote.host, sha256, at, cwd: session.cwd, ...(forLaptop !== null && { for: forLaptop.name }) } });
    await addHooks({ claudeDir, hooks: cchandHooks({ command: cchandCommand(cli), role: 'laptop' }), stale: isCchandGroup });
    const attach = forLaptop === null ? ['ssh', remote.host, '-t', ...parseAttach(accepted.stdout)] : null;
    const result = { ok: true as const, id: sent, attach, hooksWithLocalPaths: hooksWithPath({ hooks: settings.manifest.hooks, home }), settingsSkipped: settings.skipped, wholeHistory: code.base === null };
    return fork ? { ...result, forkOf: session.id } : result;
  } finally {
    await fs.promises.rm(stage, { recursive: true, force: true });
  }
}

/** The server's answer that the session went to another laptop: that laptop's name and when. */
function movedAnswer(stdout: string): { to: string; at: string } | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const p: Record<string, unknown> = { ...parsed };
    const to: unknown = typeof p['to'] === 'object' && p['to'] !== null ? (p['to'] as Record<string, unknown>)['name'] : undefined;
    const name = parseLaptopName(to);
    if (p['reason'] !== 'moved' || name === null || typeof p['at'] !== 'string' || !Number.isFinite(Date.parse(p['at']))) return null;
    return { to: name, at: p['at'] };
  } catch {
    return null;
  }
}

function parseAttach(stdout: string): string[] {
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (typeof parsed === 'object' && parsed !== null && 'attach' in parsed && Array.isArray(parsed.attach) && parsed.attach.every((w: unknown) => typeof w === 'string')) return parsed.attach;
  } catch {
    // An answer without the command: the generic one below still joins tmux.
  }
  return ['tmux', 'attach-session'];
}

export type PullSessionResult =
  | {
      ok: true;
      id: SessionId;
      outcome: PullOutcome;
      writtenHereAfterHandoff: boolean;
      /** The branch the server's work is on here, and the branch the session left from. */
      branch: string | null;
      from: string;
      /** Set when the server could not drop its checkout of the session; the session is back all the same. */
      serverNote?: string;
    }
  | Failure;

export async function pullSession({ claudeDir, stateDir, remote, id, onStep = noStep }: Pick<LaptopArgs, 'claudeDir' | 'stateDir' | 'remote'> & { id: SessionId; onStep?: Step }): Promise<PullSessionResult> {
  onStep('release');
  const handoff = await readHandoff({ stateDir, id });
  if (handoff === null) return { ok: false, reason: 'not_handed_off', message: `session ${id} was not sent from here` };
  const released = await remote.run('cchand', ['release', id]);
  if (released.code !== 0) {
    const moved = movedAnswer(released.stdout);
    if (moved === null) return remoteFailure(`${remote.host} did not give it back`, released);
    // Kept here, so that opening the session, or sending it again, says where it went on.
    await markMoved({ stateDir, id, to: moved.to, at: moved.at });
    return { ok: false, reason: 'moved', message: `session ${id} went on on ${moved.to} at ${moved.at}: bring it from there, or send a copy of this one with push --fork` };
  }

  const parent = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cchand-pull-'));
  try {
    const stage = path.join(parent, id);
    onStep('download');
    await remote.download({ from: outgoingOf(id), to: stage });
    const read = await readTransfer({ dir: stage, id });
    if (!read.ok) return { ok: false, reason: 'bad_transfer', message: read.message };
    const { code } = read.manifest;

    onStep('code');
    const top = await new Git(handoff.cwd).run(['rev-parse', '--show-toplevel']);
    if (top.code !== 0) return { ok: false, reason: 'not_repo', message: `${handoff.cwd} is not in a git repository any more` };
    const imported = await importCode({ dir: top.stdout.trim(), id, bundle: code.bundle ? path.join(stage, BUNDLE) : null, head: code.head });
    if (!imported.ok) return imported;
    const from = (await new Git(handoff.cwd).run(['symbolic-ref', '--short', '-q', 'HEAD'])).stdout.trim();

    onStep('transcript');
    const pulled = await pullTranscript({ claudeDir, stateDir, id, cwd: handoff.cwd, source: path.join(stage, TRANSCRIPT) });
    onStep('done');
    const done = await remote.run('cchand', ['release', id, '--done']);
    const result = { ok: true as const, id, outcome: pulled.outcome, writtenHereAfterHandoff: pulled.writtenHereAfterHandoff, branch: imported.branch, from };
    return done.code === 0 ? result : { ...result, serverNote: remoteFailure(`${remote.host} kept its checkout of the session`, done).message };
  } finally {
    await fs.promises.rm(parent, { recursive: true, force: true });
  }
}
