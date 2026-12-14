// One process at a time for what two must not do at once (the laptop's tunnel): a file made with O_EXCL that holds the
// owner's pid. A file whose owner is gone is taken over, so a crash leaves nothing to clean by hand.
import * as fs from 'node:fs';
import * as path from 'node:path';

export type Lock = { ok: true; release: () => Promise<void> } | { ok: false; pid: number };

/** Whether a process with this pid runs; one of another user still counts. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e instanceof Error && 'code' in e && e.code === 'EPERM';
  }
}

async function ownerOf(file: string): Promise<number | null> {
  const text = await fs.promises.readFile(file, 'utf8').catch(() => '');
  const pid = Number(text.trim());
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

/** Takes the lock for `pid`, or says which live process holds it. */
export async function takeLock({ file, pid = process.pid, alive = isAlive }: { file: string; pid?: number; alive?: (pid: number) => boolean }): Promise<Lock> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  for (let tries = 0; tries < 2; tries++) {
    try {
      await fs.promises.writeFile(file, `${pid}\n`, { flag: 'wx', mode: 0o600 });
      return {
        ok: true,
        release: async () => {
          // Only its own: a process that took over a lock thought stale keeps it.
          if ((await ownerOf(file)) === pid) await fs.promises.rm(file, { force: true });
        },
      };
    } catch (e) {
      if (!(e instanceof Error && 'code' in e && e.code === 'EEXIST')) throw e;
    }
    const owner = await ownerOf(file);
    if (owner !== null && owner !== pid && alive(owner)) return { ok: false, pid: owner };
    await fs.promises.rm(file, { force: true });
  }
  const owner = await ownerOf(file);
  return { ok: false, pid: owner ?? 0 };
}
