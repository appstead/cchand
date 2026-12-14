// One process at a time for what two must not do at once (the laptop's tunnel): a file made with O_EXCL that holds the
// owner's pid. A file whose owner is gone is taken over, so a crash leaves nothing to clean by hand.
import * as fs from 'node:fs';
import * as path from 'node:path';

/** `holder`: what the owner said it is (`connect`, `plugin`), for a refusal to name it. */
export type Lock = { ok: true; release: () => Promise<void> } | { ok: false; pid: number; holder?: string };

/** Whether a process with this pid runs; one of another user still counts. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e instanceof Error && 'code' in e && e.code === 'EPERM';
  }
}

async function readOwner(file: string): Promise<{ pid: number; holder?: string } | null> {
  const [first = '', holder] = (await fs.promises.readFile(file, 'utf8').catch(() => '')).trim().split(' ');
  const pid = Number(first);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  return holder !== undefined && /^[a-z]{1,20}$/.test(holder) ? { pid, holder } : { pid };
}

const ownerOf = async (file: string): Promise<number | null> => (await readOwner(file))?.pid ?? null;

/** Takes the lock for `pid`, or says which live process holds it. */
export async function takeLock({ file, pid = process.pid, alive = isAlive, holder }: { file: string; pid?: number; alive?: (pid: number) => boolean; holder?: string }): Promise<Lock> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  for (let tries = 0; tries < 2; tries++) {
    try {
      await fs.promises.writeFile(file, `${pid}${holder === undefined ? '' : ` ${holder}`}\n`, { flag: 'wx', mode: 0o600 });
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
    const owner = await readOwner(file);
    if (owner !== null && owner.pid !== pid && alive(owner.pid)) return { ok: false, ...owner };
    await fs.promises.rm(file, { force: true });
  }
  const owner = await ownerOf(file);
  return { ok: false, pid: owner ?? 0 };
}
