// What `cchand serve` is set to do beyond the page, chosen in Settings: the tunnel for the Mini App. Kept in
// `~/.cchand/settings.json` (0600); a file that does not read as one means nothing is on.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeAtomic } from './atomic.js';
import { isTunnelChoice, type ServerTunnel, type TunnelChoice } from './tunnel.js';

export const SETTINGS_FILE = 'settings.json';

export interface ServeSettings {
  /** null: no tunnel, the page is reached only on loopback or Tailscale. */
  tunnel: TunnelChoice | null;
  server: ServerTunnel;
}

export const DEFAULT_SETTINGS: ServeSettings = { tunnel: null, server: { host: '', url: '', port: 8433 } };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Settings narrowed from what came in: a field not in its form keeps the default. */
export function parseServeSettings(v: unknown): ServeSettings {
  if (!isRecord(v)) return DEFAULT_SETTINGS;
  const t = v['tunnel'];
  const s = isRecord(v['server']) ? v['server'] : {};
  const port = s['port'];
  return {
    tunnel: isTunnelChoice(t) ? t : null,
    server: {
      host: typeof s['host'] === 'string' ? s['host'].slice(0, 255) : '',
      url: typeof s['url'] === 'string' ? s['url'].slice(0, 255) : '',
      port: typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535 ? port : DEFAULT_SETTINGS.server.port,
    },
  };
}

export async function readServeSettings(stateDir: string): Promise<ServeSettings> {
  try {
    return parseServeSettings(JSON.parse(await fs.promises.readFile(path.join(stateDir, SETTINGS_FILE), 'utf8')));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT' || e instanceof SyntaxError) return DEFAULT_SETTINGS;
    throw new Error(`reading ${SETTINGS_FILE}`, { cause: e });
  }
}

export async function writeServeSettings({ stateDir, settings }: { stateDir: string; settings: ServeSettings }): Promise<void> {
  await writeAtomic({ target: path.join(stateDir, SETTINGS_FILE), data: `${JSON.stringify(settings, null, 2)}\n`, mode: 0o600 });
}
