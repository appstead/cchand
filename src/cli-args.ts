// What the command line asks for. The arguments are narrowed here once; nothing after this reads `argv`.

export const COMMANDS = ['push', 'pull', 'ls', 'init', 'login', 'connect', 'hook', 'accept', 'release', 'park', 'unpark', 'bundle', 'taken', 'parked', 'take', 'laptop', 'serve', 'pair', 'telegram'] as const;

export type Command = (typeof COMMANDS)[number];

export type Parsed =
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'command'; command: Command; args: string[] }
  | { kind: 'error'; message: string };

const isCommand = (word: string): word is Command => (COMMANDS as readonly string[]).includes(word);

export function parseArgs(argv: readonly string[]): Parsed {
  const [first, ...rest] = argv;
  if (first === undefined || first === '--help' || first === '-h' || first === 'help') return { kind: 'help' };
  if (first === '--version' || first === '-v') return { kind: 'version' };
  if (isCommand(first)) return { kind: 'command', command: first, args: rest };
  return { kind: 'error', message: `unknown command: ${first}` };
}
