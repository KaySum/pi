import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { useRemote, type Remote } from '../nvim-remote/api.ts';
import { errorText, module, registerRemoteTool, useCwd, withKit } from '../nvim-remote-kit/api.ts';
import {
  MODES, byRecency, empty, fileId, forget, moves, paths, rename, touch, tracked, type Limit, type Mode, type State,
} from './files.ts';

const MODULE = readFileSync(new URL('./harpoon.lua', import.meta.url), 'utf8');
const call = module('nvim_harpoon', MODULE);
// Of the session's entries, those with its state; of the agent's messages, those telling it of its pins.
const TYPE = 'nvim-harpoon';
const GROUPS = ['tracked', 'pinned', 'all'] as const;
const LIMITS = ['tracked', 'pinned'] as const;
const MAX_LIMIT = 100;
// Pi's files of a group sent to the editor, with no limit too: so many that one Pi's files the
// user has leave others to show.
const SENT = 200;

// :PiHarpoon and its siblings in Neovim, their arguments sent to Pi; gone with the attachment,
// unless another Pi attached since has them as its own.
const COMMAND = `local own = {
  PiHarpoon = function() remote.notify('nvim-harpoon:command', 'show', '') end,
  PiHarpoonClear = function(o) remote.notify('nvim-harpoon:command', 'clear', o.args) end,
  PiHarpoonMode = function(o) remote.notify('nvim-harpoon:command', 'mode', o.args) end,
  PiHarpoonLimit = function(o) remote.notify('nvim-harpoon:command', 'limit', o.args) end,
}
local words = function(list) return function() return list end end
vim.api.nvim_create_user_command('PiHarpoon', own.PiHarpoon, { desc = "Show Pi's files in your harpoon list" })
vim.api.nvim_create_user_command('PiHarpoonClear', own.PiHarpoonClear, {
  nargs = '?', desc = "Clear Pi's files from your harpoon list: tracked, pinned or all", complete = words(${JSON.stringify(GROUPS).replace('[', '{').replace(']', '}')}),
})
vim.api.nvim_create_user_command('PiHarpoonMode', own.PiHarpoonMode, {
  nargs = '?', desc = "Which files Pi tracks in your harpoon list: off, writes, reads or all (both)", complete = words(${JSON.stringify(MODES).replace('[', '{').replace(']', '}')}),
})
vim.api.nvim_create_user_command('PiHarpoonLimit', own.PiHarpoonLimit, {
  nargs = '*', desc = "How many of Pi's tracked or pinned files your harpoon list shows: tracked|pinned <n>|off",
  complete = function(_, line)
    return #vim.split(line, '%s+') > 2 and { 'off' } or { 'tracked', 'pinned' }
  end,
})
remote.on_detach(function()
  local commands = vim.api.nvim_get_commands({})
  for name, callback in pairs(own) do
    if commands[name] and commands[name].callback == callback then
      pcall(vim.api.nvim_del_user_command, name)
    end
  end
end)`;

type Config = { mode: Mode; trackedLimit: Limit; pinnedLimit: Limit; gapsBetweenGroups: boolean; skipEmptySlotsInNumbering: boolean };
type Slot = { value: string; path: string; group: 'user' | 'pinned' | 'tracked' | 'hole'; mine: boolean };
type Layout = { slots: Slot[]; pis: number; menu: boolean };

// Pi's agent directory, found as Pi's getAgentDir() finds it.
function agentDir() {
  const dir = process.env.PI_CODING_AGENT_DIR;
  if (!dir) return join(homedir(), '.pi', 'agent');
  return dir === '~' ? homedir() : dir.startsWith('~/') ? join(homedir(), dir.slice(2)) : dir;
}
export const configPath = () => join(agentDir(), 'nvim-harpoon.json');

const isMode = (value: unknown): value is Mode => MODES.includes(value as Mode);
const isLimit = (value: unknown): value is Limit => value === false
  || (Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_LIMIT);
const said = (limit: Limit) => limit === false ? 'off' : String(limit);

/** The defaults in nvim-harpoon.json, and what is wrong with it, if anything. */
export function readConfig(): { config: Config; problem?: string } {
  const config: Config = { mode: 'all', trackedLimit: 10, pinnedLimit: false, gapsBetweenGroups: false, skipEmptySlotsInNumbering: false };
  let text;
  try { text = readFileSync(configPath(), 'utf8'); } catch { return { config }; }
  try {
    const read = { ...config, ...JSON.parse(text) };
    const { mode, trackedLimit, pinnedLimit, gapsBetweenGroups, skipEmptySlotsInNumbering } = read;
    if (isMode(mode) && isLimit(trackedLimit) && isLimit(pinnedLimit)
      && typeof gapsBetweenGroups === 'boolean' && typeof skipEmptySlotsInNumbering === 'boolean') {
      return { config: { mode, trackedLimit, pinnedLimit, gapsBetweenGroups, skipEmptySlotsInNumbering } };
    }
  } catch {}
  return { config, problem: `${configPath()} must be JSON like ${JSON.stringify(config)}: mode one of ${MODES.join(', ')}; limits 0-${MAX_LIMIT}, or false for none; gapsBetweenGroups and skipEmptySlotsInNumbering true or false` };
}

/** A state saved in a session, if it is one. */
function restored(data: unknown): State | undefined {
  const saved = data as Partial<State> | undefined;
  const times = (value: unknown) => typeof value === 'object' && value !== null
    && Object.values(value).every(time => typeof time === 'number');
  if (!saved || !times(saved.reads) || !times(saved.writes) || !times(saved.pins)) return undefined;
  return {
    reads: { ...saved.reads }, writes: { ...saved.writes }, pins: { ...saved.pins },
    ...isMode(saved.mode) && { mode: saved.mode },
    ...isLimit(saved.trackedLimit) && { trackedLimit: saved.trackedLimit },
    ...isLimit(saved.pinnedLimit) && { pinnedLimit: saved.pinnedLimit },
  };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Everything nvim-harpoon registers; `parameters`, the tool's schema, from index.ts. */
export default function register(pi: ExtensionAPI, parameters: Parameters<ExtensionAPI['registerTool']>[0]['parameters']) {
  let { config, problem } = readConfig();
  let state = empty();
  // Each file's identity as last seen, so that one moved can be found where it went.
  const ids = new Map<string, { dev: number; ino: number }>();
  // Whether the state changed since it was saved in the session; what the agent is yet to be told.
  let unsaved = false;
  let facts: string[] = [];
  // Whether harpoon was there when last asked (undefined: not asked); the last failure to reach it.
  let harpoon: boolean | undefined;
  let failure: string | undefined;
  const cwd = useCwd(pi);
  const mode = () => state.mode ?? config.mode;
  const limits = () => ({ tracked: state.trackedLimit ?? config.trackedLimit, pinned: state.pinnedLimit ?? config.pinnedLimit });
  const file = (path: string) => relative(cwd(), path).startsWith('..') ? path : relative(cwd(), path);
  const files = (list: string[]) => list.map(file).join(', ');

  function changed() {
    unsaved = true;
    void push();
  }
  function save() {
    if (!unsaved) return;
    unsaved = false;
    pi.appendEntry(TYPE, state);
  }
  // The state of the session's branch, as last saved there.
  function restore(ctx: ExtensionContext) {
    ({ config, problem } = readConfig());
    if (problem) ctx.ui.notify(problem, 'warning');
    const saved = ctx.sessionManager.getBranch()
      .filter(entry => entry.type === 'custom' && entry.customType === TYPE).at(-1) as { data?: unknown } | undefined;
    state = restored(saved?.data) ?? empty();
    unsaved = false;
    facts = [];
    void push();
  }

  // Files gone from disk out of every set, those that `command` moved under their new names.
  function prune(command?: string) {
    const missing = [...paths(state)].filter(path => {
      const id = fileId(path);
      if (id) ids.set(path, id);
      return !id;
    });
    if (!missing.length) return false;
    if (command !== undefined) {
      for (const [from, to] of moves(missing, command, cwd(), ids)) {
        rename(state, from, to);
        ids.set(to, ids.get(from)!);
      }
    }
    forget(state, missing);
    for (const path of missing) ids.delete(path);
    return true;
  }

  // What this Pi gives the editor, sent in order: each send reads the state as it is then.
  let sending = Promise.resolve();
  function push() {
    sending = sending.then(async () => {
      const remote = nvim();
      if (!remote) return;
      if (prune()) unsaved = true;
      const given = {
        pinned: byRecency(state.pins).slice(0, SENT), tracked: tracked(state, mode()).slice(0, SENT),
        limits: limits(), gaps: config.gapsBetweenGroups, skip: config.skipEmptySlotsInNumbering,
      };
      try {
        const found = await call(remote, 'set', [given]);
        harpoon = found ?? harpoon;
        failure = undefined;
      } catch (error) { failure = errorText(error); }
    });
    return sending;
  }

  // The list as laid out now, once what this Pi gives is there.
  async function layout(remote: Remote): Promise<Layout | undefined> {
    await push();
    return (await call(remote, 'inspect')) ?? undefined;
  }

  const nvim = useRemote(pi, remote => {
    void remote.lua(COMMAND).catch(() => {});
    remote.on('nvim-harpoon:changed', ({ removed, taken }: { removed: string[]; taken: string[] }) => {
      const gone = removed.filter(path => path in state.pins), mine = taken.filter(path => path in state.pins);
      if (gone.length) facts.push(`the user removed ${files(gone)} from their harpoon list`);
      if (mine.length) facts.push(`the user added ${files(mine)} to their own part of the harpoon list: no longer Pi's pins`);
      forget(state, [...removed, ...taken]);
      unsaved = true;
    });
    // Fitted to where messages go: a longer one would stop the editor at "Press ENTER".
    const say = (said: string) => withKit(remote, 'kit.say(...)', [said]).catch(() => {});
    remote.on('nvim-harpoon:command', async (name: string, arg: string) => {
      try {
        if (name === 'show') {
          await remote.lua(`vim.notify(..., vim.log.levels.INFO, { title = 'Pi harpoon' })`, [await report(remote)]);
          return;
        }
        const [said] = act(name, arg.trim());
        await say(said);
      } catch (error) { await say(errorText(error)); }
    });
    void push();
  });

  // A change asked for by the user, by name, as /nvim-harpoon-<name> takes it: what it did, and
  // whether it went well.
  function act(name: string, arg: string): [string, boolean] {
    switch (name) {
      case 'mode':
        if (!arg) return [`Mode: ${mode()} (${MODES.join(', ')})`, true];
        if (!isMode(arg)) return [`Usage: mode ${MODES.join(' | ')}`, false];
        state.mode = arg;
        changed();
        save();
        return [`Mode: ${arg}${arg === 'off' ? ': nothing tracked or shown' : arg === 'writes' ? ': files Pi writes' : arg === 'reads' ? ': files Pi reads' : ': files Pi reads or writes'}`, true];
      case 'limit': {
        const now = limits();
        if (!arg) return [`Limits: tracked ${said(now.tracked)}, pinned ${said(now.pinned)}`, true];
        const [group, value = '', ...rest] = arg.split(/\s+/);
        const limit = value === 'off' ? false : /^\d+$/.test(value) ? Number(value) : NaN;
        if (!LIMITS.includes(group as typeof LIMITS[number]) || !isLimit(limit) || rest.length) {
          return [`Usage: limit [tracked | pinned] [0-${MAX_LIMIT} | off]`, false];
        }
        state[group === 'tracked' ? 'trackedLimit' : 'pinnedLimit'] = limit;
        changed();
        save();
        return [`Limit: ${group} ${said(limit)}`, true];
      }
      case 'clear': {
        const which = arg || 'all';
        if (!GROUPS.includes(which as typeof GROUPS[number])) return [`Usage: clear [${GROUPS.join(' | ')}]`, false];
        const pins = Object.keys(state.pins);
        if (which !== 'pinned') Object.assign(state, { reads: {}, writes: {} });
        if (which !== 'tracked') {
          state.pins = {};
          if (pins.length) facts.push(`the user cleared Pi's pins (${files(pins)}) from their harpoon list`);
        }
        changed();
        save();
        return [`Cleared ${which === 'all' ? "Pi's files" : `Pi's ${which} files`} from the harpoon list`, true];
      }
    }
    return [`No ${name}`, false];
  }

  // Everything there is to know, for debugging.
  async function report(remote = nvim()) {
    const time = (ms: number) => new Date(ms).toLocaleTimeString();
    const set = (name: string, times: Record<string, number>) => {
      const entries = byRecency(times);
      return [`${name} (${entries.length}):`, ...entries.map(({ path, time: at }) => `  ${file(path)}  ${time(at)}`)];
    };
    const lines = [
      `Mode: ${mode()}${state.mode ? ' (set in this session)' : ''} · limits: tracked ${said(limits().tracked)}${state.trackedLimit !== undefined ? ' (set in this session)' : ''}, pinned ${said(limits().pinned)}${state.pinnedLimit !== undefined ? ' (set in this session)' : ''}`,
      `Config: ${configPath()}${problem ? ` (${problem})` : ''}: mode ${config.mode}, trackedLimit ${said(config.trackedLimit)}, pinnedLimit ${said(config.pinnedLimit)}, gapsBetweenGroups ${config.gapsBetweenGroups}, skipEmptySlotsInNumbering ${config.skipEmptySlotsInNumbering}`,
      `Neovim: ${remote ? 'attached' : 'not attached'} · harpoon: ${harpoon === undefined ? 'not loaded yet' : harpoon ? 'found' : 'not found'}${failure ? ` · last error: ${failure}` : ''}`,
    ];
    if (remote) {
      const laid = await layout(remote);
      if (laid) {
        lines.push(`Harpoon list (${plural(laid.pis, 'Pi')} attached${laid.menu ? ', menu open: changes wait for it' : ''}):`);
        laid.slots.forEach((slot, i) => lines.push(`  ${i + 1}. ${slot.value || '(empty)'}  ${slot.group === 'user' ? 'yours'
          : slot.group === 'hole' ? '' : `${slot.group} by ${slot.mine ? 'this Pi' : 'another Pi'}`}`.trimEnd()));
        if (!laid.slots.length) lines.push('  (empty)');
      }
    }
    lines.push(...set('Pins', state.pins), ...set('Writes', state.writes), ...set('Reads', state.reads));
    return lines.join('\n');
  }

  pi.on('session_start', (_event, ctx) => restore(ctx));
  pi.on('session_tree', (_event, ctx) => restore(ctx));
  pi.on('session_shutdown', () => save());
  pi.on('agent_end', () => save());

  pi.on('tool_result', async (event, ctx) => {
    const path = (event.input as { path?: unknown })?.path;
    const touched = !event.isError && typeof path === 'string' && mode() !== 'off'
      && (['edit', 'write', 'read'] as string[]).includes(event.toolName)
      ? resolve(ctx.cwd, path.replace(/^~(?=\/|$)/, homedir())) : undefined;
    const command = event.toolName === 'bash' ? (event.input as { command?: unknown })?.command : undefined;
    let dirty = prune(typeof command === 'string' ? command : undefined);
    if (touched && fileId(touched)) {
      touch(event.toolName === 'read' ? state.reads : state.writes, touched);
      ids.set(touched, fileId(touched)!);
      dirty = true;
    }
    if (dirty) changed();
  });

  // What changed in the editor to the agent's pins, said once before it next thinks.
  const tell = () => {
    if (!facts.length) return undefined;
    const pins = Object.keys(state.pins);
    const text = `Pi's pins in the user's harpoon list changed: ${facts.join('; ')}. Pinned now: ${pins.length ? files(pins) : 'none'}.`;
    facts = [];
    return text;
  };
  pi.on('before_agent_start', async () => {
    await push();
    const text = tell();
    return text ? { message: { customType: TYPE, content: text, display: true } } : undefined;
  });
  pi.on('turn_end', event => {
    save();
    const text = event.toolResults.length ? tell() : undefined;
    return text ? { entries: [...event.entries, { type: 'custom_message', customType: TYPE, content: text, display: true }] } : undefined;
  });

  registerRemoteTool(pi, {
    name: 'nvim_harpoon',
    label: 'Harpoon pins',
    promptSnippet: "Pin files to the user's harpoon list in Neovim, for them to jump to",
    description: "Pin files to the harpoon list of the Neovim Pi runs beside, for the user to jump to: below the user's own items, above the files Pi tracks on its own (those it reads or writes, as the user chose). pin adds files, the newest pinned first; unpin removes them; list says what is pinned. A file already in the user's own part of the list is theirs, not pinned.",
    promptGuidelines: [
      "When the user asks where something is, pin the file with nvim_harpoon. Do not pin a file the user removed again unless asked.",
    ],
    executionMode: 'sequential',
    parameters,
    async execute(_id, raw, _signal, _onUpdate, ctx) {
      const params = raw as { action: 'pin' | 'unpin' | 'list'; files?: string[] };
      const remote = nvim();
      if (!remote) throw new Error('Pi is not attached to Neovim');
      const asked = [...new Set((params.files ?? []).map(path => resolve(ctx.cwd, path.replace(/^~(?=\/|$)/, homedir()))))];
      if (params.action !== 'list' && !asked.length) throw new Error(`${params.action} needs files`);
      const lines: string[] = [];
      if (params.action === 'pin') {
        const missing = asked.filter(path => !fileId(path)), found = asked.filter(path => fileId(path));
        // The first asked, newest: on top.
        for (const path of found.toReversed()) touch(state.pins, path);
        unsaved = true;
        const laid = await layout(remote);
        if (laid === undefined) throw new Error(harpoon === false ? 'harpoon is not installed in Neovim' : failure ?? 'harpoon is not in use');
        const yours = new Set(laid.slots.filter(slot => slot.group === 'user').map(slot => slot.path));
        const theirs = found.filter(path => yours.has(path));
        for (const path of theirs) delete state.pins[path];
        changed();
        const pinned = found.filter(path => !yours.has(path));
        if (pinned.length) lines.push(`Pinned ${files(pinned)}`);
        if (theirs.length) lines.push(`Already in the user's own list, so not pinned: ${files(theirs)}`);
        if (missing.length) lines.push(`No such file: ${files(missing)}`);
      } else if (params.action === 'unpin') {
        const was = asked.filter(path => path in state.pins);
        for (const path of was) delete state.pins[path];
        changed();
        if (was.length) lines.push(`Unpinned ${files(was)}`);
        const not = asked.filter(path => !was.includes(path));
        if (not.length) lines.push(`Not pinned: ${files(not)}`);
      }
      const pins = byRecency(state.pins).map(entry => entry.path);
      lines.push(`Pinned now: ${pins.length ? files(pins) : 'none'}`);
      return { content: [{ type: 'text', text: lines.join('\n') }], details: {} };
    },
  });

  const command = (name: string, description: string, completions: readonly string[] = []) =>
    pi.registerCommand(`nvim-harpoon-${name}`, {
      description,
      getArgumentCompletions: prefix => completions.filter(word => word.startsWith(prefix.trim())).map(word => ({ value: word, label: word })),
      handler: async (args, ctx) => {
        const [said, ok] = act(name, args.trim());
        ctx.ui.notify(said, ok ? 'info' : 'warning');
      },
    });
  command('mode', `Which files Pi tracks in your harpoon list: ${MODES.join(', ')}`, MODES);
  command('limit', `How many of Pi's tracked or pinned files your harpoon list shows: tracked|pinned 0-${MAX_LIMIT}|off`,
    LIMITS.flatMap(group => [group, `${group} off`]));
  command('clear', "Clear Pi's files from your harpoon list: tracked, pinned or all (default)", GROUPS);
  pi.registerCommand('nvim-harpoon', {
    description: "Show Pi's files in your harpoon list, and why: mode, limits, sets, the list by group",
    handler: async (_args, ctx) => {
      try { ctx.ui.notify(await report(), 'info'); } catch (error) { ctx.ui.notify(errorText(error), 'warning'); }
    },
  });
}
