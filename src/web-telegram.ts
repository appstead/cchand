// Settings' Telegram calls: the bot's token, stored or removed; never read back.
import { botStatus, clearBotToken, setBotToken } from './telegram-token.js';
import type { Routes } from './web.js';

export function telegramRoutes({ stateDir }: { stateDir: string }): Routes {
  return {
    'GET /api/telegram': async () => ({ status: 200, body: { ok: true, bot: await botStatus(stateDir) } }),

    'POST /api/telegram/token': async ({ body }) => {
      const token = typeof body === 'object' && body !== null && 'token' in body && typeof body.token === 'string' ? body.token : '';
      const r = await setBotToken({ stateDir, token });
      return r.ok ? { status: 200, body: { ok: true, bot: { set: true, botId: r.botId } } } : { status: 400, body: r };
    },

    'POST /api/telegram/token/clear': async () => {
      await clearBotToken(stateDir);
      return { status: 200, body: { ok: true, bot: { set: false } } };
    },
  };
}
