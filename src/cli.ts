#!/usr/bin/env node
// The `cchand` command. Each command is wired here as it is written; the others say so and exit with 2.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMANDS, parseArgs } from './cli-args.js';
import { acceptCommand, bundleCommand, connect, laptopCommand, pair, parkCommand, parkedCommand, take, takenCommand, unparkCommand, pull, push, realIo, releaseCommand, serve, telegram } from './commands.js';
import { handleHook } from './hook.js';
import { formatSessions } from './ls.js';
import { claudeDir, listSessions } from './sessions.js';

const HELP = `cchand: move a Claude Code session between a laptop and a server

Usage: cchand <command> [options]

Commands: ${COMMANDS.join(', ')}
`;

/** A hook's input is a small JSON object; more than this is not one. */
const MAX_HOOK_INPUT = 1024 * 1024;

async function readStdin(limit: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buf.length;
    if (size > limit) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** What Claude Code runs on a hook event. A failure is exit 1, which Claude Code treats as an error that holds nothing up. */
async function hook(): Promise<number> {
  try {
    const input = await readStdin(MAX_HOOK_INPUT);
    let payload: unknown = null;
    try {
      payload = input === null ? null : JSON.parse(input);
    } catch {
      payload = null;
    }
    const outcome = await handleHook({ payload, stateDir: path.join(os.homedir(), '.cchand'), nowMs: Date.now() });
    process.stderr.write(outcome.stderr);
    return outcome.exitCode;
  } catch (e) {
    process.stderr.write(`cchand hook: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

function version(): string {
  const pkg: unknown = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const v = typeof pkg === 'object' && pkg !== null && 'version' in pkg ? pkg.version : undefined;
  return typeof v === 'string' ? v : 'unknown';
}

const io = () => realIo({ node: process.execPath, script: fileURLToPath(import.meta.url) });

async function main(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs(argv);
  switch (parsed.kind) {
    case 'help':
      process.stdout.write(HELP);
      return 0;
    case 'version':
      process.stdout.write(`${version()}\n`);
      return 0;
    case 'command':
      if (parsed.command === 'ls') {
        const sessions = await listSessions({ claudeDir: claudeDir({ env: process.env, home: os.homedir() }) });
        process.stdout.write(formatSessions({ sessions, nowMs: Date.now() }));
        return 0;
      }
      if (parsed.command === 'hook') return hook();
      if (parsed.command === 'push') return push(parsed.args, io());
      if (parsed.command === 'pull') return pull(parsed.args, io());
      if (parsed.command === 'accept') return acceptCommand(parsed.args, io());
      if (parsed.command === 'release') return releaseCommand(parsed.args, io());
      if (parsed.command === 'laptop') return laptopCommand(parsed.args, io());
      if (parsed.command === 'park') return parkCommand(parsed.args, io());
      if (parsed.command === 'unpark') return unparkCommand(parsed.args, io());
      if (parsed.command === 'bundle') return bundleCommand(parsed.args, io());
      if (parsed.command === 'taken') return takenCommand(parsed.args, io());
      if (parsed.command === 'parked') return parkedCommand(parsed.args, io());
      if (parsed.command === 'take') return take(parsed.args, io());
      if (parsed.command === 'connect') return connect(parsed.args, io());
      if (parsed.command === 'serve') return serve(parsed.args, io());
      if (parsed.command === 'pair') return pair(parsed.args, io());
      if (parsed.command === 'telegram') return telegram(parsed.args, io());
      process.stderr.write(`cchand ${parsed.command}: not implemented yet\n`);
      return 2;
    case 'error':
      process.stderr.write(`${parsed.message}\n\n${HELP}`);
      return 2;
    default: {
      const unreachable: never = parsed;
      throw new Error(`unhandled: ${JSON.stringify(unreachable)}`);
    }
  }
}

process.exitCode = await main(process.argv.slice(2));
