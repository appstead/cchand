// A Telegram Bot API that records each call and hands out the updates a test pushes; `getUpdates` waits for the next.
import { TelegramError, type TelegramApi } from '../src/telegram-api.js';

export const BOT_ID = 7012345678;

export class FakeTelegram implements TelegramApi {
  readonly calls: { method: string; params: Record<string, unknown> }[] = [];
  /** A failure for a method's next call. */
  readonly fail = new Map<string, Error>();
  #batches: unknown[][] = [];
  #wake: (() => void) | null = null;
  #updateId = 100;

  async call(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    this.calls.push({ method, params });
    const failure = this.fail.get(method);
    if (failure !== undefined) {
      this.fail.delete(method);
      throw failure;
    }
    if (method === 'getMe') return { id: BOT_ID, is_bot: true, username: 'cchand_test_bot' };
    if (method === 'sendMessage') return { message_id: this.calls.length };
    if (method !== 'getUpdates') return true;
    for (;;) {
      const batch = this.#batches.shift();
      if (batch !== undefined) return batch;
      await new Promise<void>((resolve, reject) => {
        this.#wake = resolve;
        signal?.addEventListener('abort', () => reject(new Error('Telegram: getUpdates stopped')), { once: true });
      });
    }
  }

  /** A text message from a person, in their private chat (or a group). */
  message({ userId, text, chat = 'private' }: { userId: number; text: string; chat?: 'private' | 'group' }): void {
    this.push([{ update_id: ++this.#updateId, message: { message_id: this.#updateId, text, chat: { id: chat === 'private' ? userId : -5, type: chat }, from: { id: userId, is_bot: false, first_name: `User${userId}` } } }]);
  }

  push(batch: unknown[]): void {
    this.#batches.push(batch);
    this.#wake?.();
  }

  sent(method: string): Record<string, unknown>[] {
    return this.calls.filter((c) => c.method === method).map((c) => c.params);
  }

  static error(code: number, retryAfter: number | null = null): TelegramError {
    return new TelegramError({ code, description: 'test', retryAfter });
  }
}

/** Lets pending work run until `done` holds; fails after many turns instead of hanging. */
export async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (done()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('the condition never held');
}
