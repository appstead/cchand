// A repository's `origin` as a name another machine can match its own checkouts by: host and path, nothing else. A
// user, a token or a port in the address never leaves the machine, not even inside a manifest.
import { Git } from './git.js';

/** `host/org/repo`: lower-case host, then path segments of safe characters; never `..`, `@`, `:` or a scheme. */
const REMOTE = /^[a-z0-9.-]{1,253}(?:\/[A-Za-z0-9._~-]{1,100}){1,10}$/;

export const isRemote = (value: string): boolean => REMOTE.test(value) && !value.split('/').some((s) => s === '.' || s === '..');

const shape = ({ host, path }: { host: string; path: string }): string | null => {
  const name = `${host.toLowerCase()}/${path.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '')}`;
  return isRemote(name) ? name : null;
};

/**
 * The address as `host/org/repo`, or null for one this cannot read. https, ssh and scp-like addresses are read; a local
 * path names no host, so it is `local/<its path>`, which matches only the same path on another machine.
 */
export function normalizeRemote(url: string): string | null {
  const text = url.trim();
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(text);
  if (scp !== null && !/^[A-Za-z]:\\/.test(text)) return shape({ host: scp[1] ?? '', path: scp[2] ?? '' });
  if (text.startsWith('/')) return shape({ host: 'local', path: text });
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return null;
  }
  if (parsed.protocol === 'file:') return shape({ host: 'local', path: decodeURIComponent(parsed.pathname) });
  if (!['https:', 'http:', 'ssh:', 'git:'].includes(parsed.protocol) || parsed.hostname === '') return null;
  return shape({ host: parsed.hostname, path: decodeURIComponent(parsed.pathname) });
}

/** The normalized `origin` of the repository at `dir`; null without one. */
export async function remoteOf(dir: string): Promise<string | null> {
  const r = await new Git(dir).run(['config', '--get', 'remote.origin.url']);
  return r.code === 0 ? normalizeRemote(r.stdout) : null;
}
