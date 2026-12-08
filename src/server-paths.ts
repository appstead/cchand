// Where cchand keeps things on the server, relative to the user's home: the laptop names them over ssh and scp, the
// server under its own home. Claude there uses a folder of its own, so a shared machine's `~/.claude` is not touched.
import * as path from 'node:path';
import type { SessionId } from './session-id.js';

export const STATE = '.cchand';
export const CLAUDE = `${STATE}/claude`;
export const REPOS = `${STATE}/repos`;
export const WORK = `${STATE}/work`;
export const incomingOf = (id: SessionId): string => `${STATE}/incoming/${id}`;
export const outgoingOf = (id: SessionId): string => `${STATE}/outgoing/${id}`;

/** The same places as absolute paths under `home`. */
export function serverPaths(home: string) {
  const at = (rel: string): string => path.join(home, ...rel.split('/'));
  return {
    state: at(STATE),
    claude: at(CLAUDE),
    repoOf: (name: string): string => path.join(at(REPOS), name),
    workOf: (id: SessionId): string => path.join(at(WORK), id),
    incoming: (id: SessionId): string => at(incomingOf(id)),
    outgoing: (id: SessionId): string => at(outgoingOf(id)),
  };
}
