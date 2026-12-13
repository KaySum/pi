import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { useRemote, type Remote } from '../nvim-remote/api.ts';
import { errorText, module, registerRemoteTool, useCwd, withKit } from '../nvim-remote-kit/api.ts';
import {
  KEEP, MODES, after, byRecency, empty, forget, isFile, listable, paths, pin, pinned, touch, tracked, type Limit, type Mode, type Settings, type State, type Times,
} from './files.ts';

const SOURCE = readFileSync(new URL('./harpoon.lua', import.meta.url), 'utf8');
// Stamped with its version, so that Neovim replaces the code of another (a Pi reloaded with changes).
const MODULE = `local VERSION = ${JSON.stringify(createHash('sha256').update(SOURCE).digest('hex').slice(0, 16))}\n${SOURCE}`;
const call = module('nvim_harpoon', MODULE);
// Of the session's entries, those with its state; of the agent's messages, those telling it of its pins.
const TYPE = 'nvim-harpoon';
const STATUS = 'nvim-harpoon';
const GROUPS = ['tracked', 'pinned', 'all'] as const;
const MAX_LIMIT = KEEP;
// How long after a send the editor did not take to send again: a busy editor may never have got it.
const RETRY_MS = 2000;
// A save (renaming the file to a backup first) or a checkout rewrites a file by removing it, so one
// look can miss a file that is there. A missing file is hidden once still missing RECHECK_MS after
// it was first, looked at every RECHECK_MS while hidden, and forgotten once still missing GONE_MS after.
const RECHECK_MS = 150;
const GONE_MS = 1000;
// How often, at most, Pi looks for its files on disk: a burst of tool results needs one look, and
// one more after it, for what changed during it.
const LOOK_MS = 50;
// How long a prompt or a command waits for the editor to take Pi's files: one blocked (`:!make`,
// say) would hold it up till the send times out, for nothing; the send goes on.
const EDITOR_WAIT_MS = 1000;

// Each setting: whether a value (as JSON has it) is one, the value written in a command, how it
// is shown, the words to complete, and what it takes.
type Spec<T> = { is(value: unknown): value is T; parse(text: string): T | undefined; show(value: T): string; words: string[]; takes: string };
const isLimit = (value: unknown): value is Limit => value === false
  || (Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_LIMIT);
const limit: Spec<Limit> = {
  is: isLimit,
  parse: text => text === 'off' ? false : /^\d+$/.test(text) && isLimit(Number(text)) ? Number(text) : undefined,
  show: value => value === false ? 'off' : String(value),
  words: ['off'], takes: `0-${MAX_LIMIT}, or off (false in the config) for none`,
};
const flag: Spec<boolean> = {
  is: (value): value is boolean => typeof value === 'boolean',
  parse: text => text === 'true' ? true : text === 'false' ? false : undefined,
  show: String, words: ['true', 'false'], takes: 'true or false',
};
const SETTINGS: { [K in keyof Settings]: Spec<Settings[K]> } = {
  mode: {
    is: (value): value is Mode => MODES.includes(value as Mode), parse: text => MODES.find(mode => mode === text),
    show: String, words: [...MODES], takes: MODES.join(', '),
  },
  trackedLimit: limit, pinnedLimit: limit, separatorsBetweenGroups: flag,
};
const NAMES = Object.keys(SETTINGS) as (keyof Settings)[];
const DEFAULTS: Settings = { mode: 'all', trackedLimit: 10, pinnedLimit: 10, separatorsBetweenGroups: false };
const isName = (name: string): name is keyof Settings => Object.hasOwn(SETTINGS, name);
const show = <K extends keyof Settings>(name: K, value: Settings[K]) => SETTINGS[name].show(value);
/** Those of `values` that are settings' values, by name; and what is wrong with the others. */
function settings(values: Record<string, unknown>) {
  const valid: Partial<Settings> = {}, wrong: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    if (!isName(name)) wrong.push(`no setting ${name}`);
    else if (!SETTINGS[name].is(value)) wrong.push(`${name} takes ${SETTINGS[name].takes}`);
    else Object.assign(valid, { [name]: value });
  }
  return { valid, wrong };
}

// :PiHarpoon and its siblings in Neovim, their arguments sent to Pi; gone with the attachment,
// unless another Pi attached since has them as its own.
const COMMAND = `local own = {
  PiHarpoon = function() remote.notify('nvim-harpoon:command', 'show', '') end,
  PiHarpoonClear = function(o) remote.notify('nvim-harpoon:command', 'clear', o.args) end,
  PiHarpoonMode = function(o) remote.notify('nvim-harpoon:command', 'mode', o.args) end,
  PiHarpoonLimit = function(o) remote.notify('nvim-harpoon:command', 'limit', o.args) end,
  PiHarpoonConfig = function(o) remote.notify('nvim-harpoon:command', 'config', o.args) end,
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
local settings = vim.json.decode(${JSON.stringify(JSON.stringify(Object.fromEntries(Object.entries(SETTINGS).map(([name, spec]) => [name, [...spec.words, 'reset']]))))})
vim.api.nvim_create_user_command('PiHarpoonConfig', own.PiHarpoonConfig, {
  nargs = '*', desc = "Change a setting in nvim-harpoon.json, applied at once, or show them: <setting> <value>|reset",
  complete = function(_, line)
    local name = #vim.split(line, '%s+') > 2 and vim.split(line, '%s+')[2]
    return name and settings[name] or vim.tbl_keys(settings)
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

type Slot = { value: string; path: string; group: 'user' | 'pinned' | 'tracked' | 'hole'; mine: boolean };
type Layout = { slots: Slot[]; pis: number; menu: boolean };

// Pi's agent directory, found as Pi's getAgentDir() finds it.
function agentDir() {
  const dir = process.env.PI_CODING_AGENT_DIR;
  if (!dir) return join(homedir(), '.pi', 'agent');
  return dir === '~' ? homedir() : dir.startsWith('~/') ? join(homedir(), dir.slice(2)) : dir;
}
export const configPath = () => join(agentDir(), 'nvim-harpoon.json');
// Its text, without a byte-order mark: some editors write one, and JSON.parse takes none.
const configText = () => readFileSync(configPath(), 'utf8').replace(/^\uFEFF/, '');

/** The settings in nvim-harpoon.json, the defaults for those it lacks or gets wrong; and what is wrong with it. */
export function readConfig(): { config: Settings; problem?: string } {
  let text;
  try { text = configText(); } catch { return { config: DEFAULTS }; }
  let json: unknown;
  try { json = JSON.parse(text); } catch {}
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    return { config: DEFAULTS, problem: `${configPath()} must be a JSON object, like ${JSON.stringify(DEFAULTS)}` };
  }
  const { valid, wrong } = settings(json as Record<string, unknown>);
  return { config: { ...DEFAULTS, ...valid }, ...wrong.length && { problem: `${configPath()}: ${wrong.join('; ')}` } };
}

// A path the agent gave, from `cwd`, `~` its home.
const located = (cwd: string, path: string) => resolve(cwd, path.replace(/^~(?=\/|$)/, homedir()));

/** A state saved in a session, if it is one: only its absolute paths, as Pi saves them. Times past
 * what a Date can hold are given again after all others, in their order: past them, stamps one apart
 * would soon be the same number. */
function restored(data: unknown): State | undefined {
  const saved = data as Partial<State> | undefined;
  const times = (value: unknown) => typeof value === 'object' && value !== null
    && Object.values(value).every(time => typeof time === 'number');
  if (!saved || !times(saved.reads) || !times(saved.writes) || !times(saved.pins)) return undefined;
  const sets = [saved.reads!, saved.writes!, saved.pins!];
  let newest = Date.now();
  const over = new Set<number>();
  for (const times of sets) for (const time of Object.values(times)) {
    if (time > 8.64e15) over.add(time);
    else newest = Math.max(newest, time);
  }
  const given = new Map([...over].sort((a, b) => a - b).map((time, i) => [time, newest + i + 1]));
  const [reads, writes, pins] = sets.map(times => Object.fromEntries(Object.entries(times)
    .filter(([path]) => isAbsolute(path)).map(([path, time]) => [path, given.get(time) ?? time])));
  const changed = typeof saved.settings === 'object' && saved.settings !== null ? settings(saved.settings).valid : {};
  const lines = Object.fromEntries(Object.entries(saved.lines ?? {}).filter(([path, line]) => path in pins && Number.isInteger(line) && line > 0));
  return { settings: changed, reads, writes, pins, lines };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Everything nvim-harpoon registers; `parameters`, the tool's schema, from index.ts. */
export default function register(pi: ExtensionAPI, parameters: Parameters<ExtensionAPI['registerTool']>[0]['parameters']) {
  let { config, problem } = readConfig();
  let state = empty();
  // Whether the state changed since it was saved in the session; what the agent is yet to be told.
  let unsaved = false;
  let facts: string[] = [];
  // Whether harpoon was there when last asked (undefined: not asked); the last failure to reach it.
  let harpoon: boolean | undefined;
  let failure: string | undefined;
  // Restores made, and the number when the editor last took a send: a restored state replaces what
  // the user removed from this Pi before, there too.
  let restores = 0, restoresSent = 0;
  // Whether restored pins are yet to be checked against the user's own part of the list.
  let ownedUnchecked = false;
  // The session's UI, for the status: `harpoon:<mode>` while Pi is attached.
  let ui: ExtensionContext['ui'] | undefined;
  const cwd = useCwd(pi);
  const current = (): Settings => ({ ...config, ...state.settings });
  const mode = () => current().mode;
  // A file as said: from the directory if under it; quoted if it has a newline, to stay one item.
  const file = (path: string) => {
    const said = relative(cwd(), path).startsWith('..') ? path : relative(cwd(), path);
    return listable(said) ? said : JSON.stringify(said);
  };
  const files = (list: string[]) => list.map(file).join(', ');
  // Pins, as said: each with its line, if it has one.
  const pinsSaid = (list: string[]) => list.map(path => path in state.lines ? `${file(path)}:${state.lines[path]}` : file(path)).join(', ');

  function changed() {
    unsaved = true;
    void push();
  }
  function save() {
    if (!unsaved) return;
    unsaved = false;
    // A copy: Pi keeps what it is given, and the state changes on. With what is yet to be told, for
    // the session to tell it if it ends first.
    pi.appendEntry(TYPE, structuredClone(facts.length ? { ...state, facts } : state));
  }
  // The state of the session's branch, as last saved there.
  function restore(ctx: ExtensionContext) {
    ui = ctx.ui;
    ({ config, problem } = readConfig());
    if (problem) ctx.ui.notify(problem, 'warning');
    const branch = ctx.sessionManager.getBranch();
    const at = branch.findLastIndex(entry => entry.type === 'custom' && entry.customType === TYPE);
    const saved = branch[at] as { data?: unknown } | undefined;
    // Facts saved untold, unless told since: a Pi killed before it saved again leaves both.
    const told = branch.slice(at + 1).some(entry => entry.type === 'custom_message' && entry.customType === TYPE);
    state = restored(saved?.data) ?? empty();
    restores++;
    after(state);
    unsaved = false;
    const untold = (saved?.data as { facts?: unknown } | undefined)?.facts;
    facts = Array.isArray(untold) && !told ? untold.filter(fact => typeof fact === 'string') : [];
    ownedUnchecked = true;
    void push();
  }

  // Restored pins of files in the user's own part of the list go, as pinning one would not pin it.
  // Checked once the editor answers: until then, again after each send it takes.
  async function yieldOwned(remote: Remote) {
    if (!Object.keys(state.pins).length) {
      ownedUnchecked = false;
      return;
    }
    const session = state;
    const laid = await call(remote, 'inspect').catch(() => undefined) as Layout | false | undefined;
    if (laid === undefined || state !== session) return;
    ownedUnchecked = false;
    if (!laid) return;
    const yours = laid.slots.filter(slot => slot.group === 'user' && slot.path in state.pins).map(slot => slot.path);
    if (!yours.length) return;
    for (const path of yours) { delete state.pins[path]; delete state.lines[path]; }
    facts.push(`${files(yours)} ${yours.length > 1 ? 'are' : 'is'} in the user's own part of the harpoon list: no longer Pi's pins`);
    changed();
  }

  // Files missing from disk, by when first found so; those hidden, missing still at a later look; all
  // forgotten once gone (deleted, or moved: a moved file is not followed). Any harpoon cannot list
  // is forgotten at once.
  let missing = new Map<string, number>(), hidden = new Set<string>();
  let recheck: ReturnType<typeof setTimeout> | undefined, lookAgain: ReturnType<typeof setTimeout> | undefined;
  let looked = -Infinity;
  // Whether what Pi shows changed: a file forgotten, hidden, or back.
  function prune() {
    // A clock that runs on as timers do: the system's may be stepped back or forward.
    const now = performance.now();
    if (now - looked < LOOK_MS) {
      lookAgain ??= setTimeout(() => { lookAgain = undefined; if (prune()) changed(); }, looked + LOOK_MS - now).unref();
      return false;
    }
    looked = now;
    const gone: string[] = [], still = new Map<string, number>();
    for (const path of paths(state)) {
      if (!listable(path)) gone.push(path);
      else if (!isFile(path)) {
        const since = missing.get(path) ?? now;
        if (now - since >= GONE_MS) gone.push(path);
        else still.set(path, since);
      }
    }
    const hide = new Set([...still].filter(([, since]) => now - since >= RECHECK_MS).map(([path]) => path));
    const altered = gone.length > 0 || hide.size !== hidden.size || [...hide].some(path => !hidden.has(path));
    missing = still;
    hidden = hide;
    forget(state, gone);
    clearTimeout(recheck);
    if (still.size) {
      // Soon after a file is first missed, to hide it if a save is not why; then often, to show it
      // again soon if it is back, till it would be gone.
      const next = (since: number) => now - since < RECHECK_MS ? since + RECHECK_MS : Math.min(now + RECHECK_MS, since + GONE_MS);
      const due = [...still.values()].reduce((first, since) => Math.min(first, next(since)), Infinity);
      // Looked at here, not in a send: one waiting on a busy editor would hold it up.
      recheck = setTimeout(() => { if (prune()) changed(); }, due - now).unref();
    }
    return altered;
  }
  // The state as shown: without the files hidden.
  const present = (times: Times) => Object.fromEntries(Object.entries(times).filter(([path]) => !hidden.has(path)));
  const visible = (): State => hidden.size ? { ...state, reads: present(state.reads), writes: present(state.writes), pins: present(state.pins) } : state;

  // What this Pi gives the editor, sent in order: each send reads the state as it is then, so a
  // change made while one waits to start goes with that one. Each resolves to why it failed, if it did.
  let sending: Promise<string | undefined> = Promise.resolve(undefined);
  let waiting: Promise<string | undefined> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  // Once the session is shut down, Pi retires this instance: reaching Pi then throws, and ends it.
  let closed = false;
  function push() {
    if (waiting) return waiting;
    waiting = sending = sending.then(async () => {
      waiting = undefined;
      if (closed) return undefined;
      const remote = nvim();
      ui?.setStatus(STATUS, remote ? `harpoon:${mode()}` : undefined);
      if (!remote) return undefined;
      if (prune()) unsaved = true;
      const now = current(), restore = restores, seen = visible();
      const body = {
        pinned: pinned(seen), tracked: tracked(seen, now.mode).slice(0, KEEP),
        limits: { tracked: now.trackedLimit, pinned: now.pinnedLimit },
        separators: now.separatorsBetweenGroups,
      };
      // With a digest of it, so that the editor need not lay out again what it has.
      const key = createHash('sha1').update(JSON.stringify(body)).digest('base64');
      const given = { ...body, key, restored: restore !== restoresSent };
      try {
        const found = await call(remote, 'set', [given]);
        harpoon = found ?? harpoon;
        failure = undefined;
        restoresSent = restore;
      } catch (error) { failure = errorText(error); }
      if (closed) return failure;
      if (failure) retry ??= setTimeout(() => { retry = undefined; void push(); }, RETRY_MS).unref();
      else if (ownedUnchecked) await yieldOwned(remote);
      return failure;
    });
    return sending;
  }

  // Send a change the tool or a command says it made, once more if the editor did not take it: why
  // it still did not, if so, for them to say, rather than a change that is not there.
  async function commit() {
    unsaved = true;
    return await push() && await push();
  }
  // For a command: commit, or, past EDITOR_WAIT_MS, why not yet, the send going on.
  const committed = () => Promise.race([commit(), delay(EDITOR_WAIT_MS, `it has not answered within ${EDITOR_WAIT_MS} ms`, { ref: false })]);
  // What is said of a change the editor did not take (`unsent`, why), and what it does `then`.
  const unsentSaid = (unsent: string | undefined, then: string) =>
    unsent ? ` for Pi, but the editor's list could not be updated (${unsent}): ${then}` : '';
  // The same said short, of `what`, for where little fits: the editor's message line.
  const unsentShort = (unsent: string | undefined, what: string) =>
    unsent ? `${what}: the editor's list could not be updated (${unsent})` : undefined;

  // The list as laid out now, once what this Pi gives is there.
  // `promise`, unless `signal` aborts first: then no longer waited for, failing with `said`. What was
  // asked of the editor may still finish there.
  function unlessAborted<T>(signal: AbortSignal | undefined, promise: Promise<T>, said: () => string) {
    if (!signal) return promise;
    return new Promise<T>((resolve, reject) => {
      const stop = () => reject(new Error(said()));
      if (signal.aborted) return stop();
      signal.addEventListener('abort', stop, { once: true });
      promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    });
  }

  async function layout(remote: Remote): Promise<Layout | undefined> {
    await push();
    const laid = await call(remote, 'inspect');
    harpoon = laid !== false;
    return laid || undefined;
  }

  const nvim = useRemote(pi, remote => {
    void remote.lua(COMMAND).catch(() => {});
    remote.on('nvim-harpoon:changed', ({ removed, taken }: { removed: string[]; taken: string[] }) => {
      const gone = removed.filter(path => path in state.pins), mine = taken.filter(path => path in state.pins);
      if (gone.length) facts.push(`the user removed ${files(gone)} from their harpoon list`);
      if (mine.length) facts.push(`the user added ${files(mine)} to their own part of the harpoon list: no longer Pi's pins`);
      forget(state, [...removed, ...taken]);
      changed();
      // Saved at once, with what is yet to be told: what the user did must outlast a crash before Pi
      // next works. Once shut down, the last save is already made, or to come.
      if (!closed) save();
    });
    // Fitted to where messages go: a longer one would stop the editor at "Press ENTER". The short
    // form, if any, when the whole does not fit; a warning if it did not go well.
    const say = (texts: (string | undefined)[], ok = true) =>
      withKit(remote, 'local texts, ok = ...; kit.say(texts, not ok and vim.log.levels.WARN or nil)', [texts.filter(Boolean), ok]).catch(() => {});
    remote.on('nvim-harpoon:command', async (name: string, arg: string) => {
      try {
        if (name === 'show') {
          await remote.lua(`vim.notify(..., vim.log.levels.INFO, { title = 'Pi harpoon' })`, [await report(remote)]);
          return;
        }
        const [said, ok, short] = await act(name, arg.trim());
        await say([said, short], ok);
      } catch (error) { await say([errorText(error)], false); }
    });
    ownedUnchecked = true;
    void push();
  });
  pi.events.on('nvim-remote:stopped', () => ui?.setStatus(STATUS, undefined));

  // What a command says, whether it went well, and, if the editor did not take it, that said short.
  type Said = [string, boolean, string?];
  // A setting as it is now, and whether this session changed it.
  const shown = (name: keyof Settings) =>
    `${name} ${show(name, current()[name])}${name in state.settings ? ' (this session)' : ''}`;
  // Change a setting from a value as written, or `reset` it: in the config file (the default
  // then), applied at once over any change of this session's; or for this session only (the
  // config's then). Without a value, say it; with nothing, say them all.
  async function set(arg: string, where: 'config' | 'session', usage: string): Promise<Said> {
    const [name = '', value, ...rest] = arg.split(/\s+/).filter(Boolean);
    if (!name) return [`Settings: ${NAMES.map(shown).join(', ')}`, true];
    if (!isName(name) || rest.length) return [`Usage: ${usage}`, false];
    if (value === undefined) return [`${shown(name)}: ${SETTINGS[name].takes}`, true];
    const parsed = value === 'reset' ? undefined : SETTINGS[name].parse(value);
    if (value !== 'reset' && parsed === undefined) return [`${name} takes ${SETTINGS[name].takes}`, false];
    if (where === 'config') {
      let json: Record<string, unknown> = {};
      try { json = JSON.parse(configText()); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return [`${configPath()} is not JSON to change: fix it first`, false];
      }
      if (typeof json !== 'object' || json === null || Array.isArray(json)) return [`${configPath()} is not a JSON object to change: fix it first`, false];
      if (parsed === undefined) delete json[name];
      else json[name] = parsed;
      writeFileSync(configPath(), `${JSON.stringify(json, null, 2)}\n`);
      ({ config, problem } = readConfig());
      delete state.settings[name];
    } else if (parsed === undefined) delete state.settings[name];
    else Object.assign(state.settings, { [name]: parsed });
    const unsent = await committed();
    save();
    return [`${shown(name)}${where === 'config' ? `, in ${configPath()}` : ''}${unsentSaid(unsent, 'it changes once it can')}`, !unsent,
      unsentShort(unsent, `${name} ${show(name, current()[name])}`)];
  }

  // A change asked for by the user, by name, as /nvim-harpoon-<name> takes it: what it did, and
  // whether it went well, the editor's list updated too.
  async function act(name: string, arg: string): Promise<Said> {
    switch (name) {
      case 'config':
        return set(arg, 'config', `config [${NAMES.join(' | ')}] [value | reset]`);
      case 'mode':
        return set(`mode ${arg}`, 'session', `mode [${MODES.join(' | ')}]`);
      case 'limit': {
        if (!arg) return [`${shown('trackedLimit')}, ${shown('pinnedLimit')}`, true];
        const [group = '', ...value] = arg.split(/\s+/);
        if (group !== 'tracked' && group !== 'pinned' || !value.length) return [`Usage: limit [tracked | pinned] [0-${MAX_LIMIT} | off]`, false];
        return set(`${group}Limit ${value.join(' ')}`, 'session', `limit [tracked | pinned] [0-${MAX_LIMIT} | off]`);
      }
      case 'clear': {
        const which = arg || 'all';
        if (!GROUPS.includes(which as typeof GROUPS[number])) return [`Usage: clear [${GROUPS.join(' | ')}]`, false];
        const pins = Object.keys(visible().pins);
        if (which !== 'pinned') Object.assign(state, { reads: {}, writes: {} });
        if (which !== 'tracked') {
          Object.assign(state, { pins: {}, lines: {} });
          if (pins.length) facts.push(`the user cleared Pi's pins (${files(pins)}) from their harpoon list`);
        }
        const unsent = await committed();
        save();
        const cleared = `Cleared ${which === 'all' ? "Pi's files" : `Pi's ${which} files`}`;
        return [`${cleared} from the harpoon list${unsentSaid(unsent, 'they go from it once it can')}`, !unsent, unsentShort(unsent, cleared)];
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
      `Settings: ${NAMES.map(shown).join(', ')}`,
      `Config: ${configPath()}${problem ? ` (${problem})` : ''}`,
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
    const seen = visible();
    lines.push(`Pins (${pinned(seen).length}):`, ...pinned(seen).map(({ path, time: at, line }) => `  ${file(path)}${line ? `:${line}` : ''}  ${time(at)}`));
    lines.push(...set('Writes', seen.writes), ...set('Reads', seen.reads));
    return lines.join('\n');
  }

  pi.on('session_start', (_event, ctx) => restore(ctx));
  pi.on('session_tree', (_event, ctx) => restore(ctx));
  pi.on('session_shutdown', async () => {
    // A change of the user's with no event (harpoon's clear()) is seen only by a layout: one now, so
    // that what it tells is saved, for the session continued or reloaded to tell.
    const remote = paths(state).size ? nvim() : undefined;
    if (remote && !closed) await Promise.race([call(remote, 'inspect').catch(() => {}), delay(EDITOR_WAIT_MS, undefined, { ref: false })]);
    closed = true;
    clearTimeout(retry);
    clearTimeout(recheck);
    clearTimeout(lookAgain);
    save();
  });
  // Whether a prompt is on its way in, saved for as it started.
  let prompting = false;
  pi.on('agent_end', () => {
    prompting = false;
    save();
  });
  // Saved before each answer is, and before each message the user sends while Pi works (steering, a
  // follow-up), as Pi saves a message after this: a point of the session (/tree, a fork) then has the
  // files as they were at it, the user's changes since the last save included.
  pi.on('message_end', event => {
    if (event.message.role === 'user' && prompting) prompting = false;
    else if (event.message.role === 'assistant' || event.message.role === 'user') save();
  });
  // So too before the user's own shell command (`!`) and a compaction, which Pi adds with no message.
  pi.on('user_bash', () => {
    save();
    return undefined;
  });
  pi.on('session_before_compact', () => {
    save();
    return undefined;
  });

  pi.on('tool_result', async (event, ctx) => {
    const path = (event.input as { path?: unknown })?.path;
    const touched = !event.isError && typeof path === 'string' && mode() !== 'off'
      && (['edit', 'write', 'read'] as string[]).includes(event.toolName)
      ? located(ctx.cwd, path) : undefined;
    let dirty = prune();
    if (touched && listable(touched) && isFile(touched)) {
      touch(event.toolName === 'read' ? state.reads : state.writes, touched);
      dirty = true;
    }
    if (dirty) changed();
  });

  // What changed in the editor to the agent's pins, said once before it next thinks.
  const tell = () => {
    if (!facts.length) return undefined;
    const pins = Object.keys(visible().pins);
    const text = `Pi's pins in the user's harpoon list changed: ${facts.join('; ')}. Pinned now: ${pins.length ? pinsSaid(pins) : 'none'}.`;
    facts = [];
    // Saved again without them, if they were saved.
    unsaved = true;
    return text;
  };
  pi.on('before_agent_start', async () => {
    await Promise.race([push(), delay(EDITOR_WAIT_MS, undefined, { ref: false })]);
    // Saved before the prompt is, with what is yet to be told: the point before it (a fork from it,
    // or editing and resending it) then has the files as they were, and tells what it was not told.
    save();
    prompting = true;
    const text = tell();
    return text ? { message: { customType: TYPE, content: text, display: true } } : undefined;
  });
  // At every turn's end, not only after tool calls: a queued message, or a retry after a provider
  // error, has the model think again with no prompt, so no before_agent_start.
  // Saved first, with what is yet to be told, as before a prompt: going back to the telling (/tree)
  // then tells it, as that branch was not told.
  pi.on('turn_end', event => {
    save();
    const text = tell();
    return text ? { entries: [...event.entries, { type: 'custom_message', customType: TYPE, content: text, display: true }] } : undefined;
  });

  registerRemoteTool(pi, {
    name: 'nvim_harpoon',
    label: 'Neovim harpoon',
    promptSnippet: "Pin files to the user's harpoon list in Neovim, for them to jump to",
    description: "Pin files to the harpoon list of the Neovim Pi runs beside, for the user to jump to: below the user's own items, above the files Pi tracks on its own (those it reads or writes, as the user chose). pin adds files, the newest pinned first, each at a line if given: the user's first jump to it puts their cursor there. unpin removes them; list says what is pinned. A file already in the user's own part of the list is theirs, not pinned.",
    promptGuidelines: [
      "When the user asks where something is, pin the file with nvim_harpoon, at its line if it is in one place. Do not pin a file the user removed again unless asked.",
    ],
    executionMode: 'sequential',
    parameters,
    async execute(_id, raw, signal, _onUpdate, ctx) {
      // The session's state: one switched to while the editor is waited for is not this call's.
      const session = state;
      const params = raw as { action: 'pin' | 'unpin' | 'list'; files?: (string | { file: string; line?: number })[] };
      const remote = nvim();
      if (!remote) throw new Error('Pi is not attached to Neovim');
      // Each file once, the line given last for it.
      const at = new Map<string, number | undefined>();
      for (const spec of params.files ?? []) {
        const { file: path, line } = typeof spec === 'string' ? { file: spec, line: undefined } : spec;
        at.set(located(ctx.cwd, path), line);
      }
      const asked = [...at.keys()];
      if (params.action !== 'list' && !asked.length) throw new Error(`${params.action} needs files`);
      const lines: string[] = [];
      if (params.action === 'pin') {
        const unlistable = asked.filter(path => !listable(path)), listed = asked.filter(listable);
        // A file missed is looked at once more, a moment later: a save may have had it away.
        const there = await Promise.all(listed.map(async path => isFile(path) || (await delay(RECHECK_MS), isFile(path))));
        const missing = listed.filter((_, i) => !there[i]), found = listed.filter((_, i) => there[i]);
        // The user's own first: pinning one would only take the place of another pin.
        const laid = await unlessAborted(signal, layout(remote), () => 'Cancelled: nothing was pinned');
        if (state !== session) throw new Error('The session changed while pinning: nothing was pinned');
        if (laid === undefined) throw new Error(harpoon === false ? 'harpoon is not installed in Neovim' : failure ?? 'harpoon is not in use');
        const yours = new Set(laid.slots.filter(slot => slot.group === 'user').map(slot => slot.path));
        const theirs = found.filter(path => yours.has(path)), done = found.filter(path => !yours.has(path));
        // The first asked, newest: on top.
        for (const path of done.toReversed()) pin(state, path, at.get(path));
        const unsent = done.length
          ? await unlessAborted(signal, commit(), () => `Cancelled while the editor was updated: pinned ${pinsSaid(done)} for Pi, shown once it can`)
          : undefined;
        if (done.length) lines.push(`Pinned ${pinsSaid(done)}${unsentSaid(unsent, 'it shows them once it can')}`);
        if (theirs.length) lines.push(`Already in the user's own list, so not pinned: ${files(theirs)}`);
        if (missing.length) lines.push(`No such file: ${files(missing)}`);
        if (unlistable.length) lines.push(`Not pinned, as harpoon cannot list a name with a newline: ${files(unlistable)}`);
      } else if (params.action === 'unpin') {
        const was = asked.filter(path => path in state.pins);
        for (const path of was) { delete state.pins[path]; delete state.lines[path]; }
        const unsent = was.length
          ? await unlessAborted(signal, commit(), () => `Cancelled while the editor was updated: unpinned ${files(was)} for Pi, gone from it once it can`)
          : undefined;
        if (was.length) lines.push(`Unpinned ${files(was)}${unsentSaid(unsent, 'they go from it once it can')}`);
        const not = asked.filter(path => !was.includes(path));
        if (not.length) lines.push(`Not pinned: ${files(not)}`);
      }
      const pins = byRecency(visible().pins).map(entry => entry.path);
      lines.push(`Pinned now: ${pins.length ? pinsSaid(pins) : 'none'}`);
      return { content: [{ type: 'text', text: lines.join('\n') }], details: {} };
    },
  });

  const command = (name: string, description: string, completions: readonly string[] = []) =>
    pi.registerCommand(`nvim-harpoon-${name}`, {
      description,
      getArgumentCompletions: prefix => completions.filter(word => word.startsWith(prefix.trim())).map(word => ({ value: word, label: word })),
      handler: async (args, ctx) => {
        const [said, ok] = await act(name, args.trim());
        ctx.ui.notify(said, ok ? 'info' : 'warning');
      },
    });
  command('config', "Change a setting in nvim-harpoon.json, applied at once, or show them: <setting> <value>|reset",
    NAMES.flatMap(name => [name, ...[...SETTINGS[name].words, 'reset'].map(word => `${name} ${word}`)]));
  command('mode', `Which files Pi tracks in your harpoon list: ${MODES.join(', ')}`, MODES);
  command('limit', `How many of Pi's tracked or pinned files your harpoon list shows: tracked|pinned 0-${MAX_LIMIT}|off`,
    ['tracked', 'pinned'].flatMap(group => [group, `${group} off`]));
  command('clear', "Clear Pi's files from your harpoon list: tracked, pinned or all (default)", GROUPS);
  pi.registerCommand('nvim-harpoon', {
    description: "Show Pi's files in your harpoon list, and why: settings, sets, the list by group",
    handler: async (_args, ctx) => {
      try { ctx.ui.notify(await report(), 'info'); } catch (error) { ctx.ui.notify(errorText(error), 'warning'); }
    },
  });
}
