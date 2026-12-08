// The tunnel as `cchand serve` runs it: started, stopped or swapped when Settings change, and the host it gives, which
// the page server treats as the public way in.
import { isTunnelChoice, Tunnel, tunnelKind, type Spawn } from './tunnel.js';
import { parseServeSettings, readServeSettings, writeServeSettings, type ServeSettings } from './serve-settings.js';
import type { Routes } from './web.js';

export interface TunnelState {
  choice: ServeSettings['tunnel'];
  url: string | null;
  /** Why there is no address: a setting not filled in, a program missing, its last error. */
  problem: string | null;
}

export class TunnelControl {
  /** Where the tunnel sends what it carries: known once the page server listens, which is before any tunnel runs. */
  readonly #target: () => string;
  readonly #find: (command: string) => Promise<string | null>;
  readonly #spawn: Spawn | undefined;
  readonly #log: (line: string) => void;
  readonly #onUrl: (url: string | null) => void;
  #tunnel: Tunnel | null = null;
  #choice: ServeSettings['tunnel'] = null;
  #problem: string | null = null;

  constructor({ target, find, spawn, log, onUrl = () => undefined }: { target: () => string; find: (command: string) => Promise<string | null>; spawn?: Spawn; log: (line: string) => void; onUrl?: (url: string | null) => void }) {
    this.#target = target;
    this.#find = find;
    this.#spawn = spawn;
    this.#log = log;
    this.#onUrl = onUrl;
  }

  /** Runs the tunnel the settings choose, in place of the one before; none when they choose none. */
  apply(settings: ServeSettings): void {
    this.#tunnel?.dispose();
    this.#tunnel = null;
    this.#problem = null;
    this.#choice = settings.tunnel;
    if (settings.tunnel === null) return;
    const kind = tunnelKind({ choice: settings.tunnel, server: settings.server });
    if (typeof kind === 'string') {
      this.#problem = kind;
      return;
    }
    this.#tunnel = new Tunnel({ kind, target: this.#target(), find: this.#find, log: this.#log, onUrl: this.#onUrl, ...(this.#spawn === undefined ? {} : { spawn: this.#spawn }) });
  }

  state(): TunnelState {
    return { choice: this.#choice, url: this.#tunnel?.url ?? null, problem: this.#problem ?? this.#tunnel?.problem ?? null };
  }

  /** The host of the tunnel's address (`x.trycloudflare.com`), lower case; null while there is none. */
  publicHost(): string | null {
    const url = this.#tunnel?.url;
    return url === null || url === undefined ? null : new URL(url).host.toLowerCase();
  }

  dispose(): void {
    this.#tunnel?.dispose();
    this.#tunnel = null;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Settings' tunnel calls: what runs and its address; a choice saved only when it can run as filled in. */
export function tunnelRoutes({ stateDir, control }: { stateDir: string; control: Pick<TunnelControl, 'apply' | 'state'> }): Routes {
  return {
    'GET /api/tunnel': async () => ({ status: 200, body: { ok: true, settings: await readServeSettings(stateDir), state: control.state() } }),

    'POST /api/tunnel': async ({ body }) => {
      if (!isRecord(body) || !(body['tunnel'] === null || isTunnelChoice(body['tunnel']))) return { status: 400, body: { ok: false, reason: 'bad_request', message: 'choose cloudflared, ngrok, ssh or none' } };
      const before = await readServeSettings(stateDir);
      const settings = parseServeSettings({ ...before, ...body, server: isRecord(body['server']) ? body['server'] : before.server });
      if (settings.tunnel !== null) {
        const kind = tunnelKind({ choice: settings.tunnel, server: settings.server });
        if (typeof kind === 'string') return { status: 400, body: { ok: false, reason: 'bad_settings', message: kind } };
      }
      await writeServeSettings({ stateDir, settings });
      control.apply(settings);
      return { status: 200, body: { ok: true, settings, state: control.state() } };
    },
  };
}
