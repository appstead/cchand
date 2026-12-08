// Who opened the Mini App: Telegram hands the page `initData`, a query string signed with a key made from the bot's
// token, and the page sends it here once. Only a fresh signature of the paired person gets a session; its token goes
// back in a header, never in the address, which tunnels log.
// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { pairedWith, readTelegramPairing } from './telegram-pairing.js';
import { readBotToken } from './telegram-token.js';
import type { Device } from './web-auth.js';

/** How old a launch may be: Telegram signs it when the Mini App opens. */
export const LAUNCH_MAX_AGE_S = 15 * 60;
/** A session nobody used for this long is ended; the page then asks to open it again from the bot. */
export const SESSION_IDLE_MS = 2 * 60 * 60_000;
const MAX_SESSIONS = 5;
const MAX_INIT_DATA = 8192;

export interface Launch {
  userId: number;
  /** Its signature: a launch signs in once. */
  hash: string;
}

/** The signature `initData` must carry for this bot: HMAC-SHA256 of its sorted fields, keyed with HMAC("WebAppData", token). */
export function signInitData({ fields, botToken }: { fields: ReadonlyMap<string, string>; botToken: string }): string {
  const check = [...fields]
    .filter(([k]) => k !== 'hash')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  return createHmac('sha256', secret).update(check).digest('hex');
}

/** The person a launch is from, when Telegram signed it for this bot within LAUNCH_MAX_AGE_S; null otherwise. */
export function checkInitData({ initData, botToken, nowMs }: { initData: string; botToken: string; nowMs: number }): Launch | null {
  if (initData === '' || initData.length > MAX_INIT_DATA) return null;
  const fields = new Map<string, string>();
  for (const [k, v] of new URLSearchParams(initData)) {
    if (fields.has(k)) return null;
    fields.set(k, v);
  }
  const hash = fields.get('hash') ?? '';
  if (!/^[0-9a-f]{64}$/.test(hash)) return null;
  if (!timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(signInitData({ fields, botToken }), 'hex'))) return null;
  const authDate = Number(fields.get('auth_date'));
  if (!Number.isInteger(authDate) || authDate * 1000 > nowMs + 60_000 || nowMs - authDate * 1000 > LAUNCH_MAX_AGE_S * 1000) return null;
  let user: unknown;
  try {
    user = JSON.parse(fields.get('user') ?? '');
  } catch {
    return null;
  }
  const id = typeof user === 'object' && user !== null ? (user as Record<string, unknown>)['id'] : null;
  return typeof id === 'number' && Number.isInteger(id) ? { userId: id, hash } : null;
}

export type SignIn = { ok: true; token: string } | { ok: false; reason: 'no_bot' | 'stale_launch' | 'used_launch' | 'not_paired'; message: string };

interface Session {
  userId: number;
  lastSeen: number;
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The Mini App's sessions, in memory: a restart of `cchand serve` ends them, and the page opens again from the bot. */
export class MiniAppSessions {
  readonly #stateDir: string;
  readonly #nowMs: () => number;
  readonly #log: (line: string) => void;
  /** By the sha256 of the token. */
  readonly #sessions = new Map<string, Session>();
  /** Launches already signed in with, until they are too old to be used anyway. */
  readonly #launches = new Map<string, number>();

  constructor({ stateDir, nowMs, log }: { stateDir: string; nowMs: () => number; log: (line: string) => void }) {
    this.#stateDir = stateDir;
    this.#nowMs = nowMs;
    this.#log = log;
  }

  /** The person paired with the bot of the stored token, or null. */
  async #owner(): Promise<{ userId: number; name: string; pairedAt: string } | null> {
    const token = await readBotToken(this.#stateDir);
    if (token === null) return null;
    return pairedWith(await readTelegramPairing(this.#stateDir), Number(token.slice(0, token.indexOf(':'))));
  }

  async signIn(initData: string): Promise<SignIn> {
    const now = this.#nowMs();
    for (const [hash, until] of this.#launches) if (until <= now) this.#launches.delete(hash);
    const botToken = await readBotToken(this.#stateDir);
    if (botToken === null) return { ok: false, reason: 'no_bot', message: 'cchand has no Telegram bot now' };
    const launch = checkInitData({ initData, botToken, nowMs: now });
    if (launch === null) return { ok: false, reason: 'stale_launch', message: 'this page’s sign-in is out of date: close it and open it again from the bot' };
    if (this.#launches.has(launch.hash)) return { ok: false, reason: 'used_launch', message: 'this page’s sign-in was used already: close it and open it again from the bot' };
    this.#launches.set(launch.hash, now + LAUNCH_MAX_AGE_S * 1000 + 60_000);
    const owner = await this.#owner();
    if (owner === null || owner.userId !== launch.userId) {
      this.#log(`cchand serve: Telegram user ${launch.userId} opened the Mini App; the bot is not paired with them`);
      return { ok: false, reason: 'not_paired', message: 'the bot is not paired with you: pair it in cchand’s Settings' };
    }
    while (this.#sessions.size >= MAX_SESSIONS) {
      const oldest = this.#sessions.keys().next().value;
      if (oldest === undefined) break;
      this.#sessions.delete(oldest);
    }
    const token = randomBytes(32).toString('base64url');
    this.#sessions.set(sha256(token), { userId: launch.userId, lastSeen: now });
    return { ok: true, token };
  }

  /** Who a session token is: the paired person, while the session is in use and they still are the one paired. */
  async device(token: string): Promise<Device | null> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const key = sha256(token);
    const s = this.#sessions.get(key);
    const now = this.#nowMs();
    if (s === undefined) return null;
    if (now - s.lastSeen > SESSION_IDLE_MS) {
      this.#sessions.delete(key);
      return null;
    }
    const owner = await this.#owner();
    if (owner === null || owner.userId !== s.userId) {
      this.#sessions.delete(key);
      return null;
    }
    s.lastSeen = now;
    return { id: `telegram-${s.userId}`, sha256: '', name: owner.name, pairedAt: owner.pairedAt };
  }
}
