// Who may use the web UI: a browser that entered a one-time pairing code gets a device token in a cookie. Only hashes
// are kept on disk, so reading `~/.cchand` does not give a way in; the code dies after a few wrong tries or ten minutes.
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeAtomic } from './atomic.js';

export const PAIRING_FILE = 'pairing.json';
export const DEVICES_FILE = 'devices.json';
export const PAIRING_TTL_MS = 10 * 60_000;
export const PAIRING_TRIES = 5;
const CODE_LENGTH = 8;
// Crockford's base32: no I, L, O, U, so a code read off a terminal is typed back right.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const MAX_DEVICES = 50;

interface Pairing {
  sha256: string;
  expiresAtMs: number;
  triesLeft: number;
}

export interface Device {
  id: string;
  sha256: string;
  name: string;
  pairedAt: string;
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

const sameHash = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8')) as unknown;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`reading ${path.basename(file)}`, { cause: e });
  }
}

const writeJson = ({ file, value }: { file: string; value: unknown }): Promise<void> => writeAtomic({ target: file, data: `${JSON.stringify(value, null, 2)}\n`, mode: 0o600 });

/** Upper case, without spaces and dashes: what a person types for a code printed as `ABCD-EFGH`. */
export const normalizeCode = (typed: string): string => typed.toUpperCase().replace(/[\s-]/g, '');

/** A new pairing code; the one before it stops working. */
export async function createPairing({ stateDir, nowMs }: { stateDir: string; nowMs: number }): Promise<string> {
  await fs.promises.mkdir(stateDir, { recursive: true, mode: 0o700 });
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[randomInt(ALPHABET.length)];
  const pairing: Pairing = { sha256: sha256(code), expiresAtMs: nowMs + PAIRING_TTL_MS, triesLeft: PAIRING_TRIES };
  await writeJson({ file: path.join(stateDir, PAIRING_FILE), value: pairing });
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function parsePairing(v: unknown): Pairing | null {
  if (!isRecord(v)) return null;
  const { sha256: h, expiresAtMs, triesLeft } = v;
  if (typeof h !== 'string' || !/^[0-9a-f]{64}$/.test(h) || typeof expiresAtMs !== 'number' || typeof triesLeft !== 'number') return null;
  return { sha256: h, expiresAtMs, triesLeft };
}

function parseDevices(v: unknown): Device[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((d): Device[] => {
    if (!isRecord(d)) return [];
    const { id, sha256: h, name, pairedAt } = d;
    return typeof id === 'string' && typeof h === 'string' && /^[0-9a-f]{64}$/.test(h) && typeof name === 'string' && typeof pairedAt === 'string' ? [{ id, sha256: h, name, pairedAt }] : [];
  });
}

export const readDevices = async (stateDir: string): Promise<Device[]> => parseDevices(await readJson(path.join(stateDir, DEVICES_FILE)));

export type PairResult = { ok: true; token: string; device: Device } | { ok: false; reason: 'no_code' | 'expired' | 'wrong_code' };

/**
 * Trades the pairing code for a device token. A wrong code uses up a try; the last one, or a right one, ends the code.
 * The caller serializes calls: two at once could both spend the same try.
 */
export async function redeemPairing({ stateDir, code, name, nowMs }: { stateDir: string; code: string; name: string; nowMs: number }): Promise<PairResult> {
  const file = path.join(stateDir, PAIRING_FILE);
  const pairing = parsePairing(await readJson(file));
  if (pairing === null || pairing.triesLeft <= 0) return { ok: false, reason: 'no_code' };
  if (nowMs >= pairing.expiresAtMs) {
    await fs.promises.rm(file, { force: true });
    return { ok: false, reason: 'expired' };
  }
  if (!sameHash(sha256(normalizeCode(code)), pairing.sha256)) {
    const triesLeft = pairing.triesLeft - 1;
    if (triesLeft <= 0) await fs.promises.rm(file, { force: true });
    else await writeJson({ file, value: { ...pairing, triesLeft } });
    return { ok: false, reason: 'wrong_code' };
  }
  await fs.promises.rm(file, { force: true });
  const token = randomBytes(32).toString('base64url');
  const device: Device = { id: randomBytes(8).toString('hex'), sha256: sha256(token), name: name.slice(0, 80), pairedAt: new Date(nowMs).toISOString() };
  const devices = [...(await readDevices(stateDir)), device].slice(-MAX_DEVICES);
  await writeJson({ file: path.join(stateDir, DEVICES_FILE), value: devices });
  return { ok: true, token, device };
}

/** The paired device a token belongs to, or null. Every entry is compared, so the time taken does not say which matched. */
export async function deviceOf({ stateDir, token }: { stateDir: string; token: string }): Promise<Device | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const h = sha256(token);
  let found: Device | null = null;
  for (const d of await readDevices(stateDir)) if (sameHash(h, d.sha256)) found = d;
  return found;
}
