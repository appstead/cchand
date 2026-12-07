// A session coming back: the copy from the server is put here without losing either version. When the two have split,
// the server's copy becomes a session of its own beside this one, under a new id, the way `claude --fork-session`
// makes one: every line's `sessionId` is the new id.
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { clearHandoff, readHandoff, type Handoff } from './handoff.js';
import { parseSessionId, type SessionId } from './session-id.js';
import { findSession } from './sessions.js';
import { folderOf, installTranscript } from './transcript.js';

export type PullOutcome =
  | { kind: 'created' | 'updated' | 'unchanged'; file: string; /** The copy that was replaced, kept beside it. */ kept?: string }
  /** The copy here holds all the server's and more: nothing is written. */
  | { kind: 'here-ahead'; file: string }
  /** The two have split: the copy here is as it was, the server's is the session `fork`. */
  | { kind: 'forked'; file: string; fork: { id: SessionId; file: string } };

export interface PullResult {
  outcome: PullOutcome;
  /** The record of the handoff, now cleared; null when the session was not handed from here. */
  handoff: Handoff | null;
  /** The copy here was written after it was handed off: two machines wrote one session. */
  writtenHereAfterHandoff: boolean;
}

export interface PullArgs {
  claudeDir: string;
  /** cchand's own folder, where the record of the handoff is. */
  stateDir: string;
  id: SessionId;
  /** The session's working directory: where a copy new to this machine goes. */
  cwd: string;
  /** The server's copy of the transcript, already here. */
  source: string;
  newId?: () => SessionId;
  now?: () => number;
}

function freshId(): SessionId {
  const id = parseSessionId(randomUUID());
  if (id === null) throw new Error('freshId: randomUUID gave something that is not a session id');
  return id;
}

async function sha256Of(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** Each line of `source` with `sessionId` set to `to` where it was `from`; a line that is not JSON goes as it is. */
async function writeFork({ source, target, from, to }: { source: string; target: string; from: SessionId; to: SessionId }): Promise<void> {
  const tmp = `${target}.tmp-${process.pid}`;
  const out = await fs.promises.open(tmp, 'wx', 0o600);
  try {
    const lines = readline.createInterface({ input: fs.createReadStream(source), crlfDelay: Infinity });
    for await (const line of lines) {
      let text = line;
      try {
        const parsed: unknown = JSON.parse(line);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) && 'sessionId' in parsed && parsed.sessionId === from) {
          text = JSON.stringify({ ...parsed, sessionId: to });
        }
      } catch {
        // Not JSON: kept byte for byte, it is still part of the history.
      }
      await out.write(`${text}\n`);
    }
    await out.close();
    await fs.promises.rename(tmp, target);
  } catch (e) {
    await out.close().catch(() => undefined);
    await fs.promises.rm(tmp, { force: true });
    throw new Error(`writeFork: forking ${from} into ${to}`, { cause: e });
  }
}

/** Puts the server's copy of a session here, and forgets the handoff. No version of the session is lost on any path. */
export async function pullTranscript({ claudeDir, stateDir, id, cwd, source, newId = freshId, now = Date.now }: PullArgs): Promise<PullResult> {
  const handoff = await readHandoff({ stateDir, id });
  const here = await findSession({ claudeDir, id });
  const writtenHereAfterHandoff = handoff !== null && here !== null && (await sha256Of(here.file)) !== handoff.sha256;

  const installed = await installTranscript({ claudeDir, id, cwd, source, now });
  let outcome: PullOutcome;
  if (installed.ok) {
    outcome = installed.kept === undefined ? { kind: installed.outcome, file: installed.file } : { kind: installed.outcome, file: installed.file, kept: installed.kept };
  } else if (installed.relation === 'here-ahead') {
    outcome = { kind: 'here-ahead', file: installed.file };
  } else {
    const fork = newId();
    const target = path.join(here === null ? path.join(claudeDir, 'projects', folderOf(cwd)) : path.dirname(here.file), `${fork}.jsonl`);
    await writeFork({ source, target, from: id, to: fork });
    outcome = { kind: 'forked', file: installed.file, fork: { id: fork, file: target } };
  }
  await clearHandoff({ stateDir, id });
  return { outcome, handoff, writtenHereAfterHandoff };
}
