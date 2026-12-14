// The calls of the plugin's page on the laptop: what it asks of this laptop's cchand, and of each server through its
// link (`/api/servers/<name>/<call>`).
import type { EmbedFallback, EmbedRoutes } from './embed.js';
import type { Links } from './host-link.js';
import type { Laptop } from './laptop-id.js';
import { knownServers } from './servers.js';

export interface EmbedContext {
  stateDir: string;
  laptop: Laptop;
  version: string;
  links: Links;
}

export function embedRoutes({ stateDir, laptop, version, links }: EmbedContext): EmbedRoutes {
  return {
    'GET /api/me': async () => ({ status: 200, body: { ok: true, laptop, version } }),
    // The list is read again on each call: a server added in another window, or a session sent from a terminal, shows.
    'GET /api/servers': async () => {
      const servers = await knownServers({ stateDir });
      links.sync(servers);
      return { status: 200, body: { ok: true, servers: servers.map((s) => ({ ...s, ...(links.get(s.name)?.state() ?? { state: 'connecting' }) })) } };
    },
  };
}

const PROXIED = /^\/api\/servers\/([^/]{1,300})\/([a-z][a-z/-]{0,40})$/;

/** `/api/servers/<name>/<call>`: the call, through the link to that server. */
export function proxyToServers({ links }: { links: Links }): EmbedFallback {
  return async ({ method, path, query, body }) => {
    const m = PROXIED.exec(path);
    if (m === null || m[1] === undefined || m[2] === undefined) return null;
    let name: string;
    try {
      name = decodeURIComponent(m[1]);
    } catch {
      return null;
    }
    const link = links.get(name);
    if (link === undefined) return { status: 404, body: { ok: false, reason: 'unknown_server', message: `no server ${name} in the list` } };
    return link.call({ method, route: m[2], query, body });
  };
}
