// Writing a file so a reader sees the old one or the new one, never half of it: a file beside it, then a rename.
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Writes `data` to `target` with `mode`, creating its folder. */
export async function writeAtomic({ target, data, mode }: { target: string; data: Buffer | string; mode: number }): Promise<void> {
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}`;
  try {
    await fs.promises.writeFile(tmp, data, { mode });
    await fs.promises.chmod(tmp, mode);
    await fs.promises.rename(tmp, target);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true });
    throw e;
  }
}
