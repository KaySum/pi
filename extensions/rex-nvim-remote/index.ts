import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { connect } from '../nvim-remote/remote.ts';
import { serve } from '../nvim-remote/serve.ts';

const run = promisify(execFile);
// pgrep and lsof exit 1 when they find nothing; what they printed still counts.
const output = (cmd: string, args: string[]) => run(cmd, args, { timeout: 5000 }).catch(error => error).then(r => String(r.stdout ?? ''));

// Whether `socket` is the server of one of `pids`: a plugin's own socket, or another Neovim's, is not.
async function serves(socket: string, pids: string[]) {
  const signal = AbortSignal.timeout(1000);
  try {
    const rpc = await connect(socket, { signal });
    try { return pids.includes(String(await rpc.request('nvim_call_function', ['getpid', []], signal))); }
    finally { rpc.close(); }
  } catch { return false; }
}

const ESCAPES: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

/**
 * The paths an lsof name can stand for. lsof writes \ and \b \f \n \r \t with a backslash and other
 * bytes as \xNN, which decode exactly; but control characters as ^X, which a literal ^ makes
 * ambiguous, so both readings are given.
 */
export function lsofPaths(name: string): string[] {
  const path = name.replace(/\\(x[0-9a-fA-F]{2}|.)/g, (_, e: string) =>
    e.length === 3 ? String.fromCharCode(parseInt(e.slice(1), 16)) : ESCAPES[e] ?? e);
  return [...new Set([path, path.replace(/\^([@-_])/g, (_, c: string) => String.fromCharCode(c.charCodeAt(0) - 64))])];
}

/**
 * The socket the Neovim at `pid` listens on. Since 0.10 that pid is the TUI and its `--embed`
 * child is the server, so both are looked at.
 */
export async function socketOf(pid: number): Promise<string | undefined> {
  const pids = [String(pid), ...(await output('pgrep', ['-P', String(pid)])).split('\n').filter(Boolean)];
  const files = await output('lsof', ['-a', '-p', pids.join(','), '-U', '-Fn']);
  const paths = new Set(files.split('\n').filter(line => line.startsWith('n/')).flatMap(line => lsofPaths(line.slice(1))));
  // All at once, the first to answer wins: a socket that never answers costs nothing then.
  return Promise.any([...paths].map(async path => {
    if (await serves(path, pids)) return path;
    throw new Error(`${path} is not its server`);
  })).catch(() => undefined);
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
