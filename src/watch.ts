// What `cchand serve` looks at by itself, for the bot to tell: whether Claude here is still signed in, and whether the
// laptop's tunnel is up. Only a change is told, never the first look.
import * as net from 'node:net';

export interface WatchArgs<T> {
  probe: () => Promise<T>;
  everyMs: number;
  /** How many looks in a row a new state must hold to count: more than one keeps a flapping network quiet. */
  settle?: number;
  onChange: (change: { from: T; to: T }) => Promise<void>;
  log: (line: string) => void;
}

export class Watch<T> {
  readonly #a: WatchArgs<T>;
  #current: { value: T } | null = null;
  #seen: { value: T; times: number } | null = null;
  #timer: NodeJS.Timeout | undefined;
  #stopped = false;

  constructor(args: WatchArgs<T>) {
    this.#a = args;
  }

  start(): void {
    void this.look().finally(() => this.#schedule());
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
  }

  #schedule(): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => void this.look().finally(() => this.#schedule()), this.#a.everyMs);
    this.#timer.unref();
  }

  /** One look; tests call it in place of the timer. */
  async look(): Promise<void> {
    try {
      const value = await this.#a.probe();
      if (this.#current === null) {
        this.#current = { value };
        return;
      }
      this.#seen = this.#seen !== null && this.#seen.value === value ? { value, times: this.#seen.times + 1 } : { value, times: 1 };
      if (value === this.#current.value || this.#seen.times < (this.#a.settle ?? 1)) return;
      const from = this.#current.value;
      this.#current = { value };
      await this.#a.onChange({ from, to: value });
    } catch (e) {
      this.#a.log(`cchand serve: watching: ${(e as Error).message}`);
    }
  }
}

/** Whether something listens on the socket: a connection opened and closed at once, no request, so the laptop logs nothing. */
export function listening(socket: string, timeoutMs = 3000): Promise<boolean> {
  return new Promise((resolve) => {
    const c = net.connect(socket);
    const done = (up: boolean): void => {
      c.destroy();
      resolve(up);
    };
    c.setTimeout(timeoutMs, () => done(false));
    c.once('connect', () => done(true));
    c.once('error', () => done(false));
  });
}
