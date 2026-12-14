// The calls of the plugin's page on the laptop: what it asks of this laptop's cchand.
import type { EmbedRoutes } from './embed.js';
import type { Laptop } from './laptop-id.js';

export function embedRoutes({ laptop, version }: { laptop: Laptop; version: string }): EmbedRoutes {
  return {
    'GET /api/me': async () => ({ status: 200, body: { ok: true, laptop, version } }),
  };
}
