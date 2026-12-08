// `cchand ls`: the sessions of this machine, one per line.
import { isActive, type Session } from './sessions.js';

function age(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function formatSessions({ sessions, nowMs }: { sessions: readonly Session[]; nowMs: number }): string {
  if (sessions.length === 0) return 'no sessions\n';
  return sessions
    .map((s) => `${s.id}  ${isActive({ session: s, nowMs }) ? 'active' : 'idle  '}  ${age(nowMs - s.mtimeMs).padEnd(8)}  ${s.cwd ?? s.folder}\n`)
    .join('');
}
