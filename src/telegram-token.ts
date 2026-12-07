// The token of cchand's own Telegram bot, kept in `~/.cchand/env` (0600) on the server. Once stored it is never shown
// again, by the page or the CLI: only the bot's id, the part before the colon, which is public.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeAtomic } from './atomic.js';

export const ENV_FILE = 'env';
export const TOKEN_KEY = 'CCHAND_TELEGRAM_BOT_TOKEN';
const TOKEN = /^(\d{5,15}):[A-Za-z0-9_-]{30,64}$/;

/** A token in the form BotFather gives: `<bot id>:<secret>`. */
export const isBotToken = (text: string): boolean => TOKEN.test(text);

export type BotStatus = { set: false } | { set: true; botId: string };

async function readEnv(stateDir: string): Promise<string[]> {
  try {
    return (await fs.promises.readFile(path.join(stateDir, ENV_FILE), 'utf8')).split('\n').filter((l) => l !== '');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(`reading ${ENV_FILE}`, { cause: e });
  }
}

const isTokenLine = (line: string): boolean => line.startsWith(`${TOKEN_KEY}=`);

async function writeEnv({ stateDir, lines }: { stateDir: string; lines: string[] }): Promise<void> {
  await fs.promises.mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeAtomic({ target: path.join(stateDir, ENV_FILE), data: lines.length === 0 ? '' : `${lines.join('\n')}\n`, mode: 0o600 });
}

export async function botStatus(stateDir: string): Promise<BotStatus> {
  const line = (await readEnv(stateDir)).find(isTokenLine);
  const botId = line === undefined ? undefined : TOKEN.exec(line.slice(TOKEN_KEY.length + 1))?.[1];
  return botId === undefined ? { set: false } : { set: true, botId };
}

/** The stored token, for the bot that runs with it; null when none is stored. */
export async function readBotToken(stateDir: string): Promise<string | null> {
  const line = (await readEnv(stateDir)).find(isTokenLine);
  const token = line?.slice(TOKEN_KEY.length + 1) ?? '';
  return TOKEN.test(token) ? token : null;
}

/** Stores the token in place of the one before; the other lines of the file stay as they are. */
export async function setBotToken({ stateDir, token }: { stateDir: string; token: string }): Promise<{ ok: true; botId: string } | { ok: false; reason: 'bad_token'; message: string }> {
  const t = token.trim();
  const m = TOKEN.exec(t);
  if (m === null) return { ok: false, reason: 'bad_token', message: 'that is not a bot token: BotFather gives one like 123456789:AA…' };
  const lines = (await readEnv(stateDir)).filter((l) => !isTokenLine(l));
  await writeEnv({ stateDir, lines: [...lines, `${TOKEN_KEY}=${t}`] });
  return { ok: true, botId: m[1] ?? '' };
}

export async function clearBotToken(stateDir: string): Promise<void> {
  const lines = await readEnv(stateDir);
  if (lines.some(isTokenLine)) await writeEnv({ stateDir, lines: lines.filter((l) => !isTokenLine(l)) });
}
