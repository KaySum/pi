import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { serve } from '../nvim-remote/serve.ts';

const run = promisify(execFile);

/** The Neovim Rex opened (or last attached) this Pi's agent split from, by `agent_nvim`. */
export async function agentNvim(block: string): Promise<string | undefined> {
  const { stdout } = await run('rex', ['do', '-b', block, '--json', 'agent_nvim'], { timeout: 5000 });
  return (JSON.parse(stdout) as { socket?: string }).socket || undefined;
}

export default function (pi: ExtensionAPI) {
  // In a Neovim terminal nvim-remote attaches through $NVIM; this is for Rex agent splits.
  const block = process.env.REX_BLOCK;
  if (!block || process.env.NVIM) return;
  // Sidekick can move the agent to another Neovim, so ask Rex again before every prompt.
  serve(pi, `rex:${block}`, () => agentNvim(block), { refresh: true });
}
