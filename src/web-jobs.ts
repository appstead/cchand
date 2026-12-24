// A send or a bring-back takes minutes; the page starts one and asks how it goes. Jobs live in the server's memory: a
// restart forgets them, but not what they did, which is on disk and in the session list.
import { randomBytes } from 'node:crypto';
import type { SessionId } from './session-id.js';

export type StepState = 'waiting' | 'running' | 'done' | 'failed';

export interface Finding {
  file: string;
  line: number | null;
  what: string;
}

export interface JobFailure {
  reason: string;
  message: string;
  findings?: Finding[];
}

export interface Job {
  id: string;
  kind: 'send' | 'bring-back' | 'take' | 'install';
  /** The session it moves; null for an install, which is of a server. */
  session: SessionId | null;
  /** UTC, ISO 8601. */
  startedAt: string;
  state: 'running' | 'done' | 'failed';
  steps: { key: string; label: string; state: StepState }[];
  failure?: JobFailure;
  result?: Record<string, unknown>;
}

/** What a job's work is given: `step` moves it on; the work returns a result or a failure. */
export type JobWork = (step: (key: string) => void) => Promise<{ ok: true; result: Record<string, unknown> } | ({ ok: false } & JobFailure)>;

const KEEP = 50;

export class Jobs {
  readonly #jobs = new Map<string, Job>();
  readonly #nowMs: () => number;
  readonly #log: (line: string) => void;

  constructor({ nowMs, log }: { nowMs: () => number; log: (line: string) => void }) {
    this.#nowMs = nowMs;
    this.#log = log;
  }

  get(id: string): Job | undefined {
    return this.#jobs.get(id);
  }

  /** The newest first. */
  list(): Job[] {
    return [...this.#jobs.values()].reverse();
  }

  /** The job running for this session, if one is: a session is sent or brought back by one job at a time. */
  runningFor(session: SessionId): Job | undefined {
    return [...this.#jobs.values()].find((j) => j.session === session && j.state === 'running');
  }

  /** Starts `work` and returns its job at once; `done` resolves when the work has ended, for tests. */
  start({ kind, session, steps, work }: { kind: Job['kind']; session: SessionId | null; steps: readonly { key: string; label: string }[]; work: JobWork }): { job: Job; done: Promise<void> } {
    const job: Job = { id: randomBytes(8).toString('hex'), kind, session, startedAt: new Date(this.#nowMs()).toISOString(), state: 'running', steps: steps.map((s) => ({ ...s, state: 'waiting' })) };
    this.#jobs.set(job.id, job);
    for (const old of [...this.#jobs.keys()].slice(0, Math.max(0, this.#jobs.size - KEEP))) if (this.#jobs.get(old)?.state !== 'running') this.#jobs.delete(old);
    const step = (key: string): void => {
      for (const s of job.steps) {
        if (s.state === 'running') s.state = 'done';
        if (s.key === key) s.state = 'running';
      }
    };
    const fail = (failure: JobFailure): void => {
      for (const s of job.steps) if (s.state === 'running') s.state = 'failed';
      job.state = 'failed';
      job.failure = failure;
    };
    const done = work(step)
      .then((r) => {
        if (r.ok) {
          for (const s of job.steps) if (s.state === 'running') s.state = 'done';
          job.state = 'done';
          job.result = r.result;
        } else {
          const { ok: _ok, ...failure } = r;
          fail(failure);
        }
      })
      .catch((e: unknown) => {
        this.#log(`cchand serve: ${kind}${session === null ? '' : ` of ${session}`} (job ${job.id}) failed: ${e instanceof Error ? e.message : String(e)}`);
        fail({ reason: 'internal', message: 'the server failed; its log says why' });
      });
    return { job, done };
  }
}
