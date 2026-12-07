// The web UI's API calls, each a thin step over what the CLI already does.
import type { Routes } from './web.js';

export function webRoutes(): Routes {
  return {
    'GET /api/me': async ({ device }) => ({ status: 200, body: { ok: true, device: { id: device.id, name: device.name, pairedAt: device.pairedAt } } }),
  };
}
