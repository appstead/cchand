// cchand's Telegram bot: it polls Telegram (`getUpdates`), so nothing on the server listens to the internet for it. It
// answers one paired person and stays silent for everyone else, except to say a pairing code was wrong; the chat's menu
// button opens the Mini App at the tunnel's address while there is one.
import { parseMe, parseUpdate, TelegramError, type TelegramApi, type Update } from './telegram-api.js';
import { claim, pairedWith, readTelegramPairing, writeTelegramPairing, type Paired } from './telegram-pairing.js';

/** Why polling ended: told to, another process polls this bot, or Telegram does not know the token. */
export type BotEnd = 'stopped' | 'conflict' | 'rejected';

export interface BotArgs {
  api: TelegramApi;
  /** The id in the bot's token. */
  botId: number;
  stateDir: string;
  nowMs: () => number;
  /** Resolves after `ms`, or at once when `signal` aborts. */
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  log: (line: string) => void;
}

const POLL_TIMEOUT_S = 50;
const BACKOFF_MS = [1000, 2000, 5000, 15_000, 30_000, 60_000];
const APP_TEXT = 'cchand';
const COMMANDS = [
  { command: 'open', description: 'cchand on your phone' },
  { command: 'help', description: 'What this bot does' },
];
const HELP = 'This bot tells you when a Claude session on your server needs you. /open: cchand on your phone.';
const START = /^\/start(?:@[A-Za-z0-9_]+)?(?:\s+(\S+))?\s*$/;

export const realSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });

export class TelegramBot {
  readonly #a: BotArgs;
  readonly #abort = new AbortController();
  /** The Mini App's address while the tunnel is up. */
  #app: string | null = null;
  /** Menu-button changes and pairing, one at a time: they read and write the same file and the same chat. */
  #queue: Promise<void> = Promise.resolve();
  username: string | null = null;

  constructor(args: BotArgs) {
    this.#a = args;
  }

  /** Polls until stopped, or until it cannot go on: another process polls this bot, or Telegram rejects the token. */
  async run(): Promise<BotEnd> {
    const signal = this.#abort.signal;
    try {
      this.username = parseMe(await this.#a.api.call('getMe', {}, signal)).username;
      await this.#a.api.call('setMyCommands', { commands: COMMANDS }, signal);
      const owner = await this.#owner();
      if (owner !== null) await this.#menu(owner.chatId);
    } catch (e) {
      const end = this.#fatal(e);
      if (end !== null) return end;
      if (!signal.aborted) this.#a.log(`cchand telegram: ${(e as Error).message}; polling anyway`);
    }
    let offset = 0;
    let failures = 0;
    while (!signal.aborted) {
      let result: unknown;
      try {
        result = await this.#a.api.call('getUpdates', { offset, timeout: POLL_TIMEOUT_S, allowed_updates: ['message'] }, signal);
      } catch (e) {
        if (signal.aborted) break;
        const end = this.#fatal(e);
        if (end !== null) return end;
        const wait = e instanceof TelegramError && e.retryAfter !== null ? e.retryAfter * 1000 : (BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)] ?? 60_000);
        if (failures === 0) this.#a.log(`cchand telegram: ${(e as Error).message}; trying again`);
        failures++;
        await this.#a.sleep(wait, signal);
        continue;
      }
      if (failures > 0) this.#a.log('cchand telegram: reachable again');
      failures = 0;
      for (const raw of Array.isArray(result) ? result : []) {
        const update = parseUpdate(raw);
        if (update === null) continue;
        offset = Math.max(offset, update.updateId + 1);
        await this.#serially(() => this.#handle(update)).catch((e: unknown) => this.#a.log(`cchand telegram: ${(e as Error).message}`));
      }
    }
    return 'stopped';
  }

  stop(): void {
    this.#abort.abort();
  }

  /** The Mini App is at this address now (null: not reachable): the paired chat's menu button opens it. */
  setApp(url: string | null): void {
    this.#app = url;
    void this.#serially(async () => {
      const owner = await this.#owner();
      if (owner !== null) await this.#menu(owner.chatId);
    }).catch((e: unknown) => this.#a.log(`cchand telegram: ${(e as Error).message}`));
  }

  /** Tells the paired person, with a button to the session while the Mini App is reachable; no one paired, nothing sent. */
  async notify({ text, session }: { text: string; session?: string }): Promise<void> {
    const owner = await this.#owner();
    if (owner === null) return;
    const url = this.#app === null ? null : session === undefined ? this.#app : `${this.#app}/?session=${session}`;
    await this.#send(owner.chatId, text, url === null ? {} : { reply_markup: { inline_keyboard: [[{ text: 'Open', web_app: { url } }]] } });
  }

  /** Settled: every change so far made (tests wait on it). */
  get idle(): Promise<void> {
    return this.#queue;
  }

  #serially(job: () => Promise<void>): Promise<void> {
    const run = this.#queue.then(job, job);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  #fatal(e: unknown): BotEnd | null {
    if (!(e instanceof TelegramError)) return null;
    if (e.code === 409) {
      this.#a.log('cchand telegram: another process polls this bot (claudestrator, or another cchand with its token), so this one does not');
      return 'conflict';
    }
    if (e.code === 401 || e.code === 404) {
      this.#a.log('cchand telegram: Telegram does not know this bot token; store a new one from @BotFather');
      return 'rejected';
    }
    return null;
  }

  async #owner(): Promise<Paired | null> {
    return pairedWith(await readTelegramPairing(this.#a.stateDir), this.#a.botId);
  }

  async #menu(chatId: number): Promise<void> {
    await this.#a.api.call('setChatMenuButton', { chat_id: chatId, menu_button: this.#app === null ? { type: 'default' } : { type: 'web_app', text: APP_TEXT, web_app: { url: this.#app } } }, this.#abort.signal);
  }

  async #send(chatId: number, text: string, extra: Record<string, unknown> = {}): Promise<void> {
    await this.#a.api.call('sendMessage', { chat_id: chatId, text, ...extra }, this.#abort.signal);
  }

  async #handle(u: Update): Promise<void> {
    if (u.kind !== 'message') return;
    const owner = await this.#owner();
    if (owner !== null && u.userId === owner.userId) return this.#command(owner, u.text.trim());
    const start = START.exec(u.text.trim());
    if (owner === null && start?.[1] !== undefined) return this.#claim(u, start[1]);
  }

  async #command(owner: Paired, text: string): Promise<void> {
    if (/^\/open(?:@\S+)?$/.test(text)) {
      if (this.#app === null) return this.#send(owner.chatId, 'cchand is not reachable from your phone now: the tunnel is off or down on the server (Settings → Tunnel).');
      return this.#send(owner.chatId, 'cchand, on your phone:', { reply_markup: { inline_keyboard: [[{ text: 'Open', web_app: { url: this.#app } }]] } });
    }
    return this.#send(owner.chatId, HELP);
  }

  async #claim(u: Extract<Update, { kind: 'message' }>, code: string): Promise<void> {
    const state = await readTelegramPairing(this.#a.stateDir);
    const r = claim({ state, botId: this.#a.botId, code, from: { userId: u.userId, chatId: u.chatId, name: u.name }, nowMs: this.#a.nowMs() });
    if (r.state !== state) await writeTelegramPairing({ stateDir: this.#a.stateDir, state: r.state });
    if (!r.paired) return this.#send(u.chatId, 'That code is wrong or expired. Make a new one in cchand’s Settings.');
    this.#a.log(`cchand telegram: the bot answers ${u.name} now`);
    await this.#send(u.chatId, `Paired with cchand. ${HELP}`);
    await this.#menu(u.chatId);
  }
}
