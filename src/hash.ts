// sha256 of a file, read in chunks: a transcript or a bundle can be large.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
