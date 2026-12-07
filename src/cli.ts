#!/usr/bin/env node
// The `cchand` command. Each command is wired here as it is written; the others say so and exit with 2.
import * as fs from 'node:fs';
import * as os from 'node:os';
import { COMMANDS, parseArgs } from './cli-args.js';
import { formatSessions } from './ls.js';
import { claudeDir, listSessions } from './sessions.js';

const HELP = `cchand: move a Claude Code session between a laptop and a server

Usage: cchand <command> [options]

Commands: ${COMMANDS.join(', ')}
`;

function version(): string {
  const pkg: unknown = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const v = typeof pkg === 'object' && pkg !== null && 'version' in pkg ? pkg.version : undefined;
  return typeof v === 'string' ? v : 'unknown';
}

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
