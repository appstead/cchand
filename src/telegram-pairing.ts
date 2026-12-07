// Whom the bot answers: one person, paired once. Settings make a code; the person sends it to the bot as
// `/start <code>` (or taps the t.me link that does so). Kept in `~/.cchand/telegram.json` (0600): the code only as its
// hash, and a pairing names the bot it was made with, so a new bot's token pairs anew.
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeAtomic } from './atomic.js';

export const TELEGRAM_FILE = 'telegram.json';
export const TELEGRAM_CODE_TTL_MS = 10 * 60_000;
/** Wrong codes, from anyone, before the pending one is ended: one in 10^5 to guess it. */
export const TELEGRAM_CODE_TRIES = 10;
const DIGITS = 6;

export interface Paired {
  botId: number;
  userId: number;
  chatId: number;
  name: string;
  pairedAt: string;
}

interface Pending {
  botId: number;
  sha256: string;
  expiresAt: number;
  wrong: number;
}

export interface TelegramPairing {
  paired: Paired | null;
  pending: Pending | null;
}

const EMPTY: TelegramPairing = { paired: null, pending: null };
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

export function parseTelegramPairing(v: unknown): TelegramPairing {
  if (!isRecord(v)) return EMPTY;
  const p = v['paired'];
  const c = v['pending'];
  return {
    paired: isRecord(p) && isInt(p['botId']) && isInt(p['userId']) && isInt(p['chatId']) && typeof p['name'] === 'string' && typeof p['pairedAt'] === 'string' ? { botId: p['botId'], userId: p['userId'], chatId: p['chatId'], name: p['name'], pairedAt: p['pairedAt'] } : null,
    pending: isRecord(c) && isInt(c['botId']) && typeof c['sha256'] === 'string' && /^[0-9a-f]{64}$/.test(c['sha256']) && isInt(c['expiresAt']) && isInt(c['wrong']) ? { botId: c['botId'], sha256: c['sha256'], expiresAt: c['expiresAt'], wrong: c['wrong'] } : null,
  };
}

export async function readTelegramPairing(stateDir: string): Promise<TelegramPairing> {
  try {
    return parseTelegramPairing(JSON.parse(await fs.promises.readFile(path.join(stateDir, TELEGRAM_FILE), 'utf8')));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT' || e instanceof SyntaxError) return EMPTY;
    throw new Error(`reading ${TELEGRAM_FILE}`, { cause: e });
  }
}

export async function writeTelegramPairing({ stateDir, state }: { stateDir: string; state: TelegramPairing }): Promise<void> {
  await fs.promises.mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeAtomic({ target: path.join(stateDir, TELEGRAM_FILE), data: `${JSON.stringify(state, null, 2)}\n`, mode: 0o600 });
}

/** A new code for this bot, and the state that waits for it: no one paired, as pairing again replaces whom it answers. */
export function newTelegramCode({ botId, nowMs }: { botId: number; nowMs: number }): { code: string; state: TelegramPairing } {
  const code = String(randomInt(0, 10 ** DIGITS)).padStart(DIGITS, '0');
  return { code, state: { paired: null, pending: { botId, sha256: sha256(code), expiresAt: nowMs + TELEGRAM_CODE_TTL_MS, wrong: 0 } } };
}

/** The person this bot answers, or null: not paired, or paired with another bot. */
export const pairedWith = (state: TelegramPairing, botId: number): Paired | null => (state.paired !== null && state.paired.botId === botId ? state.paired : null);

export interface ClaimArgs {
  state: TelegramPairing;
  botId: number;
  /** What came after `/start`. */
  code: string;
  from: { userId: number; chatId: number; name: string };
  nowMs: number;
}

/**
 * A `/start <code>`: the next state, and whether it paired. Only this bot's code, in time, while no one is paired; a
 * wrong one counts against the code, which ends after TELEGRAM_CODE_TRIES of them; a late one is gone.
 */
export function claim({ state, botId, code, from, nowMs }: ClaimArgs): { state: TelegramPairing; paired: boolean } {
  const p = state.pending;
  if (p === null || p.botId !== botId || pairedWith(state, botId) !== null) return { state, paired: false };
  if (p.expiresAt <= nowMs) return { state: { ...state, pending: null }, paired: false };
  if (!timingSafeEqual(Buffer.from(sha256(code), 'hex'), Buffer.from(p.sha256, 'hex'))) {
    const wrong = p.wrong + 1;
    return { state: { ...state, pending: wrong >= TELEGRAM_CODE_TRIES ? null : { ...p, wrong } }, paired: false };
  }
  return { state: { paired: { botId, ...from, pairedAt: new Date(nowMs).toISOString() }, pending: null }, paired: true };
}
