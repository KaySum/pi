import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Remote } from './api.ts';
import { attach } from './remote.ts';

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * Publish an attachment to the Neovim at `resolve()` on nvim-remote's contract (status, events,
 * `/nvim-remote`), for the extensions built on it. `key` names where Pi runs (the editor's socket,
 * say); a Pi started by one serving the same key stays out. `refresh` asks `resolve` again before
 * every prompt and follows the answer to another editor. Returns whether it serves.
 */
export function serve(pi: ExtensionAPI, key: string, resolve: () => string | undefined | Promise<string | undefined>,
  { refresh = false }: { refresh?: boolean } = {}): boolean {
  // Processes this Pi starts inherit its environment; a Pi among them is not where this one is.
  // The marker names the process, so /reload still attaches, and the key, so a Pi in a Neovim
  // started from here still does.
  const self = `${process.pid}:${key}`, owner = process.env.PI_NVIM_REMOTE;
  if (owner && owner !== self && owner.endsWith(`:${key}`)) return false;
  process.env.PI_NVIM_REMOTE = self;

  let handle: Remote | undefined;
  let context: ExtensionContext | undefined;
  let lastError: string | undefined;
  let ended = false;
  // Connecting and disconnecting run one at a time, in the order asked: overlapping, two
  // reconnects would leave an attachment nobody tracks, and a reconnect could outlive shutdown.
  let lifecycle: Promise<void> = Promise.resolve();
  function queue(work: () => Promise<void>) {
    const run = lifecycle.then(work);
    lifecycle = run.catch(() => {});
    return run;
  }

  const showStatus = () => context?.ui.setStatus('nvim-remote', handle ? 'nvim' : undefined);
  const warn = (text: string) => { if (context?.hasUI) context.ui.notify(text, 'warning'); };

  function unpublish() {
    const previous = handle;
    handle = undefined;
    if (!previous) return;
    showStatus();
    pi.events.emit('nvim-remote:stopped', previous.info);
    return previous;
  }

  // An extension's handler failing is its bug: say so, where it can be seen, and carry on.
  function reportHandlerError(error: unknown, source: string) {
    pi.events.emit('nvim-remote:error', { error, source });
    warn(`nvim-remote: a handler for ${source} failed: ${errorText(error)}`);
  }

  async function connect(cwd: string, socket?: string) {
    if (ended) return; // Asked for before shutdown, reached after it.
    try {
      socket ??= await resolve();
      // Nothing to attach to is not a failure (a Pi in a plain Rex pane): only /nvim-remote says so.
      if (!socket) { lastError = 'no Neovim found'; return; }
      const remote: Remote = Object.assign(await attach(socket, { cwd, onError: reportHandlerError }), { apiVersion: 1 as const });
      handle = remote;
      lastError = undefined;
      remote.onClose(() => {
        if (handle !== remote) return; // Closed on purpose.
        lastError = 'Neovim closed the connection';
        unpublish();
      });
      showStatus();
      pi.events.emit('nvim-remote:ready', remote);
    } catch (error) {
      lastError = errorText(error);
      warn(`nvim-remote: ${lastError}`);
    }
  }

  async function disconnect() {
    const errors = await unpublish()?.close() ?? [];
    if (errors.length) warn(`nvim-remote: cleanup failed in Neovim:\n${errors.join('\n')}`);
  }

  pi.events.on('nvim-remote:get', request => {
    (request as { reply?: (handle?: Remote) => void })?.reply?.(handle);
  });

  // Pi loads extensions afresh for every session (/new, /resume and /fork as well as
  // /reload), so this instance sees one start and one shutdown.
  pi.on('session_start', (_event, ctx) => {
    context = ctx;
    // Not awaited: Pi's startup should not wait for the editor.
    void queue(() => connect(ctx.cwd));
  });

  pi.on('session_shutdown', async () => {
    ended = true;
    await queue(disconnect);
    context = undefined;
  });

  if (refresh) pi.on('before_agent_start', async (_event, ctx) => {
    context = ctx;
    await queue(async () => {
      const socket = await Promise.resolve(resolve()).catch(() => undefined);
      // Nowhere to go (Neovim gone, say): keep what there is, which ends with the editor anyway.
      if (!socket || (handle && handle.info.socket === socket)) return;
      await disconnect();
      await connect(ctx.cwd, socket);
    });
  });

  pi.registerCommand('nvim-remote', {
    description: 'Show the Neovim this Pi controls; "reconnect" attaches again',
    handler: async (args, ctx) => {
      context = ctx;
      if (args.trim() === 'reconnect') await queue(async () => { await disconnect(); await connect(ctx.cwd); });
      else await lifecycle;
      ctx.ui.notify(handle
        ? `Neovim PID ${handle.info.pid}\nSocket: ${handle.info.socket}\nChannel: ${handle.channel}\nTerminal buffer: ${handle.info.terminal ?? 'not found'}`
        : `Not attached to Neovim${lastError ? `: ${lastError}` : ''}. Run /nvim-remote reconnect.`,
      handle ? 'info' : 'warning');
    },
  });
  return true;
}
