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

/** Adds a server by its ssh host, under a name of its own; a name or host already there is refused. */
export async function addServer({ stateDir, name, ssh }: { stateDir: string; name: string; ssh: string }): Promise<{ ok: true } | { ok: false; reason: 'bad_host' | 'exists'; message: string }> {
  if (!isHost(name) || !isHost(ssh)) return { ok: false, reason: 'bad_host', message: 'a server is an ssh host as ssh takes it: a name from ~/.ssh/config, user@host or an address' };
  const added = await readServers({ stateDir });
  if (added.some((s) => s.name === name || s.ssh === ssh)) return { ok: false, reason: 'exists', message: `${name} is in the list already` };
  await writeServers({ stateDir, servers: [...added, { name, ssh, reachableForPhone: false }] });
  return { ok: true };
}

/** Takes a server out of the list; one a session of this laptop is on stays listed for it. */
export async function removeServer({ stateDir, name }: { stateDir: string; name: string }): Promise<void> {
  await writeServers({ stateDir, servers: (await readServers({ stateDir })).filter((s) => s.name !== name) });
}

/** Turns the phone's tunnel to a server on or off; a server only in the list for a session away is added. */
export async function setReachableForPhone({ stateDir, server, on }: { stateDir: string; server: Server; on: boolean }): Promise<void> {
  const added = await readServers({ stateDir });
  const found = added.some((s) => s.name === server.name);
  const servers = found ? added.map((s) => (s.name === server.name ? { ...s, reachableForPhone: on } : s)) : [...added, { ...server, reachableForPhone: on }];
  await writeServers({ stateDir, servers });
}

/**
 * The entries of Claudestrator's `~/.claudestrator/machines.yaml`, each by the keys asked for. Only its simple form is
 * read, an entry a line (`- { name: a, ssh: b }`) or a key a line; anything else is no hint.
 */
async function machineEntries({ home, keys }: { home: string; keys: readonly string[] }): Promise<Record<string, string>[]> {
  let text: string;
  try {
    text = await fs.promises.readFile(path.join(home, '.claudestrator', 'machines.yaml'), 'utf8');
  } catch {
    return [];
  }
  const entries: Record<string, string>[] = [];
  for (const line of text.split('\n').slice(0, 1000)) {
    const item = /^\s*-\s*(.*)$/.exec(line);
    const body = item === null ? line : (item[1] ?? '');
    if (item !== null) entries.push({});
    const current = entries.at(-1);
    if (current === undefined) continue;
    const pairs = body.trim().replace(/^\{|\}$/g, '').split(',');
    for (const pair of pairs) {
      const kv = /^\s*([a-z]+)\s*:\s*["']?([^"'#]*?)["']?\s*$/.exec(pair);
      if (kv?.[1] !== undefined && kv[2] !== undefined && keys.includes(kv[1])) current[kv[1]] = kv[2];
    }
  }
  return entries;
}

/** The machines Claudestrator knows, by `name` and `ssh`, offered to be added. */
export async function claudestratorMachines({ home }: { home: string }): Promise<{ name: string; ssh: string }[]> {
  const entries = await machineEntries({ home, keys: ['name', 'ssh'] });
  return entries.flatMap(({ name, ssh }) => (name !== undefined && ssh !== undefined && isHost(name) && isHost(ssh) ? [{ name, ssh }] : []));
}

/** A Claudestrator machine as its tasks are read there: its workspace and command line, paths in its home. */
export interface TaskMachine {
  name: string;
  ssh: string;
  workspace: string;
  cli: string;
}

/** A path on the machine as `machines.yaml` writes it, absolute or under `~`; null for anything else. */
const HOME_PATH = /^(?:~|~\/[^\0\n]{1,500}|\/[^\0\n]{1,500})$/;

/** The machines Claudestrator knows whose tasks can be read: with a workspace and a command line. */
export async function claudestratorTaskMachines({ home }: { home: string }): Promise<TaskMachine[]> {
  const entries = await machineEntries({ home, keys: ['name', 'ssh', 'workspace', 'cli'] });
  return entries.flatMap(({ name, ssh, workspace, cli }) =>
    name !== undefined && ssh !== undefined && workspace !== undefined && cli !== undefined && isHost(name) && isHost(ssh) && HOME_PATH.test(workspace) && HOME_PATH.test(cli) ? [{ name, ssh, workspace, cli }] : [],
  );
}

/** The servers added, then each host a session went to that is not one of them, by its ssh host. */
export async function knownServers({ stateDir }: { stateDir: string }): Promise<Server[]> {
  const added = await readServers({ stateDir });
  const names = new Set(added.map((s) => s.name));
  const hosts = new Set(added.map((s) => s.ssh));
  const away = [...new Set((await allHandoffs({ stateDir })).map((h) => h.host))].filter((h) => !hosts.has(h) && !names.has(h)).sort();
  return [...added, ...away.map((host) => ({ name: host, ssh: host, reachableForPhone: false }))];
}
