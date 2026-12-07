// Telegram's Bot API, as much as cchand's bot uses: a POST of JSON per method to api.telegram.org, an answer of
// `{ ok, result }`. What it answers is untyped: an update is narrowed here, once, to what the bot reads of it. The token
// is in the URL only, never in an error or a log line.

/** The one edge to Telegram: a method and its parameters, its `result` back. A test gives a fake. */
export interface TelegramApi {
  call(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}

/** Telegram said no: 401 or 404 a token it does not know, 409 another process polls this bot, 429 too many. */
export class TelegramError extends Error {
  readonly code: number;
  /** Seconds to wait before the next request, with a 429. */
  readonly retryAfter: number | null;
  constructor({ code, description, retryAfter }: { code: number; description: string; retryAfter: number | null }) {
    super(`Telegram: ${description} (${code})`);
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);

const BASE = 'https://api.telegram.org';
/** A call that is no long poll gets this long; a long poll its own `timeout` and this much more. */
const CALL_TIMEOUT_MS = 15_000;

/** The Bot API over `fetch`. A failure says what failed, never the URL (which holds the token). */
export function httpTelegram({ token, fetchFn = fetch }: { token: string; fetchFn?: typeof fetch }): TelegramApi {
  return {
    async call(method, params, signal) {
      const poll = typeof params['timeout'] === 'number' ? params['timeout'] * 1000 : 0;
      const timeout = AbortSignal.timeout(poll + CALL_TIMEOUT_MS);
      const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
      let res: Response;
      try {
        res = await fetchFn(`${BASE}/bot${token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params), signal: combined });
      } catch (e) {
        if (signal?.aborted === true) throw new Error(`Telegram: ${method} stopped`);
        if (timeout.aborted) throw new Error(`Telegram did not answer ${method} in time`);
        const code = (e as { cause?: { code?: unknown } }).cause?.code;
        throw new Error(`Telegram is not reachable${typeof code === 'string' ? ` (${code})` : ''}`);
      }
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        throw new TelegramError({ code: res.status, description: 'an answer that is not JSON', retryAfter: null });
      }
      if (isRecord(body) && body['ok'] === true) return body['result'];
      const description = isRecord(body) && typeof body['description'] === 'string' ? body['description'].slice(0, 200) : 'no reason given';
      const code = (isRecord(body) ? int(body['error_code']) : null) ?? res.status;
      const params2 = isRecord(body) && isRecord(body['parameters']) ? body['parameters'] : {};
      throw new TelegramError({ code, description, retryAfter: int(params2['retry_after']) });
    },
  };
}

/** A text message in a person's private chat with the bot; anything else (a group, an edit, a sticker) is `other`. */
export type Update = { updateId: number } & ({ kind: 'message'; userId: number; chatId: number; name: string; text: string } | { kind: 'other' });

/** One update of `getUpdates`, narrowed; null when it has no `update_id`. */
export function parseUpdate(v: unknown): Update | null {
  if (!isRecord(v)) return null;
  const updateId = int(v['update_id']);
  if (updateId === null) return null;
  const m = v['message'];
  if (!isRecord(m) || typeof m['text'] !== 'string' || !isRecord(m['chat']) || !isRecord(m['from'])) return { updateId, kind: 'other' };
  const user = m['from'];
  const userId = int(user['id']);
  const chatId = int(m['chat']['id']);
  if (m['chat']['type'] !== 'private' || user['is_bot'] === true || userId === null || chatId === null) return { updateId, kind: 'other' };
  const name = [user['first_name'], user['last_name']].filter((s): s is string => typeof s === 'string' && s !== '').join(' ') || (typeof user['username'] === 'string' ? user['username'] : String(userId));
  return { updateId, kind: 'message', userId, chatId, name: name.slice(0, 100), text: m['text'] };
}

/** The bot as `getMe` answers: its id and @username. */
export function parseMe(v: unknown): { id: number; username: string } {
  const id = isRecord(v) ? int(v['id']) : null;
  const username = isRecord(v) ? v['username'] : null;
  if (id === null || typeof username !== 'string' || !/^[A-Za-z0-9_]{3,64}$/.test(username)) throw new Error('Telegram answered getMe with something that is not a bot');
  return { id, username };
}
