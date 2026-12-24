// The end of a session's conversation: what you wrote and what Claude answered, as text only. Tool calls, their
// results, thinking, side chains and Claude Code's own lines are left out; the laptop's page (`steps`) also gets the
// files Claude changed and the commands it ran, by name. What looks like it holds a credential is shown as hidden: this goes to a phone too.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { scanText } from './secrets.js';

export interface Said {
  who: 'you' | 'claude';
  text: string;
  /** UTC, ISO 8601, when the transcript has it. */
  at: string | null;
}

/** A file changed or a command run: named, with how it went in a word. */
export interface Step {
  kind: 'file' | 'run';
  what: string;
  /** Null while it is not known: under way, or not said. */
  ok: boolean | null;
  /** Lines added and removed in the file. */
  added?: number;
  removed?: number;
}

export type Told = Said | (Omit<Said, 'text'> & { step: Step });

/** How much of the file's end is read, and the most messages and characters given back. */
const TAIL_BYTES = 512 * 1024;
export const TAIL_MESSAGES = 30;
const TAIL_STEPS = 80;
const MAX_TEXT = 2000;
const MAX_WHAT = 300;
const HIDDEN = '(hidden: it looks like it holds a credential)';

type Line = Record<string, unknown>;
const isRecord = (v: unknown): v is Line => typeof v === 'object' && v !== null && !Array.isArray(v);
const secret = (text: string): boolean => scanText({ file: 'transcript', text }).length > 0;

/** The text a message's content carries: a string, or its `text` parts; tool calls and results have none. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((p): p is Line => isRecord(p) && p['type'] === 'text' && typeof p['text'] === 'string')
    .map((p) => p['text'] as string)
    .join('\n');
}

/** A line of the conversation itself: yours or Claude's, not a side chain's or Claude Code's own. */
function parsedLine(line: string): (Line & { message: Line }) | null {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(v) || v['isSidechain'] === true || v['isMeta'] === true || v['isCompactSummary'] === true || !isRecord(v['message'])) return null;
  return v['type'] === 'user' || v['type'] === 'assistant' ? { ...v, message: v['message'] } : null;
}

const atOf = (v: Line): string | null => (typeof v['timestamp'] === 'string' ? v['timestamp'] : null);

function said(v: Line & { message: Line }): Said | null {
  const who = v['type'] === 'user' ? 'you' : 'claude';
  const text = textOf(v.message['content']).trim();
  // Claude Code writes slash commands and their output as user lines in tags; they are not what you said.
  if (text === '' || (who === 'you' && text.startsWith('<'))) return null;
  return { who, text: secret(text) ? HIDDEN : text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text, at: atOf(v) };
}

/** One transcript line as the phone shows it, or null for a line it does not show. */
export function saidOf(line: string): Said | null {
  const v = parsedLine(line);
  return v === null ? null : said(v);
}

/** A tool call as a step: a file written or edited, a command run; null for any other. */
function stepOf({ call, cwd }: { call: Line; cwd: unknown }): Step | null {
  const input = isRecord(call['input']) ? call['input'] : {};
  const file = input['file_path'] ?? input['notebook_path'];
  const command = input['command'];
  if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(String(call['name'])) && typeof file === 'string') {
    const inside = typeof cwd === 'string' ? path.relative(cwd, file) : file;
    return { kind: 'file', what: (inside.startsWith('..') ? file : inside).slice(0, MAX_WHAT), ok: null };
  }
  if (call['name'] !== 'Bash' || typeof command !== 'string') return null;
  const first = command.trim().split('\n')[0] ?? '';
  return { kind: 'run', what: secret(command) ? HIDDEN : first.slice(0, MAX_WHAT), ok: null };
}

/** The lines a file change added and removed, as Claude Code records the patch it made. */
function patched(result: unknown): Pick<Step, 'added' | 'removed'> {
  if (!isRecord(result)) return {};
  const hunks = Array.isArray(result['structuredPatch']) ? result['structuredPatch'] : [];
  const lines = hunks.flatMap((h) => (isRecord(h) && Array.isArray(h['lines']) ? h['lines'] : [])).filter((l): l is string => typeof l === 'string');
  // A new file has no patch, only what was written.
  if (lines.length === 0) return typeof result['content'] === 'string' && result['type'] === 'create' ? { added: result['content'].replace(/\n$/, '').split('\n').length, removed: 0 } : {};
  return { added: lines.filter((l) => l.startsWith('+')).length, removed: lines.filter((l) => l.startsWith('-')).length };
}

function toldOf(lines: readonly string[]): Told[] {
  const told: Told[] = [];
  const calls = new Map<unknown, Step>();
  for (const line of lines) {
    const v = parsedLine(line);
    if (v === null) continue;
    const s = said(v);
    if (s !== null) told.push(s);
    const parts = Array.isArray(v.message['content']) ? v.message['content'].filter(isRecord) : [];
    for (const p of parts) {
      if (p['type'] === 'tool_use') {
        const step = stepOf({ call: p, cwd: v['cwd'] });
        if (step === null) continue;
        calls.set(p['id'], step);
        told.push({ who: 'claude', step, at: atOf(v) });
      } else if (p['type'] === 'tool_result') {
        const step = calls.get(p['tool_use_id']);
        if (step === undefined) continue;
        step.ok = p['is_error'] !== true;
        if (step.kind === 'file' && step.ok) Object.assign(step, patched(v['toolUseResult']));
      }
    }
  }
  return told;
}

/** The last things said in the transcript, oldest first; with `steps`, what Claude did between them too. */
export async function transcriptTail({ file, steps }: { file: string; steps: boolean }): Promise<Told[]> {
  const handle = await fs.promises.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - TAIL_BYTES);
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(size - start), 0, size - start, start);
    const all = buffer.subarray(0, bytesRead).toString('utf8').split('\n');
    const lines = start > 0 ? all.slice(1) : all;
    return steps ? toldOf(lines).slice(-TAIL_STEPS) : lines.flatMap((l) => saidOf(l) ?? []).slice(-TAIL_MESSAGES);
  } finally {
    await handle.close();
  }
}
