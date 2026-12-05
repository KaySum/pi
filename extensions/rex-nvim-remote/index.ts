import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { serve } from '../nvim-remote/serve.ts';

const run = promisify(execFile);
// pgrep and lsof exit 1 when they find nothing; what they printed still counts.
const output = (cmd: string, args: string[]) => run(cmd, args, { timeout: 5000 }).catch(error => error).then(r => String(r.stdout ?? ''));

/**
 * The socket the Neovim at `pid` listens on. Since 0.10 that pid is the TUI and its `--embed`
 * child is the server, so both are looked at; the first socket with a path is it.
 */
export async function socketOf(pid: number): Promise<string | undefined> {
  const children = (await output('pgrep', ['-P', String(pid)])).split('\n').filter(Boolean);
  const files = await output('lsof', ['-a', '-p', [pid, ...children].join(','), '-U', '-Fn']);
  return files.split('\n').find(line => line.startsWith('n/'))?.slice(1);
}

/** The pid of the Neovim this Pi's Rex pane belongs to, by `pi_nvim` (~/.config/rex/pi/nvim_remote.lua). */
export async function paneNvim(block: string): Promise<number | undefined> {
  const { stdout } = await run('rex', ['do', '-b', block, '--json', 'pi_nvim'], { timeout: 5000 });
  return (JSON.parse(stdout) as { pid?: number }).pid;
}

export default function (pi: ExtensionAPI) {
  // In a Neovim terminal nvim-remote attaches through $NVIM; this is for Pi in a Rex pane.
  const block = process.env.REX_BLOCK;
  if (!block || process.env.NVIM) return;
  // Not cached: a Neovim can start, stop or move its socket without changing pid.
  async function resolve() {
    const pid = await paneNvim(block!);
    return pid === undefined ? undefined : socketOf(pid);
  }
  // Sidekick can move the agent to another Neovim, so ask Rex again before every prompt.
  serve(pi, `rex:${block}`, resolve, { refresh: true });
}
