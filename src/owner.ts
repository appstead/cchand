// The owner's way into `cchand serve`: a Unix socket in cchand's own folder and a token made new on each start. Only the
// server user can reach either, and a laptop gets the token over ssh, with the key it already signs in with. A browser
// cannot open a Unix socket, so no cookie, Origin or Host is asked there: the token alone says who it is.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeAtomic } from './atomic.js';
import { listening } from './watch.js';

/** The form of `owner.json`, for a client to know it can talk to this server. */
export const OWNER_API = 1;

export interface Owner {
  socket: string;
  token: string;
  api: number;
  version: string;
  pid: number;
}

export const ownerFiles = (stateDir: string): { socket: string; file: string } => ({ socket: path.join(stateDir, 'owner.sock'), file: path.join(stateDir, 'owner.json') });

/**
 * A new token, and the socket made free to listen on: a socket left by a serve that died is removed; one that answers
 * belongs to a serve that runs, and this one does not start.
 */
export async function prepareOwner({ stateDir }: { stateDir: string }): Promise<{ ok: true; socket: string; token: string } | { ok: false; message: string }> {
  await fs.promises.mkdir(stateDir, { recursive: true, mode: 0o700 });
  await fs.promises.chmod(stateDir, 0o700);
  const { socket } = ownerFiles(stateDir);
  if (await listening(socket)) return { ok: false, message: `another cchand serve answers on ${socket}` };
  await fs.promises.rm(socket, { force: true });
  return { ok: true, socket, token: randomBytes(32).toString('base64url') };
}

/** Written once the socket listens, so that what it names can be reached. */
export async function publishOwner({ stateDir, owner }: { stateDir: string; owner: Owner }): Promise<void> {
  await fs.promises.chmod(owner.socket, 0o600);
  await writeAtomic({ target: ownerFiles(stateDir).file, data: `${JSON.stringify(owner)}\n`, mode: 0o600 });
}

/** The file and the socket go when serve stops: a token in a file must not outlive the server it opens. */
export async function withdrawOwner({ stateDir }: { stateDir: string }): Promise<void> {
  const { socket, file } = ownerFiles(stateDir);
  await fs.promises.rm(file, { force: true });
  await fs.promises.rm(socket, { force: true });
}

/** Whether an `authorization` header carries `token`, compared in constant time. */
export function bearerMatches({ header, token }: { header: string | undefined; token: string }): boolean {
  const m = /^Bearer ([A-Za-z0-9_-]{1,128})$/.exec(header ?? '');
  if (m === null || m[1] === undefined) return false;
  const given = Buffer.from(m[1]);
  const wanted = Buffer.from(token);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}
