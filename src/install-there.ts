// Installs cchand on a server over ssh, once the user agreed: this laptop's own package, packed by npm, copied there
// and installed for every shell. Nothing is run with sudo: where npm asks for it, the command to run is given back.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Runner } from './exec.js';
import type { Remote } from './remote.js';
import type { JobFailure, JobWork } from './web-jobs.js';

export const INSTALL_STEPS = [
  { key: 'look', label: 'Looking at what the server has' },
  { key: 'pack', label: 'Packing cchand here' },
  { key: 'copy', label: 'Copying it to the server' },
  { key: 'install', label: 'Installing it there' },
] as const;

const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));
/** Where the package waits on the server, in the user's home. */
const THERE = '.cchand-install';
const MIN_NODE = 22;

const failed = (reason: string, message: string): { ok: false } & JobFailure => ({ ok: false, reason, message });
const lastLines = (text: string): string => text.trim().split('\n').slice(-3).join('\n').slice(0, 600);

export function installWork({ remote, runner, root = PACKAGE_ROOT }: { remote: Remote; runner: Runner; root?: string }): JobWork {
  return async (step) => {
    step('look');
    const node = await remote.run('node', ['--version']);
    if (node.code === 255) return failed('unreachable', lastLines(node.stderr) || `cannot reach ${remote.host}`);
    const major = Number(/^v(\d+)\./.exec(node.stdout.trim())?.[1] ?? 0);
    if (major < MIN_NODE) return failed('no_node', `${remote.host} needs Node.js ${MIN_NODE} or newer, found by a command run over ssh${major === 0 ? '' : ` (it has ${node.stdout.trim()})`}: install it there first`);
    const missing: string[] = [];
    for (const [command, flag] of [['git', '--version'], ['tmux', '-V']] as const) if ((await remote.run(command, [flag])).code !== 0) missing.push(command);
    if (missing.length > 0) return failed('missing', `${remote.host} needs ${missing.join(' and ')}, found by a command run over ssh: install ${missing.length === 1 ? 'it' : 'them'} there first`);

    step('pack');
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cchand-pack-'));
    try {
      const packed = await runner.run('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', dir, root]);
      const file = (await fs.promises.readdir(dir)).find((f) => f.endsWith('.tgz'));
      if (packed.code !== 0 || file === undefined) return failed('pack_failed', `npm could not pack cchand here: ${lastLines(packed.stderr) || `exit ${packed.code}`}`);

      step('copy');
      await remote.run('rm', ['-rf', THERE]);
      await remote.upload({ from: dir, to: THERE });

      step('install');
      const tgz = `./${THERE}/${file}`;
      const r = await remote.run('npm', ['install', '-g', tgz]);
      if (r.code !== 0) {
        if (/EACCES|EPERM/.test(r.stderr)) return failed('needs_sudo', `npm on ${remote.host} may not write its global folder. The package waits there; install it with: ssh -t ${remote.host} 'sudo npm install -g ${tgz}'`);
        return failed('install_failed', `npm there could not install it: ${lastLines(r.stderr) || `exit ${r.code}`}`);
      }
      await remote.run('rm', ['-rf', THERE]);
      if ((await remote.run('cchand', ['--version'])).code !== 0) return failed('not_on_path', `it is installed, but a command run over ssh does not find it: link it into a folder on that PATH, such as /usr/local/bin`);
      return { ok: true, result: {} };
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  };
}
