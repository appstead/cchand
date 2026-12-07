// The end of a session's conversation for the phone (screen 8): what you wrote and what Claude answered, as text only.
// Tool calls, their results, thinking, side chains and Claude Code's own lines are left out; a message that looks like
// it holds a credential is shown as hidden, as this goes through the tunnel.
import * as fs from 'node:fs';
import { scanText } from './secrets.js';

export interface Said {
  who: 'you' | 'claude';
  text: string;
  /** UTC, ISO 8601, when the transcript has it. */
  at: string | null;
}

/** How much of the file's end is read, and the most messages and characters given back. */
const TAIL_BYTES = 512 * 1024;
export const TAIL_MESSAGES = 30;
const MAX_TEXT = 2000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The text a message's content carries: a string, or its `text` parts; tool calls and results have none. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((p): p is Record<string, unknown> => isRecord(p) && p['type'] === 'text' && typeof p['text'] === 'string')
    .map((p) => p['text'] as string)
    .join('\n');
}

/** One transcript line as the phone shows it, or null for a line it does not show. */
export function saidOf(line: string): Said | null {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(v) || v['isSidechain'] === true || v['isMeta'] === true || v['isCompactSummary'] === true || !isRecord(v['message'])) return null;
  const who = v['type'] === 'user' ? 'you' : v['type'] === 'assistant' ? 'claude' : null;
  if (who === null) return null;
  const text = textOf(v['message']['content']).trim();
  // Claude Code writes slash commands and their output as user lines in tags; they are not what you said.
  if (text === '' || (who === 'you' && text.startsWith('<'))) return null;
  const shown = scanText({ file: 'transcript', text }).length > 0 ? '(hidden: it looks like it holds a credential)' : text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text;
  return { who, text: shown, at: typeof v['timestamp'] === 'string' ? v['timestamp'] : null };
}

/** The last TAIL_MESSAGES things said in the transcript, oldest first. */
export async function transcriptTail(file: string): Promise<Said[]> {
  const handle = await fs.promises.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - TAIL_BYTES);
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(size - start), 0, size - start, start);
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n');
    const said = (start > 0 ? lines.slice(1) : lines).map(saidOf).filter((s): s is Said => s !== null);
    return said.slice(-TAIL_MESSAGES);
  } finally {
    await handle.close();
  }
}
