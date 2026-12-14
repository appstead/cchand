// cchand's own version, as its package says: what `--version` prints and `owner.json` tells a client.
import * as fs from 'node:fs';

export async function cchandVersion(): Promise<string> {
  const pkg: unknown = JSON.parse(await fs.promises.readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  const v = typeof pkg === 'object' && pkg !== null && 'version' in pkg ? pkg.version : undefined;
  return typeof v === 'string' ? v : 'unknown';
}
