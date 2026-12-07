// Settings' Telegram calls and the bot `cchand serve` runs: the token stored or removed (never read back), which
// starts or stops the bot, and the code that pairs it with the person it answers.
import { httpTelegram, type TelegramApi } from './telegram-api.js';
import { realSleep, TelegramBot, type BotEnd } from './telegram-bot.js';
import { newTelegramCode, pairedWith, readTelegramPairing, writeTelegramPairing } from './telegram-pairing.js';
import { botStatus, clearBotToken, readBotToken, setBotToken } from './telegram-token.js';
import type { Routes } from './web.js';
import { parseNotify, readServeSettings, writeServeSettings } from './serve-settings.js';

export interface BotState {
  running: boolean;
  username: string | null;
  /** Why it is not running, when it should be. */
  problem: string | null;
}

const END_PROBLEM: Record<Exclude<BotEnd, 'stopped'>, string> = {
  conflict: 'another process polls this bot (claudestrator, or another cchand with its token): stop it, or give cchand its own bot',
  rejected: 'Telegram does not know this token: store a new one from @BotFather',
};

export interface BotControlArgs {
  stateDir: string;
  nowMs: () => number;
  log: (line: string) => void;
  api?: (token: string) => TelegramApi;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** The bot of the stored token, started again whenever the token changes; at most one at a time. */
export class BotControl {
  readonly #a: BotControlArgs;
  #bot: TelegramBot | null = null;
  #botId: number | null = null;
  #problem: string | null = null;
  #app: string | null = null;
  #generation = 0;

  constructor(args: BotControlArgs) {
    this.#a = args;
  }

  /** Runs the bot of the token stored now, in place of the one before. */
  async restart(): Promise<void> {
    this.stop();
    const generation = ++this.#generation;
    const token = await readBotToken(this.#a.stateDir);
    if (token === null || generation !== this.#generation) return;
    const botId = Number(token.slice(0, token.indexOf(':')));
    const bot = new TelegramBot({ api: (this.#a.api ?? ((t) => httpTelegram({ token: t })))(token), botId, stateDir: this.#a.stateDir, nowMs: this.#a.nowMs, sleep: this.#a.sleep ?? realSleep, log: this.#a.log });
    this.#bot = bot;
    this.#botId = botId;
    bot.setApp(this.#app);
    void bot.run().then(
      (end) => {
        if (this.#bot !== bot) return;
        this.#bot = null;
        if (end !== 'stopped') this.#problem = END_PROBLEM[end];
      },
      (e: unknown) => {
        this.#a.log(`cchand telegram: the bot stopped: ${(e as Error).message}`);
        if (this.#bot === bot) [this.#bot, this.#problem] = [null, 'the bot stopped; its log says why'];
      },
    );
  }

  stop(): void {
    this.#generation++;
    this.#bot?.stop();
    this.#bot = null;
    this.#botId = null;
    this.#problem = null;
  }

  setApp(url: string | null): void {
    this.#app = url;
    this.#bot?.setApp(url);
  }

  /** Tells the paired person through the running bot; with no bot running, nothing is told. */
  async notify(notice: { text: string; session?: string }): Promise<void> {
    await this.#bot?.notify(notice);
  }

  state(): BotState {
    return { running: this.#bot !== null, username: this.#bot?.username ?? null, problem: this.#problem };
  }

  /** The bot running now, as its token names it. */
  get botId(): number | null {
    return this.#bot === null ? null : this.#botId;
  }
}

type Control = Pick<BotControl, 'restart' | 'stop' | 'state' | 'botId'>;

export function telegramRoutes({ stateDir, control, nowMs }: { stateDir: string; control: Control; nowMs: () => number }): Routes {
  const status = async () => {
    const bot = await botStatus(stateDir);
    const pairing = await readTelegramPairing(stateDir);
    const id = bot.set ? Number(bot.botId) : null;
    const paired = id === null ? null : pairedWith(pairing, id);
    const pending = id !== null && pairing.pending?.botId === id && pairing.pending.expiresAt > nowMs() ? { expiresAt: new Date(pairing.pending.expiresAt).toISOString() } : null;
    const { notify } = await readServeSettings(stateDir);
    return { ok: true, bot: { ...bot, ...control.state() }, paired: paired === null ? null : { name: paired.name, pairedAt: paired.pairedAt }, pending, notify };
  };

  return {
    'GET /api/telegram': async () => ({ status: 200, body: await status() }),

    'POST /api/telegram/token': async ({ body }) => {
      const token = typeof body === 'object' && body !== null && 'token' in body && typeof body.token === 'string' ? body.token : '';
      const r = await setBotToken({ stateDir, token });
      if (!r.ok) return { status: 400, body: r };
      await control.restart();
      return { status: 200, body: await status() };
    },

    'POST /api/telegram/token/clear': async () => {
      control.stop();
      await clearBotToken(stateDir);
      return { status: 200, body: await status() };
    },

    'POST /api/telegram/pair': async () => {
      const botId = control.botId;
      if (botId === null) return { status: 409, body: { ok: false, reason: 'no_bot', message: 'the bot is not running: store its token first' } };
      const { code, state } = newTelegramCode({ botId, nowMs: nowMs() });
      await writeTelegramPairing({ stateDir, state });
      const username = control.state().username;
      return { status: 200, body: { ok: true, code, link: username === null ? null : `https://t.me/${username}?start=${code}`, expiresAt: new Date(state.pending?.expiresAt ?? 0).toISOString() } };
    },

    'POST /api/telegram/notify': async ({ body }) => {
      const asked = typeof body === 'object' && body !== null && 'notify' in body ? body.notify : null;
      if (typeof asked !== 'object' || asked === null) return { status: 400, body: { ok: false, reason: 'bad_request', message: 'send the notifications to turn on or off' } };
      const before = await readServeSettings(stateDir);
      await writeServeSettings({ stateDir, settings: { ...before, notify: parseNotify({ ...before.notify, ...asked }) } });
      return { status: 200, body: await status() };
    },

    'POST /api/telegram/unpair': async () => {
      await writeTelegramPairing({ stateDir, state: { paired: null, pending: null } });
      return { status: 200, body: await status() };
    },
  };
}
