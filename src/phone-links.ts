// "Reachable from the phone": while the plugin is open, the laptop's tunnel to each server it is turned on for, as
// `cchand connect --to <server>` keeps it. The same lock: one tunnel to a server at a time, whoever opened it.
import type * as http from 'node:http';
import type { ClientContext } from './client-api.js';
import { connectFiles, runTunnel, serveClient, type TunnelArgs } from './connect.js';
import type { Laptop } from './laptop-id.js';
import { takeLock } from './lock.js';
import type { Remote } from './remote.js';

export const PLUGIN_HOLDER = 'plugin';

/** `held`: another process has the tunnel: `connect` in a terminal, or the plugin in another window. */
export type PhoneState = { state: 'off' } | { state: 'on'; line: string } | { state: 'held'; by: 'terminal' | 'window' | 'other'; pid: number };

export interface PhoneLinksArgs {
  ctx: Omit<ClientContext, 'host'>;
  laptop: () => Laptop;
  remoteOf: (ssh: string) => Remote;
  log: (line: string) => void;
  /** The tunnel; `runTunnel` but in tests. */
  tunnel?: (args: TunnelArgs) => Promise<void>;
  serve?: typeof serveClient;
}

interface Open {
  ssh: string;
  state: PhoneState;
  /** Ends the tunnel, closes the client and lets the lock go. */
  close: () => Promise<void>;
}

/** What the page's calls need of the phone's tunnels. */
export interface PhoneTunnels {
  state(name: string): PhoneState;
  sync(wanted: readonly { name: string; ssh: string }[]): Promise<void>;
  reconnect(): Promise<void>;
}

export class PhoneLinks implements PhoneTunnels {
  readonly #open = new Map<string, Open>();
  readonly #args: PhoneLinksArgs;

  constructor(args: PhoneLinksArgs) {
    this.#args = args;
  }

  state(name: string): PhoneState {
    return this.#open.get(name)?.state ?? { state: 'off' };
  }

  /** Opens the tunnel to each server wanted, by its name, and closes the others. */
  async sync(wanted: readonly { name: string; ssh: string }[]): Promise<void> {
    const want = new Map(wanted.map((s) => [s.name, s.ssh]));
    const closing = [...this.#open].filter(([name, o]) => want.get(name) !== o.ssh).map(([name, o]) => (this.#open.delete(name), o.close()));
    await Promise.all(closing);
    for (const [name, ssh] of want) {
      const held = this.#open.get(name);
      // One another process held is tried again: it may have let go.
      if (held === undefined || held.state.state === 'held') await this.#start({ name, ssh });
    }
  }

  /** After a rename: the server learns the new name when the tunnel says hello again. */
  async reconnect(): Promise<void> {
    for (const [name, open] of [...this.#open].filter(([, o]) => o.state.state === 'on')) {
      this.#open.delete(name);
      await open.close();
      await this.#start({ name, ssh: open.ssh });
    }
  }

  async stopAll(): Promise<void> {
    const all = [...this.#open.values()];
    this.#open.clear();
    await Promise.all(all.map((o) => o.close()));
  }

  async #start({ name, ssh }: { name: string; ssh: string }): Promise<void> {
    const files = connectFiles({ stateDir: this.#args.ctx.stateDir, host: ssh });
    const lock = await takeLock({ file: files.lock, holder: PLUGIN_HOLDER });
    if (!lock.ok) {
      const by = lock.holder === PLUGIN_HOLDER ? 'window' : lock.holder === 'connect' ? 'terminal' : 'other';
      this.#open.set(name, { ssh, state: { state: 'held', by, pid: lock.pid }, close: async () => undefined });
      return;
    }
    let server: http.Server;
    try {
      server = await (this.#args.serve ?? serveClient)({ socket: files.socket, ctx: { ...this.#args.ctx, host: ssh } });
    } catch (e) {
      await lock.release();
      throw e;
    }
    let stop: () => void = () => undefined;
    const stopped = new Promise<void>((resolve) => (stop = resolve));
    const open: Open = {
      ssh,
      state: { state: 'on', line: `connecting to ${ssh}` },
      close: async () => {
        stop();
        await running;
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await lock.release();
      },
    };
    const say = (line: string): void => {
      open.state = { state: 'on', line };
      this.#args.log(`cchand: ${ssh}: ${line}`);
    };
    const running = (this.#args.tunnel ?? runTunnel)({ remote: this.#args.remoteOf(ssh), laptop: this.#args.laptop(), localSocket: files.socket, say, stopped }).catch((e: unknown) => {
      say(`the tunnel failed: ${e instanceof Error ? e.message : String(e)}`);
    });
    this.#open.set(name, open);
  }
}
