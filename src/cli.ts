#!/usr/bin/env node
// The `cchand` command. Each command is wired here as it is written; the others say so and exit with 2.
import * as fs from 'node:fs';
import { COMMANDS, parseArgs } from './cli-args.js';

const HELP = `cchand: move a Claude Code session between a laptop and a server

Usage: cchand <command> [options]

Commands: ${COMMANDS.join(', ')}
`;

function version(): string {
  const pkg: unknown = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const v = typeof pkg === 'object' && pkg !== null && 'version' in pkg ? pkg.version : undefined;
  return typeof v === 'string' ? v : 'unknown';
}

const parsed = parseArgs(process.argv.slice(2));
switch (parsed.kind) {
  case 'help':
    process.stdout.write(HELP);
    break;
  case 'version':
    process.stdout.write(`${version()}\n`);
    break;
  case 'command':
    process.stderr.write(`cchand ${parsed.command}: not implemented yet\n`);
    process.exitCode = 2;
    break;
  case 'error':
    process.stderr.write(`${parsed.message}\n\n${HELP}`);
    process.exitCode = 2;
    break;
  default: {
    const unreachable: never = parsed;
    throw new Error(`unhandled: ${JSON.stringify(unreachable)}`);
  }
}
