// The servers the plugin on this laptop talks to: the ones added (`~/.cchand/servers.json`), and every server a
// session of this laptop is on, so that one away is never out of the list.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeAtomic } from './atomic.js';
import { allHandoffs, isHost } from './handoff.js';

export interface Server {
  /** What the page calls it; its ssh host by default. */
  name: string;
  /** The ssh host, as `ssh` takes it. */
  ssh: string;
  /** Whether this laptop opens its tunnel to it while the editor is open (`connect`). */
  reachableForPhone: boolean;
}

export const serversFile = (stateDir: string): string => path.join(stateDir, 'servers.json');

/** One entry as the file holds it; null for one out of form. */
function parseServer(value: unknown): Server | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const v: Record<string, unknown> = { ...value };
  const { name, ssh, reachableForPhone } = v;
  if (typeof name !== 'string' || !isHost(name) || typeof ssh !== 'string' || !isHost(ssh)) return null;
  return { name, ssh, reachableForPhone: reachableForPhone === true };
}

/** The servers added; a missing file, or one not in form, is none, and an entry out of form is left out. */
export async function readServers({ stateDir }: { stateDir: string }): Promise<Server[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.promises.readFile(serversFile(stateDir), 'utf8'));
  } catch {
    return [];
  }
  return Array.isArray(parsed) ? parsed.flatMap((v) => parseServer(v) ?? []) : [];
}

async function writeServers({ stateDir, servers }: { stateDir: string; servers: readonly Server[] }): Promise<void> {
  await fs.promises.mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeAtomic({ target: serversFile(stateDir), data: `${JSON.stringify(servers, null, 2)}\n`, mode: 0o600 });
}

/** Turns the phone's tunnel to a server on or off; a server only in the list for a session away is added. */
export async function setReachableForPhone({ stateDir, server, on }: { stateDir: string; server: Server; on: boolean }): Promise<void> {
  const added = await readServers({ stateDir });
  const found = added.some((s) => s.name === server.name);
  const servers = found ? added.map((s) => (s.name === server.name ? { ...s, reachableForPhone: on } : s)) : [...added, { ...server, reachableForPhone: on }];
  await writeServers({ stateDir, servers });
}

/** The servers added, then each host a session went to that is not one of them, by its ssh host. */
export async function knownServers({ stateDir }: { stateDir: string }): Promise<Server[]> {
  const added = await readServers({ stateDir });
  const names = new Set(added.map((s) => s.name));
  const hosts = new Set(added.map((s) => s.ssh));
  const away = [...new Set((await allHandoffs({ stateDir })).map((h) => h.host))].filter((h) => !hosts.has(h) && !names.has(h)).sort();
  return [...added, ...away.map((host) => ({ name: host, ssh: host, reachableForPhone: false }))];
}
