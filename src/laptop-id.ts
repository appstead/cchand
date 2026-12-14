// Who this laptop is to a server: a fixed id, made once, and a name to show, which the user may change. A server keys
// the laptop by its id, so two laptops with one name, or a renamed one, keep their own sessions.
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeAtomic } from './atomic.js';
import { isUuid } from './session-id.js';

export type LaptopId = string & { readonly __brand: 'LaptopId' };

export interface Laptop {
  id: LaptopId;
  name: string;
}

export const MAX_NAME = 40;

export function parseLaptopId(value: unknown): LaptopId | null {
  return typeof value === 'string' && isUuid(value) ? (value as LaptopId) : null;
}

/** A name as it is shown in the page and in Telegram: trimmed, 1 to 40 characters, no control or format characters. */
export function parseLaptopName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  if (name === '' || [...name].length > MAX_NAME || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) return null;
  return name;
}

/** The host name up to its first dot, as the first name of a laptop; `laptop` when nothing of it is usable. */
export function defaultLaptopName(hostname: string): string {
  const first = hostname.split('.')[0] ?? '';
  return parseLaptopName([...first].slice(0, MAX_NAME).join('')) ?? 'laptop';
}

const fileOf = (stateDir: string): string => path.join(stateDir, 'laptop.json');

/** The laptop's record, or null when none was made yet. A record that cannot be read is an error, never a new id. */
export async function readLaptop({ stateDir }: { stateDir: string }): Promise<Laptop | null> {
  let text: string;
  try {
    text = await fs.promises.readFile(fileOf(stateDir), 'utf8');
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return null;
    throw e;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`readLaptop: ${fileOf(stateDir)} is not valid JSON`, { cause: e });
  }
  const v = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  const id = parseLaptopId(v['id']);
  const name = parseLaptopName(v['name']);
  if (id === null || name === null) throw new Error(`readLaptop: ${fileOf(stateDir)} is not a laptop record`);
  return { id, name };
}

async function write({ stateDir, laptop }: { stateDir: string; laptop: Laptop }): Promise<void> {
  await fs.promises.mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeAtomic({ target: fileOf(stateDir), data: `${JSON.stringify(laptop)}\n`, mode: 0o600 });
}

/** This laptop's record, made on first use with a new id and the host's name. */
export async function ensureLaptop({ stateDir, hostname }: { stateDir: string; hostname: string }): Promise<Laptop> {
  const known = await readLaptop({ stateDir });
  if (known !== null) return known;
  const laptop: Laptop = { id: randomUUID() as LaptopId, name: defaultLaptopName(hostname) };
  await write({ stateDir, laptop });
  return laptop;
}

/** Gives the laptop another name; its id stays. */
export async function renameLaptop({ stateDir, hostname, name }: { stateDir: string; hostname: string; name: string }): Promise<Laptop> {
  const checked = parseLaptopName(name);
  if (checked === null) throw new Error(`renameLaptop: a laptop's name is 1 to ${MAX_NAME} characters, without control characters`);
  const laptop = { ...(await ensureLaptop({ stateDir, hostname })), name: checked };
  await write({ stateDir, laptop });
  return laptop;
}
