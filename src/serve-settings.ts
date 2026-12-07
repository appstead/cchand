// What `cchand serve` is set to do beyond the page, chosen in Settings: the tunnel for the Mini App and what the bot
// tells. Kept in
// `~/.cchand/settings.json` (0600); a file that does not read as one means nothing is on.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeAtomic } from './atomic.js';
import { isTunnelChoice, type ServerTunnel, type TunnelChoice } from './tunnel.js';

export const SETTINGS_FILE = 'settings.json';

/** What the bot may tell, each turned on or off in Settings. */
export type NoticeKind = 'needs-answer' | 'finished' | 'moved' | 'login' | 'laptop';
export const NOTICE_KINDS: readonly NoticeKind[] = ['needs-answer', 'finished', 'moved', 'login', 'laptop'];

export interface ServeSettings {
  /** null: no tunnel, the page is reached only on loopback or Tailscale. */
  tunnel: TunnelChoice | null;
  server: ServerTunnel;
  notify: Record<NoticeKind, boolean>;
}

/** The laptop's comings and goings are off: every lid closed would be a message. */
export const DEFAULT_NOTIFY: Readonly<Record<NoticeKind, boolean>> = { 'needs-answer': true, finished: true, moved: true, login: true, laptop: false };

export const DEFAULT_SETTINGS: ServeSettings = { tunnel: null, server: { host: '', url: '', port: 8433 }, notify: { ...DEFAULT_NOTIFY } };

/** The toggles narrowed: one not a boolean keeps its default. */
export function parseNotify(v: unknown): Record<NoticeKind, boolean> {
  const r = isRecord(v) ? v : {};
  return Object.fromEntries(NOTICE_KINDS.map((k) => [k, typeof r[k] === 'boolean' ? r[k] : DEFAULT_NOTIFY[k]])) as Record<NoticeKind, boolean>;
}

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
    notify: parseNotify(v['notify']),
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
