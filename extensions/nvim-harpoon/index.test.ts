import assert from 'node:assert/strict';
import { after, afterEach, test } from 'node:test';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { launch } from '../nvim-service/service.mjs';
import { connect } from '../nvim-remote/remote.ts';
import registerRemote from '../nvim-remote/index.ts';
import type { Remote } from '../nvim-remote/api.ts';
import registerHarpoon from './harpoon.ts';
import { KEEP, after as stampAfter, byRecency, empty, pin, touch } from './files.ts';

const LAZY = join(homedir(), '.local/share/nvim/lazy');
const plugins = ['harpoon', 'plenary.nvim'].map(name => join(LAZY, name));
const skip = plugins.some(dir => !existsSync(dir)) && 'harpoon and plenary.nvim are not installed with lazy.nvim';

const dir = await realpath(await mkdtemp(join(tmpdir(), 'nvim-harpoon-')));
after(() => rm(dir, { recursive: true, force: true }));
// Harpoon's saved lists and the config stay out of the user's own.
process.env.XDG_DATA_HOME = join(dir, 'data');
process.env.PI_CODING_AGENT_DIR = join(dir, 'agent');
await mkdir(process.env.PI_CODING_AGENT_DIR);
await mkdir(join(dir, 'data', 'nvim', 'harpoon'), { recursive: true });
const work = join(dir, 'work');
await mkdir(work);

const service = launch({ cwd: work, init: 'NONE', graceMs: 100, killMs: 300 });
const { socket } = await service.ready;
after(() => service.stop());
const editor = await connect(socket); // The user.
after(() => editor.close());
const lua = (code: string, ...args: unknown[]): Promise<any> => editor.request('nvim_exec_lua', [code, args]);
assert.equal(await lua(`return vim.fn.stdpath('data')`), join(dir, 'data', 'nvim'));
if (!skip) {
  // Keyed as harpoon's default, by directory, unless a test changes the key with no event, as a
  // branch checked out outside Neovim does to lists keyed by branch.
  await lua(`for _, dir in ipairs({ ... }) do vim.opt.rtp:prepend(dir) end
    require('harpoon'):setup({ settings = { save_on_toggle = true, key = function() return vim.uv.cwd() .. (vim.g.harpoon_test_key or '') end } })`, ...plugins);
}

type Tool = { execute(id: string, params: object, signal: AbortSignal | undefined, onUpdate: undefined, ctx: object): Promise<{ content: { text: string }[] }> };
type Command = { handler(args: string, ctx: object): Promise<void> };
type Entry = { type: string; customType?: string; data?: unknown };

/** Pi with nvim-remote and nvim-harpoon loaded, its session (`branch`) started. */
// `harpoonFirst`: nvim-harpoon registered before nvim-remote, so its handlers run first, as in Pi's discovery order.
async function pi(branch: Entry[] = [], { harpoonFirst = false } = {}) {
  process.env.NVIM = socket;
  delete process.env.PI_NVIM_REMOTE;
  const bus = new EventEmitter(), hooks = new EventEmitter();
  const tools: Record<string, Tool> = {}, commands: Record<string, Command> = {};
  const notes: [string, string | undefined][] = [];
  const statuses: Record<string, string | undefined> = {};
  let active: string[] = [];
  // As Pi does once a session is shut down: the instance is retired, and reaching Pi throws.
  let retired = false;
  const live = () => { if (retired) throw new Error('This extension ctx is stale after session replacement or reload'); };
  const api = {
    events: {
      on: (channel: string, handler: (data: unknown) => void) => { live(); bus.on(channel, handler); },
      emit: (channel: string, data: unknown) => { live(); bus.emit(channel, data); },
    },
    on: (event: string, handler: () => void) => hooks.on(event, handler),
    registerTool: (tool: Tool & { name: string }) => { tools[tool.name] = tool; },
    getActiveTools: () => active,
    setActiveTools: (names: string[]) => { active = names; },
    registerCommand: (name: string, command: Command) => { commands[name] = command; },
    // As Pi's own: the data kept as given, not a copy.
    appendEntry: (customType: string, data: unknown) => { branch.push({ type: 'custom', customType, data }); },
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: work, hasUI: true, sessionManager: { getBranch: () => branch },
    ui: { setStatus: (key: string, text?: string) => { statuses[key] = text; }, notify: (text: string, type?: string) => notes.push([text, type]) },
  };
  const fire = (event: string, data: object = {}) => Promise.all(hooks.listeners(event).map(handler => handler(data, ctx)));
  const ready = new Promise<Remote>(resolve => bus.once('nvim-remote:ready', resolve));
  if (harpoonFirst) registerHarpoon(api, {} as never);
  registerRemote(api);
  if (!harpoonFirst) registerHarpoon(api, {} as never);
  await fire('session_start');
  const nvim = await ready;
  const result = (toolName: string, input: object) => fire('tool_result', { toolName, input, isError: false });
  const harpoon = async (params: object, signal?: AbortSignal) => (await tools.nvim_harpoon.execute('1', params, signal, undefined, ctx)).content[0].text;
  const run = async (name: string, args = '') => { await commands[name].handler(args, ctx); return notes.at(-1)![0]; };
  // What the agent is told as a run starts.
  const told = async () => ((await fire('before_agent_start')).find(Boolean) as { message?: { content: string } })?.message?.content;
  // As Pi does: each extension's handlers in turn, in the order they were registered.
  const shutdown = async () => {
    if (retired) return;
    for (const handler of hooks.listeners('session_shutdown')) await handler({}, ctx);
    retired = true;
  };
  const p = { nvim, branch, harpoon, run, result, told, fire, statuses, shutdown };
  running.add(p);
  return p;
}

const running = new Set<{ shutdown(): Promise<unknown>; nvim: Remote }>();
afterEach(async () => {
  for (const p of running) { await p.shutdown(); p.nvim.close(); }
  running.clear();
  // Detached: the list is the user's alone again; then emptied for the next test.
  await eventually(async () => !(await lua(`return package.loaded['nvim_harpoon.v1'] ~= nil`)));
  // Nothing kept for a Pi to come.
  assert.deepEqual(await lua(`local kept = {}
    for name in pairs(package.loaded) do
      if name:find('^nvim_harpoon') then table.insert(kept, name) end
    end
    return kept`), []);
  // And harpoon as it was: none of its functions still wrapped.
  assert.deepEqual(await lua(`local List, UI = require('harpoon.list'), require('harpoon.ui')
    local wrapped = {}
    for name, fn in pairs({ add = List.add, prepend = List.prepend, encode = List.encode, clear = List.clear, select = List.select,
      next = List.next, prev = List.prev, select_menu_item = UI.select_menu_item }) do
      if not debug.getinfo(fn, 'S').source:find('/harpoon/lua/harpoon/') then table.insert(wrapped, name) end
    end
    return wrapped`), []);
  await lua(`local h = require('harpoon'); h:list():clear(); vim.cmd('silent! %bwipeout!')`);
});

let files = 0;
async function file(name = `file-${++files}.ts`) {
  const path = join(work, name);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, 'x\n');
  return path;
}
const value = (path: string) => path.slice(work.length + 1);

/** The list, as harpoon has it: values, '' for holes. */
const list = (): Promise<string[]> => lua(`vim.wait(50)
  local l = require('harpoon'):list()
  local out = {}
  for i = 1, l._length do out[i] = l.items[i] and l.items[i].value or '' end
  return out`);
/** The user adds a file, as <leader>H does in their buffer. */
const add = (path: string) => lua(`vim.cmd.edit(vim.fn.fnameescape(...)); require('harpoon'):list():add()`, path);
const remove = (path: string) => lua(`require('harpoon'):list():remove({ value = ... })`, value(path));
const saved = async (): Promise<string> => {
  await lua(`require('harpoon'):sync()`);
  const data = join(dir, 'data', 'nvim', 'harpoon');
  return (await Promise.all((await readdir(data)).map(name => readFile(join(data, name), 'utf8')))).join('\n');
};

async function eventually<T>(check: () => Promise<T> | T, ms = 3000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; ; await delay(20)) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) assert.fail(`not within ${ms} ms`);
  }
}
const shows = async (expected: string[]) => {
  try { await eventually(async () => JSON.stringify(await list()) === JSON.stringify(expected)); }
  catch { assert.deepEqual(await list(), expected); }
};

test('files Pi reads and writes go below the user\'s, newest first; by mode, only those it writes or reads', { skip }, async () => {
  const [a, b, c, mine] = [await file(), await file(), await file(), await file()];
  await add(mine);
  const p = await pi();
  await p.result('write', { path: a });
  await p.result('edit', { path: value(b) });
  await p.result('read', { path: c });
  await shows([value(mine), value(c), value(b), value(a)]);
  assert.match(await p.run('nvim-harpoon-mode', 'writes'), /^mode writes \(this session\)$/);
  await shows([value(mine), value(b), value(a)]);
  assert.match(await p.run('nvim-harpoon-mode', 'reads'), /^mode reads \(this session\)$/);
  await shows([value(mine), value(c)]);
  assert.match(await p.run('nvim-harpoon-mode', 'all'), /^mode all/);
  await shows([value(mine), value(c), value(b), value(a)]);
  // Written again: on top, once.
  await p.result('edit', { path: a });
  await shows([value(mine), value(a), value(c), value(b)]);
  await p.run('nvim-harpoon-mode', 'off');
  await shows([value(mine)]);
});

test('the user\'s new items go above Pi\'s, and Pi\'s are never saved', { skip }, async () => {
  const [a, b, mine] = [await file(), await file(), await file()];
  const p = await pi();
  await p.result('write', { path: a });
  await shows([value(a)]);
  await add(mine);
  await shows([value(mine), value(a)]);
  await p.result('write', { path: b });
  await shows([value(mine), value(b), value(a)]);
  const data = await saved();
  assert.match(data, new RegExp(value(mine)));
  assert.doesNotMatch(data, new RegExp(`${value(a)}|${value(b)}`));
});

test('adding one of Pi\'s files makes it the user\'s: removed, it does not come back until touched', { skip }, async () => {
  const [a, b, mine] = [await file(), await file(), await file()];
  await add(mine);
  const p = await pi();
  await p.result('write', { path: a });
  await p.result('write', { path: b });
  await shows([value(mine), value(b), value(a)]);
  await add(a);
  await shows([value(mine), value(a), value(b)]);
  assert.match(await saved(), new RegExp(value(a)));
  await remove(a);
  await shows([value(mine), value(b)]);
  await p.result('write', { path: a });
  await shows([value(mine), value(a), value(b)]);
});

test('a tracked file the user removes comes back when Pi touches it again', { skip }, async () => {
  const a = await file();
  const p = await pi();
  await p.result('write', { path: a });
  await shows([value(a)]);
  await remove(a);
  await shows([]);
  await p.fire('turn_end', { toolResults: [], entries: [] });
  await shows([]);
  await p.result('edit', { path: a });
  await shows([value(a)]);
});

test('a removal is told at the end of a turn with no tool calls, as a queued message or a retry thinks again with no prompt', { skip }, async () => {
  const x = await file();
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(x)] });
  await remove(x);
  await eventually(async () => (await p.harpoon({ action: 'list' })) === 'Pinned now: none');
  const [ended] = await p.fire('turn_end', { toolResults: [], entries: [] }) as { entries: { content: string }[] }[];
  assert.match(ended?.entries.at(-1)?.content ?? '', /the user removed .+ from their harpoon list/);
  assert.equal(await p.told(), undefined);
});

test('a list handed out under a key changed with no event, as by a branch checked out outside Neovim, has Pi\'s items at once, and adding one is a take', { skip }, async () => {
  const [x, y] = [await file(), await file()];
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(x), value(y)] });
  await shows([value(x), value(y)]);
  // The key changes, then the user's menu or mapping asks for the list straight away.
  assert.deepEqual(await lua(`vim.g.harpoon_test_key = '@feature'
    return vim.tbl_map(function(item) return item.value end, require('harpoon'):list().items)`), [value(x), value(y)]);
  await lua(`require('harpoon'):list():add({ value = ..., context = { row = 1, col = 0 } })`, value(x));
  assert.match(await eventually(() => p.told()), /the user added .+ to their own part of the harpoon list/);
  assert.equal(await p.harpoon({ action: 'list' }), `Pinned now: ${value(y)}`);
  await shows([value(x), value(y)]);
  await lua(`require('harpoon'):list():clear(); vim.g.harpoon_test_key = nil`);
});

test('a layout failing as harpoon hands out a list leaves the user\'s key working, shows the error, and the next layout lays it out', { skip }, async () => {
  const [x, y] = [await file(), await file()];
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(x), value(y)] });
  await shows([value(x), value(y)]);
  // The layout fails twice, before it knows the list: as harpoon hands it out, then in the
  // scheduled one. Lists made from here on copy the failing root.
  await lua(`vim.v.errmsg = ''
    local default = require('harpoon').config.default
    local original, calls = default.get_root_dir, 0
    default.get_root_dir = function(...)
      calls = calls + 1
      if calls <= 2 then error('layout failed') end
      return original(...)
    end
    _G.restore_root = function() default.get_root_dir = original end`);
  try {
    // A key of its own: a list harpoon already has keeps the root it was made with.
    assert.deepEqual(await lua(`vim.g.harpoon_test_key = '@failing'
      return vim.tbl_map(function(item) return item.value end, require('harpoon'):list().items)`), []);
    await eventually(async () => (await lua(`return vim.v.errmsg`) as string).includes('layout failed'));
    await p.fire('before_agent_start');
    await shows([value(x), value(y)]);
  } finally {
    await lua(`_G.restore_root(); _G.restore_root = nil
      require('harpoon'):list():clear(); vim.g.harpoon_test_key = nil`);
  }
});

test('a removal made while Pi is idle, the session ending before the next prompt: the session it continues in tells it, once', { skip }, async () => {
  const [x, y] = [await file(), await file()];
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(x), value(y)] });
  await p.fire('agent_end');
  await remove(x);
  await eventually(async () => (await p.harpoon({ action: 'list' })) === `Pinned now: ${value(y)}`);
  await p.shutdown();
  const q = await pi(p.branch);
  assert.match(await q.told() ?? '', /the user removed .+ from their harpoon list.+Pinned now: /);
  await q.fire('agent_end');
  await q.shutdown();
  const r = await pi(p.branch);
  assert.equal(await r.told(), undefined);
});

test('a removal saved untold, told, then Pi killed before it saved again: the session it continues in does not tell it twice', { skip }, async () => {
  const [x, y] = [await file(), await file()];
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(x), value(y)] });
  await p.fire('agent_end');
  await remove(x);
  await eventually(async () => (await p.harpoon({ action: 'list' })) === `Pinned now: ${value(y)}`);
  await p.shutdown();
  const q = await pi(p.branch);
  const told = await q.told();
  assert.match(told ?? '', /the user removed/);
  // As Pi keeps the telling in the session; then killed, so nothing more is saved.
  p.branch.push({ type: 'custom_message', customType: 'nvim-harpoon' });
  const r = await pi(p.branch.slice());
  assert.equal(await r.told(), undefined);
});

test('pins go between the user\'s files and tracked ones; the agent is told the user removed one', { skip }, async () => {
  const [a, b, c, mine] = [await file(), await file(), await file(), await file()];
  await add(mine);
  const p = await pi();
  await p.result('write', { path: a });
  await p.result('write', { path: b });
  assert.equal(await p.harpoon({ action: 'pin', files: [value(c), value(b)] }), `Pinned ${value(c)}, ${value(b)}\nPinned now: ${value(c)}, ${value(b)}`);
  await shows([value(mine), value(c), value(b), value(a)]);
  assert.match(await p.harpoon({ action: 'pin', files: [value(mine)] }), /Already in the user's own list/);
  await remove(c);
  await shows([value(mine), value(b), value(a)]);
  await eventually(async () => (await p.run('nvim-harpoon')).includes('Pins (1)'));
  assert.equal(await p.told(), `Pi's pins in the user's harpoon list changed: the user removed ${value(c)} from their harpoon list. Pinned now: ${value(b)}.`);
  assert.equal(await p.told(), undefined);
  // Unpinned, b is still tracked.
  assert.match(await p.harpoon({ action: 'unpin', files: [value(b)] }), /Unpinned/);
  await shows([value(mine), value(b), value(a)]);
});

test('a pin at a line: the user\'s first jump to it lands there, open or not; later jumps are harpoon\'s own', { skip }, async () => {
  const [a, b] = [await file(), await file()];
  await writeFile(a, Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n'));
  const p = await pi();
  assert.equal(await p.harpoon({ action: 'pin', files: [{ file: value(a), line: 30 }, value(b)] }),
    `Pinned ${value(a)}:30, ${value(b)}\nPinned now: ${value(a)}:30, ${value(b)}`);
  await shows([value(a), value(b)]);
  const jump = (n: number): Promise<[string, number]> =>
    lua(`require('harpoon'):list():select(${n}); return { vim.fn.expand('%:.'), vim.fn.line('.') }`);
  // The menu's text drawn after its lines: [line, text].
  const drawn = (): Promise<[number, string][]> => lua(`local h = require('harpoon')
    h.ui:toggle_quick_menu(h:list())
    local found = {}
    for _, mark in ipairs(vim.api.nvim_buf_get_extmarks(0, -1, 0, -1, { details = true })) do
      if mark[4].virt_text then table.insert(found, { mark[2] + 1, mark[4].virt_text[1][1] }) end
    end
    h.ui:toggle_quick_menu()
    return found`);
  assert.deepEqual(await drawn(), [[1, ':30']]);
  assert.deepEqual(await jump(1), [value(a), 30]);
  assert.deepEqual(await drawn(), []);
  // Moved on, then back: where harpoon takes them, not the pin's line again.
  await lua(`vim.api.nvim_win_set_cursor(0, { 5, 0 })`);
  await jump(2);
  assert.deepEqual(await jump(1), [value(a), 5]);
  // Pinned anew at another line, the file open: the next jump lands there.
  await p.harpoon({ action: 'pin', files: [{ file: value(a), line: 42 }] });
  await lua(`vim.cmd.enew()`);
  assert.deepEqual(await jump(1), [value(a), 42]);
  // Without a line, none.
  assert.match(await p.harpoon({ action: 'pin', files: [value(a)] }), new RegExp(`Pinned now: ${value(a)}, `));
});

test('menu edits: the user\'s order is kept, Pi\'s items stay in their groups, lines removed are told', { skip }, async () => {
  const [a, b, m1, m2] = [await file(), await file(), await file(), await file()];
  await add(m1);
  await add(m2);
  const p = await pi();
  await p.result('write', { path: a });
  await p.harpoon({ action: 'pin', files: [value(b)] });
  await shows([value(m1), value(m2), value(b), value(a)]);
  // The user moves Pi's tracked file to the top, swaps theirs, and deletes the pin.
  await lua(`local h = require('harpoon')
    h.ui:toggle_quick_menu(h:list())
    vim.api.nvim_buf_set_lines(0, 0, -1, false, { ... })
    h.ui:toggle_quick_menu()`, value(a), value(m2), value(m1));
  await shows([value(m2), value(m1), value(a)]);
  assert.match(await eventually(() => p.told()), new RegExp(`removed ${value(b)}`));
});

test('a pinned file missing for an instant, as a save or a checkout rewrites it, stays pinned and listed throughout, untold', { skip }, async () => {
  const [a, x] = [await file(), await file()];
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(x), value(a)] });
  await shows([value(x), value(a)]);
  // As Neovim's default save does: the file renamed to a backup, a new one written.
  await rename(x, `${x}~`);
  await p.result('bash', { command: 'true' });
  assert.equal(await p.harpoon({ action: 'list' }), `Pinned now: ${value(x)}, ${value(a)}`);
  assert.deepEqual(await list(), [value(x), value(a)]);
  await rename(`${x}~`, x);
  await delay(1200);
  assert.deepEqual(await list(), [value(x), value(a)]);
  assert.equal(await p.harpoon({ action: 'list' }), `Pinned now: ${value(x)}, ${value(a)}`);
  assert.equal(await p.told(), undefined);
});

test('a deleted pin leaves the list and Pi\'s pins within a moment, with nothing more asked, and does not come back with the file', { skip }, async () => {
  const x = await file();
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(x)] });
  await rm(x);
  await p.result('bash', { command: 'true' });
  const started = Date.now();
  await eventually(async () => (await p.harpoon({ action: 'list' })) === 'Pinned now: none', 500);
  await eventually(async () => (await list()).length === 0, 500);
  assert.ok(Date.now() - started < 400, `took ${Date.now() - started} ms`);
  await delay(1200);
  await writeFile(x, 'again\n');
  await p.result('bash', { command: 'true' });
  assert.equal(await p.harpoon({ action: 'list' }), 'Pinned now: none');
  assert.equal(await p.told(), undefined);
});

test('a hidden pin whose file is back shows again within a moment, with nothing more asked', { skip }, async () => {
  const x = await file();
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(x)] });
  await rename(x, `${x}~`);
  await p.result('bash', { command: 'true' });
  await eventually(async () => (await list()).length === 0, 500);
  await rename(`${x}~`, x);
  const started = Date.now();
  await eventually(async () => (await list()).length === 1, 1000);
  assert.ok(Date.now() - started < 400, `took ${Date.now() - started} ms`);
  assert.equal(await p.harpoon({ action: 'list' }), `Pinned now: ${value(x)}`);
  assert.equal(await p.told(), undefined);
});

test('a pin of a file away for an instant, as a save has it, is pinned, not said missing', { skip }, async () => {
  const x = await file();
  const p = await pi();
  await rename(x, `${x}~`);
  setTimeout(() => void rename(`${x}~`, x), 50);
  assert.match(await p.harpoon({ action: 'pin', files: [value(x)] }), new RegExp(`^Pinned ${value(x).replace('.', '\\.')}\\n`));
  await shows([value(x)]);
});

test('a pin deleted in a burst of tool results, its look at the disk skipped, still leaves within a moment, with nothing more asked', { skip }, async () => {
  const x = await file();
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(x)] });
  await p.result('bash', { command: 'true' });
  await rm(x);
  await p.result('bash', { command: 'rm x' });
  await eventually(async () => (await p.harpoon({ action: 'list' })) === 'Pinned now: none', 1000);
  await shows([]);
});

test('after the system clock steps back, a deleted pin still leaves within a moment', { skip }, async () => {
  const [x, y] = [await file(), await file()];
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(x), value(y)] });
  await p.result('bash', { command: 'true' });
  const now = Date.now;
  Date.now = () => now() - 10_000;
  try {
    await rm(x);
    await p.result('bash', { command: 'rm x' });
    await eventually(async () => (await p.harpoon({ action: 'list' })) === `Pinned now: ${value(y)}`, 1500);
  } finally {
    Date.now = now;
  }
  await shows([value(y)]);
});

test('files deleted or moved go from the list, moved ones not followed', { skip }, async () => {
  const [a, b, c] = [await file('src/a.ts'), await file('src/b.ts'), await file('c.ts')];
  const p = await pi();
  await p.result('write', { path: a });
  await p.result('write', { path: b });
  await p.result('write', { path: c });
  await shows(['c.ts', 'src/b.ts', 'src/a.ts']);
  await rename(c, join(work, 'd.ts'));
  await p.result('bash', { command: 'mv c.ts d.ts' });
  await shows(['src/b.ts', 'src/a.ts']);
  await rm(b);
  await p.result('bash', { command: 'rm src/b.ts' });
  await shows(['src/a.ts']);
});

test('the limits, tracked and pinned, by config and by command, or none', { skip }, async () => {
  const [a, b, c, d, e, f] = [await file(), await file(), await file(), await file(), await file(), await file()];
  // By default, 10 tracked and 10 pinned.
  const p = await pi();
  for (const path of [a, b, c]) await p.result('write', { path });
  await p.harpoon({ action: 'pin', files: [value(d), value(e), value(f)] });
  await shows([value(d), value(e), value(f), value(c), value(b), value(a)]);
  assert.equal(await p.run('nvim-harpoon-limit'), 'trackedLimit 10, pinnedLimit 10');
  assert.equal(await p.run('nvim-harpoon-limit', 'tracked 1'), 'trackedLimit 1 (this session)');
  assert.equal(await p.run('nvim-harpoon-limit', 'pinned 2'), 'pinnedLimit 2 (this session)');
  await shows([value(d), value(e), value(c)]);
  // Off: no limit.
  assert.equal(await p.run('nvim-harpoon-limit', 'tracked off'), 'trackedLimit off (this session)');
  await shows([value(d), value(e), value(c), value(b), value(a)]);
  for (const wrong of ['1', 'lots 2', 'tracked lots', 'pinned -1', 'tracked 1 2']) {
    assert.match(await p.run('nvim-harpoon-limit', wrong), /Usage|takes/);
  }
  await p.shutdown();
  p.nvim.close();
  running.delete(p);
  await shows([]);

  await writeFile(join(dir, 'agent', 'nvim-harpoon.json'), JSON.stringify({ trackedLimit: false, pinnedLimit: 1 }));
  after(() => rm(join(dir, 'agent', 'nvim-harpoon.json'), { force: true }));
  const again = await pi();
  for (const path of [a, b, c]) await again.result('write', { path });
  await again.harpoon({ action: 'pin', files: [value(d), value(e)] });
  await shows([value(d), value(c), value(b), value(a)]);
  assert.equal(await again.run('nvim-harpoon-limit'), 'trackedLimit off, pinnedLimit 1');
});

test('with separators, by config, the menu names each group below the first that has files, drawn, not in the list', { skip }, async () => {
  await writeFile(join(dir, 'agent', 'nvim-harpoon.json'), JSON.stringify({ separatorsBetweenGroups: true }));
  after(() => rm(join(dir, 'agent', 'nvim-harpoon.json'), { force: true }));
  const [a, b, mine] = [await file(), await file(), await file()];
  // The menu's lines, and the separators drawn above them: [line, text].
  const menu = (): Promise<{ lines: string[]; separators: [number, string][] }> => lua(`local h = require('harpoon')
    h.ui:toggle_quick_menu(h:list())
    local buf = vim.api.nvim_get_current_buf()
    local separators = {}
    for _, mark in ipairs(vim.api.nvim_buf_get_extmarks(buf, -1, 0, -1, { details = true })) do
      if mark[4].virt_lines and mark[4].virt_lines_above then table.insert(separators, { mark[2] + 1, mark[4].virt_lines[1][1][1] }) end
    end
    table.sort(separators, function(a, b) return a[1] < b[1] end)
    local lines = vim.api.nvim_buf_get_lines(buf, 0, -1, false)
    h.ui:toggle_quick_menu()
    return { lines = lines, separators = separators }`);
  const p = await pi();
  await p.result('write', { path: a });
  await shows([value(a)]);
  assert.deepEqual(await menu(), { lines: [value(a)], separators: [] });
  await p.harpoon({ action: 'pin', files: [value(b)] });
  await add(mine);
  await shows([value(mine), value(b), value(a)]);
  assert.deepEqual(await menu(), { lines: [value(mine), value(b), value(a)], separators: [[2, '── pinned ──'], [3, '── tracked ──']] });
  // Numbers are the files'.
  assert.equal(await lua(`require('harpoon'):list():select(2); return vim.fn.expand('%:.')`), value(b));
  // Off: none drawn.
  await p.run('nvim-harpoon-config', 'separatorsBetweenGroups false');
  await eventually(async () => !(await menu()).separators.length);
});

test('/nvim-harpoon-config changes the config file, applied at once over the session\'s; reset takes a setting out', { skip }, async () => {
  const path = join(dir, 'agent', 'nvim-harpoon.json');
  await writeFile(path, JSON.stringify({ trackedLimit: 1, pinnedLimit: 'many', colour: 'red' }));
  after(() => rm(path, { force: true }));
  const [a, b, c, d] = [await file(), await file(), await file(), await file()];
  const p = await pi();
  assert.match(await p.run('nvim-harpoon'), /pinnedLimit takes 0-100, or off \(false in the config\) for none; no setting colour/);
  assert.equal(await p.run('nvim-harpoon-config'),
    'Settings: mode all, trackedLimit 1, pinnedLimit 10, separatorsBetweenGroups false');
  for (const path of [a, b]) await p.result('write', { path });
  await p.harpoon({ action: 'pin', files: [value(c), value(d)] });
  await shows([value(c), value(d), value(b)]);
  assert.equal(await p.run('nvim-harpoon-config', 'separatorsBetweenGroups true'), `separatorsBetweenGroups true, in ${path}`);
  assert.equal(await p.run('nvim-harpoon-config', 'pinnedLimit 1'), `pinnedLimit 1, in ${path}`);
  await shows([value(c), value(b)]);
  // A session's own change gives way to the config's.
  assert.equal(await p.run('nvim-harpoon-limit', 'tracked 0'), 'trackedLimit 0 (this session)');
  await shows([value(c)]);
  assert.equal(await p.run('nvim-harpoon-config', 'trackedLimit off'), `trackedLimit off, in ${path}`);
  await shows([value(c), value(b), value(a)]);
  // Reset: out of the file, the default again; what the file has besides is kept.
  assert.equal(await p.run('nvim-harpoon-config', 'trackedLimit reset'), `trackedLimit 10, in ${path}`);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { pinnedLimit: 1, colour: 'red', separatorsBetweenGroups: true });
  assert.equal(await p.run('nvim-harpoon-config', 'pinnedLimit'), 'pinnedLimit 1: 0-100, or off (false in the config) for none');
  for (const [wrong, said] of [['separatorsBetweenGroups yes', /takes true or false/], ['colour red', /Usage/], ['mode all now', /Usage/]] as const) {
    assert.match(await p.run('nvim-harpoon-config', wrong), said);
  }
  // A file that is no JSON object is not overwritten.
  await writeFile(path, '{ broken');
  assert.match(await p.run('nvim-harpoon-config', 'mode reads'), /fix it first/);
  assert.equal(await readFile(path, 'utf8'), '{ broken');
});

test('two Pis: their pins together above their tracked files, each with its own; one gone, its own go', { skip }, async () => {
  const [a, b, c, d] = [await file(), await file(), await file(), await file()];
  const one = await pi(), two = await pi();
  await one.result('write', { path: a });
  await two.result('write', { path: b });
  await one.harpoon({ action: 'pin', files: [value(c)] });
  await two.harpoon({ action: 'pin', files: [value(d)] });
  await shows([value(d), value(c), value(b), value(a)]);
  await two.shutdown();
  two.nvim.close();
  running.delete(two);
  await shows([value(c), value(a)]);
});

test('Pi\'s files are the session\'s: saved in it, restored with it, gone with Pi', { skip }, async () => {
  const [a, b] = [await file(), await file()];
  const p = await pi();
  await p.result('write', { path: a });
  await p.harpoon({ action: 'pin', files: [{ file: value(b), line: 1 }] });
  await p.run('nvim-harpoon-mode', 'all');
  await p.fire('agent_end');
  const branch = [...p.branch];
  await p.shutdown();
  p.nvim.close();
  running.delete(p);
  await shows([]);
  const again = await pi(branch);
  assert.match(await again.harpoon({ action: 'list' }), new RegExp(`Pinned now: ${value(b)}:1`));
  await shows([value(b), value(a)]);
  assert.match(await again.run('nvim-harpoon'), /mode all \(this session\)/);
  await again.run('nvim-harpoon-clear', 'tracked');
  await shows([value(b)]);
  await again.run('nvim-harpoon-clear');
  await shows([]);
  assert.match(await again.told() ?? '', /cleared Pi's pins/);
});

test('the status shows the mode while Pi is attached, with nvim\'s', { skip }, async () => {
  const p = await pi();
  await eventually(() => p.statuses['nvim-harpoon'] === 'harpoon:all');
  assert.deepEqual(Object.keys(p.statuses).filter(key => p.statuses[key]).sort(), ['nvim-harpoon', 'nvim-remote']);
  await p.run('nvim-harpoon-mode', 'off');
  await eventually(() => p.statuses['nvim-harpoon'] === 'harpoon:off');
  p.nvim.close();
  await eventually(() => p.statuses['nvim-harpoon'] === undefined);
});

test('the commands in Neovim reach Pi', { skip }, async () => {
  const [a, b] = [await file(), await file()];
  const p = await pi();
  await p.result('write', { path: a });
  await p.result('write', { path: b });
  await shows([value(b), value(a)]);
  await eventually(async () => (await lua(`return vim.fn.exists(':PiHarpoonLimit')`)) === 2);
  await lua(`vim.cmd('PiHarpoonLimit tracked 1')`);
  await shows([value(b)]);
  await lua(`vim.cmd('PiHarpoonClear tracked')`);
  await shows([]);
  assert.match(await p.run('nvim-harpoon-limit'), /trackedLimit 1/);
  // And the config.
  after(() => rm(join(dir, 'agent', 'nvim-harpoon.json'), { force: true }));
  await lua(`vim.cmd('PiHarpoonConfig pinnedLimit 3')`);
  await eventually(async () => (await p.run('nvim-harpoon-config')).includes('pinnedLimit 3'));
  assert.deepEqual(await lua(`return vim.fn.getcompletion('PiHarpoonConfig mode ', 'cmdline')`), ['off', 'writes', 'reads', 'all', 'reset']);
});


test('a session\'s saved states stay as saved: going back in its tree restores the pins and settings then', { skip }, async () => {
  const [a, b] = [await file(), await file()];
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(a)] });
  await p.fire('agent_end');
  const then = p.branch.length;
  await p.harpoon({ action: 'pin', files: [value(b)] });
  await p.run('nvim-harpoon-mode', 'writes');
  await p.fire('agent_end');
  await shows([value(b), value(a)]);
  p.branch.length = then;
  await p.fire('session_tree');
  await shows([value(a)]);
  assert.match(await p.run('nvim-harpoon-mode'), /^mode all:/);
});

test('going back in the tree to a point that pinned a file the user removed since shows it again, as Pi says', { skip }, async () => {
  const a = await file();
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(a)] });
  await p.fire('agent_end');
  const then = p.branch.length;
  await remove(a);
  await eventually(async () => (await p.harpoon({ action: 'list' })) === 'Pinned now: none');
  await p.fire('agent_end');
  await shows([]);
  p.branch.length = then;
  await p.fire('session_tree');
  await shows([value(a)]);
  assert.equal(await p.harpoon({ action: 'list' }), `Pinned now: ${value(a)}`);
});

test('going back in the tree to a point that pinned a file the user has taken as their own: theirs, not pinned, and Pi is told', { skip }, async () => {
  const a = await file();
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(a)] });
  await p.fire('agent_end');
  const then = p.branch.length;
  await add(a);
  await eventually(async () => (await p.harpoon({ action: 'list' })) === 'Pinned now: none');
  await p.told();
  await p.fire('agent_end');
  p.branch.length = then;
  await p.fire('session_tree');
  await eventually(async () => (await p.harpoon({ action: 'list' })) === 'Pinned now: none');
  assert.match(await p.told() ?? '', /in the user's own part of the harpoon list: no longer Pi's pins/);
  await shows([value(a)]);
});

test('a restored pin of the user\'s own file, the editor not answering at the restore: checked again at the next send, and Pi is told', { skip }, async () => {
  const a = await file();
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(a)] });
  await p.fire('agent_end');
  const then = p.branch.length;
  await add(a);
  await eventually(async () => (await p.harpoon({ action: 'list' })) === 'Pinned now: none');
  await p.told();
  await p.fire('agent_end');
  const lua = p.nvim.lua.bind(p.nvim);
  let refused = 0;
  p.nvim.lua = (async (code: string, args: unknown[] = [], ...rest: unknown[]) => {
    if (args[0] === 'inspect' && !refused++) throw new Error('timed out');
    return (lua as any)(code, args, ...rest);
  }) as typeof p.nvim.lua;
  p.branch.length = then;
  await p.fire('session_tree');
  await eventually(() => refused > 0);
  assert.match(await p.told() ?? '', /in the user's own part of the harpoon list: no longer Pi's pins/);
  assert.equal(await p.harpoon({ action: 'list' }), 'Pinned now: none');
});

test('going back in the tree to an answer in words gives the files as they were at it, a removal before it included', { skip }, async () => {
  const [x, y, w] = [await file(), await file(), await file()];
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(x), value(y)] });
  await p.fire('agent_end');
  await remove(x);
  await eventually(async () => (await p.harpoon({ action: 'list' })) === `Pinned now: ${value(y)}`);
  // An answer in words: Pi saves the message after its handlers; it is where the tree goes back to.
  await p.fire('message_end', { message: { role: 'assistant' } });
  p.branch.push({ type: 'message' });
  const answer = p.branch.length;
  await p.result('read', { path: w });
  await p.fire('agent_end');
  p.branch.length = answer;
  await p.fire('session_tree');
  await shows([value(y)]);
  assert.equal(await p.harpoon({ action: 'list' }), `Pinned now: ${value(y)}`);
});

test('the point before a prompt (a fork from it, or editing and resending it) has a removal made before it, and tells it', { skip }, async () => {
  const [x, y] = [await file(), await file()];
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(x), value(y)] });
  await p.fire('agent_end');
  await remove(x);
  await eventually(async () => (await p.harpoon({ action: 'list' })) === `Pinned now: ${value(y)}`);
  // The prompt: Pi adds it, and the telling, after its handlers; the point before it is here.
  const told = await p.told();
  assert.match(told ?? '', /the user removed/);
  const before = p.branch.length;
  p.branch.push({ type: 'message' }, { type: 'custom_message', customType: 'nvim-harpoon' });
  await p.fire('message_end', { message: { role: 'assistant' } });
  p.branch.push({ type: 'message' });
  await p.fire('agent_end');
  p.branch.length = before;
  await p.fire('session_tree');
  await shows([value(y)]);
  assert.equal(await p.harpoon({ action: 'list' }), `Pinned now: ${value(y)}`);
  assert.match(await p.told() ?? '', /the user removed/);
});

test('the point before a message sent while Pi works (steering, a follow-up) has a removal made before it', { skip }, async () => {
  const [x, y] = [await file(), await file()];
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(x), value(y)] });
  await p.fire('turn_end', { toolResults: [], entries: [] });
  await remove(x);
  await eventually(async () => (await p.harpoon({ action: 'list' })) === `Pinned now: ${value(y)}`);
  // A steering message: no prompt start; Pi adds it after its handlers; the point before it is here.
  await p.fire('message_end', { message: { role: 'user' } });
  const before = p.branch.length;
  p.branch.push({ type: 'message' });
  await p.fire('turn_end', { toolResults: [], entries: [] });
  await p.fire('agent_end');
  p.branch.length = before;
  await p.fire('session_tree');
  await shows([value(y)]);
  assert.equal(await p.harpoon({ action: 'list' }), `Pinned now: ${value(y)}`);
});

test('going back to a turn\'s telling tells it, as that branch was not told', { skip }, async () => {
  const [x, y] = [await file(), await file()];
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(x), value(y)] });
  await p.fire('agent_end');
  await remove(x);
  await eventually(async () => (await p.harpoon({ action: 'list' })) === `Pinned now: ${value(y)}`);
  // The turn's end: Pi adds the telling it returns after its handlers; going back to it goes before it.
  const [ended] = await p.fire('turn_end', { toolResults: [{}], entries: [] }) as { entries: unknown[] }[];
  assert.ok(ended?.entries.length);
  const before = p.branch.length;
  p.branch.push({ type: 'custom_message', customType: 'nvim-harpoon' });
  await p.fire('agent_end');
  p.branch.length = before;
  await p.fire('session_tree');
  assert.match(await p.told() ?? '', /the user removed/);
  assert.equal(await p.harpoon({ action: 'list' }), `Pinned now: ${value(y)}`);
});

for (const [event, entry] of [['user_bash', 'bash'], ['session_before_compact', 'compaction']]) test(`going back to the user's ${entry} entry has a removal made before it`, { skip }, async () => {
  const [x, y, w] = [await file(), await file(), await file()];
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(x), value(y)] });
  await p.fire('agent_end');
  await remove(x);
  await eventually(async () => (await p.harpoon({ action: 'list' })) === `Pinned now: ${value(y)}`);
  await p.fire(event);
  const before = p.branch.length;
  p.branch.push({ type: entry });
  await p.result('read', { path: w });
  await p.fire('agent_end');
  p.branch.length = before + 1;
  await p.fire('session_tree');
  await shows([value(y)]);
  assert.equal(await p.harpoon({ action: 'list' }), `Pinned now: ${value(y)}`);
});

test('a clear() with no event, then a prompt: told at that prompt, and the point before it has the clear and tells it', { skip }, async () => {
  const [x, y] = [await file(), await file()];
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(x), value(y)] });
  await p.fire('agent_end');
  await lua(`require('harpoon'):list():clear()`);
  await delay(100);
  assert.match(await p.told() ?? '', new RegExp(`the user removed .*${value(x)}`));
  const before = p.branch.length;
  p.branch.push({ type: 'message' }, { type: 'custom_message', customType: 'nvim-harpoon' });
  await p.fire('message_end', { message: { role: 'assistant' } });
  p.branch.push({ type: 'message' });
  await p.fire('agent_end');
  p.branch.length = before;
  await p.fire('session_tree');
  assert.equal(await p.harpoon({ action: 'list' }), 'Pinned now: none');
  assert.match(await p.told() ?? '', /the user removed/);
});

test('a clear() with no event is heard by Pi within a moment, with nothing more asked of it', { skip }, async () => {
  const [x, y] = [await file(), await file()];
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(x), value(y)] });
  await shows([value(x), value(y)]);
  await lua(`require('harpoon'):list():clear()`);
  await eventually(async () => (await p.harpoon({ action: 'list' })) === 'Pinned now: none', 1000);
  assert.match(await p.told() ?? '', new RegExp(`the user removed .*${value(x)}`));
});

test('a removal made while Pi is idle outlasts Pi crashing before it next works: it stays out, and is told', { skip }, async () => {
  const [x, y] = [await file(), await file()];
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(x), value(y)] });
  await p.fire('agent_end');
  await remove(x);
  await eventually(async () => (await p.harpoon({ action: 'list' })) === `Pinned now: ${value(y)}`);
  // Killed outright: no shutdown, so nothing more is saved; the session continued from what is.
  const q = await pi(p.branch.slice());
  assert.equal(await q.harpoon({ action: 'list' }), `Pinned now: ${value(y)}`);
  assert.match(await q.told() ?? '', /the user removed/);
  await shows([value(y)]);
});

test('the last Pi detaching with the menu open: closing the menu adds none of Pi\'s files, nor saves them', { skip }, async () => {
  const [a, mine] = [await file('must-never-save-pi.ts'), await file()];
  await add(mine);
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(a)] });
  await shows([value(mine), value(a)]);
  await lua(`local h = require('harpoon'); h.ui:toggle_quick_menu(h:list())`);
  await p.shutdown();
  p.nvim.close();
  running.delete(p);
  // Detached; harpoon wrapped still, until the menu closes.
  await eventually(async () => await lua(`local S = package.loaded['nvim_harpoon.v1']; return S ~= nil and next(S.pis) == nil`));
  await lua(`require('harpoon').ui:toggle_quick_menu()`);
  await eventually(async () => !(await lua(`return package.loaded['nvim_harpoon.v1'] ~= nil`)));
  await shows([value(mine)]);
  assert.doesNotMatch(await saved(), /must-never-save-pi/);
});

test('settings named as an object\'s own properties are unknown ones, said, not thrown', { skip }, async () => {
  const path = join(dir, 'agent', 'nvim-harpoon.json');
  await writeFile(path, JSON.stringify({ constructor: 12, toString: false, hasOwnProperty: 1 }));
  after(() => rm(path, { force: true }));
  const p = await pi();
  assert.match(await p.run('nvim-harpoon'), /no setting constructor; no setting toString; no setting hasOwnProperty/);
  for (const name of ['constructor', 'toString', '__proto__']) {
    assert.match(await p.run('nvim-harpoon-config', `${name} reset`), /Usage/);
  }
});

test('stored sets keep the most recent KEEP; a pin gone past it takes its line along', () => {
  const state = empty();
  for (let i = 0; i < KEEP + 20; i++) touch(state.reads, `/r${i}`);
  assert.equal(Object.keys(state.reads).length, KEEP);
  assert.equal(byRecency(state.reads)[0].path, `/r${KEEP + 19}`);
  for (let i = 0; i < KEEP + 20; i++) pin(state, `/p${i}`, i + 1);
  assert.equal(Object.keys(state.pins).length, KEEP);
  assert.deepEqual(Object.keys(state.lines).sort(), Object.keys(state.pins).sort());
  // Pinned again without a line: none.
  pin(state, `/p${KEEP + 19}`);
  assert.equal(state.lines[`/p${KEEP + 19}`], undefined);
});

test('a restored state ahead of this clock: a fresh touch still goes on top', () => {
  const ahead = Date.now() + 3_600_000;
  const state = { ...empty(), pins: { '/a': ahead + 1, '/b': ahead } };
  stampAfter(state);
  pin(state, '/b');
  assert.deepEqual(byRecency(state.pins).map(entry => entry.path), ['/b', '/a']);
});

test('the last Pi detaching with the menu open keeps the user\'s items as they are, by what they are, not their text', { skip }, async () => {
  const [spaced, same, padded] = [await file('same '), await file('same'), await file(' pin-with-spaces ')];
  await add(spaced);
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [same, padded] });
  await shows([value(spaced), value(same), value(padded)]);
  await lua(`local h = require('harpoon'); h.ui:toggle_quick_menu(h:list())`);
  await p.shutdown();
  p.nvim.close();
  running.delete(p);
  await eventually(async () => await lua(`local S = package.loaded['nvim_harpoon.v1']; return S ~= nil and next(S.pis) == nil`));
  await lua(`require('harpoon').ui:toggle_quick_menu()`);
  await eventually(async () => !(await lua(`return package.loaded['nvim_harpoon.v1'] ~= nil`)));
  await shows([value(spaced)]);
  const data = await saved();
  assert.match(data, /same \\"/);
  assert.doesNotMatch(data, /same\\"|pin-with-spaces/);
});

test('pinning files the user has already costs no pin, at the cap too', { skip }, async () => {
  const pins = await Promise.all(Array.from({ length: KEEP }, () => file()));
  const mine = await file();
  await add(mine);
  const p = await pi();
  await p.harpoon({ action: 'pin', files: pins });
  const said = await p.harpoon({ action: 'pin', files: [mine] });
  assert.match(said, /Already in the user's own list/);
  // Every pin there was, the oldest too, and the user's file not among them.
  const now = said.split('Pinned now: ')[1].split(', ');
  assert.equal(now.length, KEEP);
  assert.ok(now.includes(value(pins[0])) && !now.includes(value(mine)));
});

test('a pin the user removes stays out, its stamp ahead of the editor\'s clock or not', { skip }, async () => {
  const [a, b] = [await file(), await file()];
  const ahead = Date.now() + 3_600_000;
  const p = await pi([{ type: 'custom', customType: 'nvim-harpoon', data: { ...empty(), pins: { [a]: ahead + 1, [b]: ahead } } }]);
  await shows([value(a), value(b)]);
  await remove(a);
  await delay(150);
  await shows([value(b)]);
  await p.fire('before_agent_start');
  await shows([value(b)]);
});

test('a removal drops what each Pi had given by its own clock: a later pin of one is shown, its clock behind the other\'s or not', { skip }, async () => {
  const shared = await file();
  const one = await pi(), two = await pi();
  // As each Pi would send it, at times of its own: two's far ahead of one's.
  const give = (p: { nvim: Remote }, time: number) => p.nvim.lua(`return remote.nvim_harpoon.set(...)`, [{
    pinned: [{ path: shared, time }], tracked: [], limits: { tracked: 10, pinned: 10 }, separators: false,
  }]);
  // Their own sends (of nothing) settled first, so as not to come after these.
  const settled = () => Promise.all([one.fire('before_agent_start'), two.fire('before_agent_start')]);
  await settled();
  await give(one, 100);
  await give(two, 1000);
  await shows([value(shared)]);
  await remove(shared);
  await shows([]);
  await settled();
  // The old ones again: still out.
  await give(one, 100);
  await give(two, 1000);
  await delay(100);
  await shows([]);
  // One pins it anew, after its own 100 though before two's 1000: shown.
  await give(one, 101);
  await shows([value(shared)]);
});

test('a pin or unpin the editor does not take is sent once more, and said if that fails too', { skip }, async () => {
  const [a, b] = [await file('commit-pin.ts'), await file('second-pin.ts')];
  const p = await pi();
  // The editor refusing the next `fails` updates that carry `name`.
  const refuse = (name: string, fails: number) => {
    const lua = p.nvim.lua;
    p.nvim.lua = async (code, args = [], options) => {
      if (fails > 0 && args[0] === 'set' && JSON.stringify(args).includes(name)) {
        fails--;
        throw new Error('refused');
      }
      return lua(code, args, options);
    };
  };
  refuse('commit-pin', 1);
  assert.match(await p.harpoon({ action: 'pin', files: [value(a)] }), /^Pinned commit-pin\.ts\n/);
  await shows([value(a)]);
  refuse('second-pin', 2);
  assert.match(await p.harpoon({ action: 'pin', files: [value(b)] }), /could not be updated \(refused\)/);
  await shows([value(a)]);
  // The next update shows it.
  await p.fire('before_agent_start');
  await shows([value(b), value(a)]);
  // Unpinning too: said if the editor takes neither update, the pin there till one is.
  refuse('', 2);
  assert.match(await p.harpoon({ action: 'unpin', files: [value(a)] }), /^Unpinned commit-pin\.ts for Pi, but the editor's list could not be updated \(refused\)/);
  await shows([value(b), value(a)]);
  await p.fire('before_agent_start');
  await shows([value(b)]);
  refuse('', 1);
  assert.match(await p.harpoon({ action: 'unpin', files: [value(b)] }), /^Unpinned second-pin\.ts\n/);
  await shows([]);
});

test('an update the editor does not take is sent again on its own, once it can take it', { skip }, async () => {
  const a = await file();
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(a)] });
  await shows([value(a)]);
  const original = p.nvim.lua;
  p.nvim.lua = async (code, args = [], options) => {
    if (args[0] === 'set') throw new Error('timed out');
    return original(code, args, options);
  };
  assert.match(await p.harpoon({ action: 'unpin', files: [value(a)] }), /could not be updated \(timed out\)/);
  p.nvim.lua = original;
  await shows([]);
});

test('a burst of changes while the editor is slow goes in a few sends, the last with all of them', { skip }, async () => {
  const reads = [await file(), await file(), await file(), await file(), await file(), await file()];
  const p = await pi();
  const original = p.nvim.lua;
  let sets = 0;
  p.nvim.lua = async (code, args = [], options) => {
    if (args[0] === 'set') { sets++; await delay(100); }
    return original(code, args, options);
  };
  for (const path of reads) await p.result('read', { path });
  await p.told();
  p.nvim.lua = original;
  assert.ok(sets <= 3, `${sets} sends`);
  await shows(reads.map(value).reverse());
});

test('a prompt waits for a blocked editor a second at most, still told what the user did, and the editor catches up', { skip }, async () => {
  const [x, y, r] = [await file(), await file(), await file()];
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(x), value(y)] });
  await remove(x);
  await eventually(async () => (await p.harpoon({ action: 'list' })) === `Pinned now: ${value(y)}`);
  const original = p.nvim.lua;
  p.nvim.lua = async (code, args = [], options) => {
    if (args[0] === 'set') await delay(3000);
    return original(code, args, options);
  };
  await p.result('read', { path: r });
  const started = Date.now();
  assert.match(await p.told() ?? '', /the user removed .+ from their harpoon list/);
  assert.ok(Date.now() - started < 1500, `waited ${Date.now() - started} ms`);
  p.nvim.lua = original;
  await eventually(async () => JSON.stringify(await list()) === JSON.stringify([value(y), value(r)]), 8000);
});

test('a command waits for a blocked editor a second at most, says so, and the editor follows', { skip }, async () => {
  const r = await file();
  const p = await pi();
  await p.result('read', { path: r });
  await shows([value(r)]);
  const original = p.nvim.lua;
  p.nvim.lua = async (code, args = [], options) => {
    if (args[0] === 'set') await delay(3000);
    return original(code, args, options);
  };
  const started = Date.now();
  const said = await p.run('nvim-harpoon-mode', 'writes');
  assert.ok(Date.now() - started < 1500, `waited ${Date.now() - started} ms`);
  assert.match(said, /^mode writes.*could not be updated \(it has not answered within 1000 ms\): it changes once it can$/);
  p.nvim.lua = original;
  await eventually(async () => (await list()).length === 0, 8000);
});

test('a Pi attaching with other code than the editor runs (a reload with changes) replaces it, the Pis and their files kept', { skip }, async () => {
  const [x, y] = [await file(), await file()];
  const one = await pi();
  await one.harpoon({ action: 'pin', files: [value(x)] });
  await shows([value(x)]);
  const hooks = () => lua(`return #require('harpoon')._extensions.listeners`);
  const before = await hooks();
  // As an older version's code: another version, and a layout that does nothing.
  await lua(`local S = package.loaded['nvim_harpoon.v1']; S.version = 'older'; S.reconcile = function() end`);
  const two = await pi();
  await eventually(() => lua(`return package.loaded['nvim_harpoon.v1'].version ~= 'older'`));
  assert.equal(await hooks(), before);
  await one.harpoon({ action: 'pin', files: [value(y)] });
  await shows([value(y), value(x)]);
  assert.equal(await one.harpoon({ action: 'list' }), `Pinned now: ${value(y)}, ${value(x)}`);
  assert.equal(await two.harpoon({ action: 'list' }), 'Pinned now: none');
});

test('with harpoon\'s menu open, a Pi attaching with other code keeps Pi\'s items Pi\'s, and the user\'s edits in the menu are seen', { skip }, async () => {
  const [mine, x, y] = [await file('menu-mine.ts'), await file('menu-x.ts'), await file('menu-y.ts')];
  await add(mine);
  const one = await pi();
  await one.harpoon({ action: 'pin', files: [value(x), value(y)] });
  await shows([value(mine), value(x), value(y)]);
  await lua(`local h = require('harpoon'); h.ui:toggle_quick_menu(h:list())`);
  await lua(`package.loaded['nvim_harpoon.v1'].version = 'older'`);
  await pi();
  await eventually(() => lua(`return package.loaded['nvim_harpoon.v1'].version ~= 'older'`));
  // The user deletes y's line, and closes the menu.
  await lua(`vim.api.nvim_buf_set_lines(0, 0, -1, false, { ... }); require('harpoon').ui:toggle_quick_menu()`, value(mine), value(x));
  await shows([value(mine), value(x)]);
  assert.match(await eventually(() => one.told()), new RegExp(`removed ${value(y)}`));
  assert.equal(await one.harpoon({ action: 'list' }), `Pinned now: ${value(x)}`);
  const data = await saved();
  assert.ok(data.includes(value(mine)) && !data.includes(value(x)), data);
});

test('a Pi whose code fails as it hooks harpoon, replacing other code, takes Pi\'s items out rather than leave them for harpoon to save', { skip }, async () => {
  const [mine, x] = [await file('slip-mine.ts'), await file('slip-x.ts')];
  await add(mine);
  const one = await pi();
  await one.harpoon({ action: 'pin', files: [value(x)] });
  await shows([value(mine), value(x)]);
  const hooks = () => lua(`return #require('harpoon')._extensions.listeners`);
  const before = await hooks();
  // Another version in the editor; this code's patch() fails, as a misspelt module would have it.
  await lua(`package.loaded['nvim_harpoon.v1'].version = 'older'
    _G.slip_list = package.loaded['harpoon.list']
    package.loaded['harpoon.list'] = nil
    package.preload['harpoon.list'] = function() error('slip') end`);
  try {
    await pi();
    await eventually(() => lua(`return package.loaded['nvim_harpoon.v1'].harpoon == nil`));
    await shows([value(mine)]);
    const data = await saved();
    assert.ok(data.includes(value(mine)) && !data.includes(value(x)), data);
  } finally {
    await lua(`package.preload['harpoon.list'] = nil; package.loaded['harpoon.list'] = _G.slip_list; _G.slip_list = nil`);
  }
  // The slip mended: Pi's items laid out again, harpoon hooked once.
  await one.told();
  await shows([value(mine), value(x)]);
  assert.equal(await hooks(), before);
});

test('an update the editor already has is not laid out again; a changed one is', { skip }, async () => {
  const [x, y] = [await file(), await file()];
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(x)] });
  await shows([value(x)]);
  await lua(`local S = package.loaded['nvim_harpoon.v1']; _G.layouts = 0
    local schedule = S.schedule; S.schedule = function() _G.layouts = _G.layouts + 1; return schedule() end`);
  for (let i = 0; i < 5; i++) await p.told();
  assert.equal(await lua(`return _G.layouts`), 0);
  await p.harpoon({ action: 'pin', files: [value(y)] });
  assert.ok(await lua(`return _G.layouts`) > 0);
  await shows([value(y), value(x)]);
});

test('the user clearing the list with harpoon\'s clear(), which fires no event, is told at the next prompt', { skip }, async () => {
  const [x, y] = [await file(), await file()];
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(x), value(y)] });
  await shows([value(x), value(y)]);
  await lua(`require('harpoon'):list():clear()`);
  assert.match(await eventually(() => p.told()), new RegExp(`the user removed .*${value(x)}`));
  assert.equal(await p.harpoon({ action: 'list' }), 'Pinned now: none');
  await shows([]);
});

for (const harpoonFirst of [false, true]) test(`a clear() with no event, then the session ending before the next prompt: the session continued tells it, and the pins stay out (nvim-${harpoonFirst ? 'harpoon' : 'remote'} shut down first)`, { skip }, async () => {
  const x = await file();
  const p = await pi([], { harpoonFirst });
  await p.harpoon({ action: 'pin', files: [value(x)] });
  await shows([value(x)]);
  await lua(`require('harpoon'):list():clear()`);
  await p.shutdown();
  const q = await pi(p.branch);
  assert.match(await q.told() ?? '', new RegExp(`the user removed ${value(x)}`));
  assert.equal(await q.harpoon({ action: 'list' }), 'Pinned now: none');
  await shows([]);
});

test('a clear() with no event, then Pi reconnecting before the next prompt: told, and the pins stay out', { skip }, async () => {
  const x = await file();
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(x)] });
  await shows([value(x)]);
  await lua(`require('harpoon'):list():clear()`);
  await p.run('nvim-remote', 'reconnect');
  assert.match(await eventually(() => p.told()), new RegExp(`the user removed ${value(x)}`));
  assert.equal(await p.harpoon({ action: 'list' }), 'Pinned now: none');
  await shows([]);
});

test('a session shut down while an update fails sends nothing more, and does not end Pi', { skip }, async () => {
  const a = await file();
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [value(a)] });
  const original = p.nvim.lua;
  p.nvim.lua = async (code, args = [], options) => {
    if (args[0] !== 'set') return original(code, args, options);
    await delay(200);
    throw new Error('timed out');
  };
  const crashes: unknown[] = [];
  const crash = (error: unknown) => crashes.push(error);
  process.on('unhandledRejection', crash);
  after(() => process.off('unhandledRejection', crash));
  const unpin = p.harpoon({ action: 'unpin', files: [value(a)] }).catch(() => {});
  await delay(50);
  await p.shutdown();
  await unpin;
  await delay(2500);
  assert.deepEqual(crashes, []);
});

test('a file the user has, however spelled, is theirs: Pi\'s copy of it neither shows, nor takes a slot, nor moves their cursor', { skip }, async () => {
  const [target, other] = [await file('target.ts'), await file('other.ts')];
  await writeFile(target, 'one\ntwo\nthree\nfour\nfive\n');
  await mkdir(join(work, 'sub'), { recursive: true });
  // Pi's pins, newest the user's file at line 3, and one slot for each group.
  const now = Date.now();
  const p = await pi([{ type: 'custom', customType: 'nvim-harpoon', data: {
    ...empty(), settings: { trackedLimit: 1, pinnedLimit: 1 }, pins: { [target]: now, [other]: now - 1 }, lines: { [target]: 3 },
  } }]);
  let before: string | undefined;
  for (const spelling of ['./target.ts', 'sub/../target.ts', target]) {
    // The user's last spelling out, as they would remove it, then this one in.
    if (before) await lua(`require('harpoon'):list():remove({ value = ... })`, before);
    if (before) await shows([value(other)]);
    await lua(`require('harpoon'):list():add({ value = ..., context = { row = 1, col = 0 } })`, spelling);
    before = spelling;
    await p.result('read', { path: other });
    await p.result('read', { path: target });
    await shows([spelling, value(other)]);
    assert.equal(await lua(`vim.cmd.enew(); require('harpoon'):list():select(1); return vim.fn.line('.')`), 1);
  }
});

test('a $NAME in a file\'s name is part of it, the environment having that variable or not', { skip }, async () => {
  const [literal, expanded] = [await file('$NVIM_HARPOON_TEST.ts'), await file('expanded.ts')];
  await writeFile(literal, 'literal\none\ntwo\n');
  await writeFile(expanded, 'decoy\none\ntwo\n');
  await lua(`vim.env.NVIM_HARPOON_TEST = 'expanded'`);
  after(() => lua(`vim.env.NVIM_HARPOON_TEST = nil`));
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [{ file: literal, line: 2 }, expanded] });
  await shows([value(literal), value(expanded)]);
  assert.deepEqual(await lua(`vim.cmd.enew(); require('harpoon'):list():select(1)
    return { vim.api.nvim_get_current_line(), vim.fn.line('.') }`), ['one', 2]);
  // Removing it, Pi is told of that file.
  await remove(literal);
  await shows([value(expanded)]);
  assert.match(await eventually(() => p.told()), new RegExp(`removed \\$NVIM_HARPOON_TEST\\.ts from`));
});

test('with the editor in /, a user\'s file Pi touches stays theirs, listed and saved, after Pi too', { skip }, async () => {
  const [a, b] = [await file(), await file()];
  await lua(`vim.api.nvim_set_current_dir('/')`);
  try {
    // From /, harpoon's values are the paths without their first slash.
    const rooted = (path: string) => path.slice(1);
    await add(a);
    await shows([rooted(a)]);
    const p = await pi();
    await p.result('read', { path: a });
    assert.match(await p.harpoon({ action: 'pin', files: [a] }), /Already in the user's own list/);
    await p.harpoon({ action: 'pin', files: [b] });
    await shows([rooted(a), rooted(b)]);
    assert.match(await saved(), new RegExp(basename(a).replace('.', '\\.')));
    await p.shutdown();
    p.nvim.close();
    running.delete(p);
    await eventually(async () => !(await lua(`return package.loaded['nvim_harpoon.v1'] ~= nil`)));
    await shows([rooted(a)]);
    assert.match(await saved(), new RegExp(basename(a).replace('.', '\\.')));
  } finally {
    await lua(`vim.api.nvim_set_current_dir(...)`, work);
  }
});

test('with the menu of another directory\'s list open, a user\'s file in this one is still theirs', { skip }, async () => {
  const [there, here] = [await file('same.ts'), await file('next/same.ts')];
  const next = join(work, 'next');
  const cd = (path: string) => lua(`vim.api.nvim_set_current_dir(...)`, path);
  await cd(next);
  try {
    await add(here);
    await cd(work);
    const p = await pi();
    await p.harpoon({ action: 'pin', files: [there] });
    await shows(['same.ts']);
    await lua(`local h = require('harpoon'); h.ui:toggle_quick_menu(h:list())`);
    await cd(next);
    assert.match(await p.harpoon({ action: 'pin', files: [here] }), /Already in the user's own list/);
    assert.match(await p.harpoon({ action: 'list' }), /Pinned now: same\.ts$/m);
    await lua(`require('harpoon').ui:toggle_quick_menu()`);
  } finally {
    await lua(`require('harpoon'):list():clear()`);
    await cd(work);
  }
});

test('rows of Pi\'s deleted in the menu stay out, and Pi is told, though the menu closes in another directory', { skip }, async () => {
  const [mine, pinned, tracked] = [await file(), await file(), await file()];
  await mkdir(join(work, 'elsewhere'), { recursive: true });
  await add(mine);
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [pinned] });
  await p.result('read', { path: tracked });
  await shows([value(mine), value(pinned), value(tracked)]);
  await lua(`local h = require('harpoon'); h.ui:toggle_quick_menu(h:list())
    vim.api.nvim_buf_set_lines(0, 1, -1, false, {})
    vim.api.nvim_set_current_dir(...)
    h.ui:toggle_quick_menu()`, join(work, 'elsewhere'));
  try {
    assert.match(await eventually(() => p.told()), new RegExp(`removed .*${value(pinned)}`));
    assert.match(await p.harpoon({ action: 'list' }), /Pinned now: none/);
  } finally {
    await lua(`vim.api.nvim_set_current_dir(...)`, work);
  }
  await p.fire('before_agent_start');
  await shows([value(mine)]);
});

test('after a change of directory, what the user did to the old list is of its own files, not the same names here', { skip }, async () => {
  const [mine, keep, taken] = [await file('same.ts'), await file('keep.ts'), await file('taken.ts')];
  const [same, other] = [await file('next/same.ts'), await file('next/taken.ts')];
  const next = join(work, 'next');
  await add(mine);
  await add(keep);
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [same, other, taken] });
  await shows(['same.ts', 'keep.ts', 'next/same.ts', 'next/taken.ts', 'taken.ts']);
  try {
    // Their own file removed in the menu, closed here.
    await lua(`local h = require('harpoon'); h.ui:toggle_quick_menu(h:list())
      vim.api.nvim_buf_set_lines(0, 0, 1, false, {})
      vim.api.nvim_set_current_dir(...)
      h.ui:toggle_quick_menu()`, next);
    await lua(`vim.api.nvim_set_current_dir(...)`, work);
    await shows(['keep.ts', 'next/same.ts', 'next/taken.ts', 'taken.ts']);
    // Pi's file taken, the directory changed before Pi lays the list out again.
    await lua(`local path, dir = ...
      vim.cmd.edit(vim.fn.fnameescape(path)); require('harpoon'):list():add()
      vim.api.nvim_set_current_dir(dir)`, taken, next);
    assert.match(await eventually(() => p.told()), /added taken\.ts to/);
    assert.match(await p.harpoon({ action: 'list' }), /Pinned now: next\/same\.ts, next\/taken\.ts$/m);
  } finally {
    await lua(`vim.api.nvim_set_current_dir(...)`, work);
  }
});

test('a pin replaced in the menu by the user\'s own spelling of it is said to be taken, not removed', { skip }, async () => {
  const [mine, x] = [await file(), await file()];
  await add(mine);
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [x] });
  await shows([value(mine), value(x)]);
  await lua(`local h = require('harpoon'); h.ui:toggle_quick_menu(h:list())
    vim.api.nvim_buf_set_lines(0, 1, 2, false, { './' .. ... })
    h.ui:toggle_quick_menu()`, value(x));
  const told = await eventually(() => p.told());
  assert.match(told, new RegExp(`added ${value(x)} to their own part`));
  assert.doesNotMatch(told, /removed/);
  await shows([value(mine), `./${value(x)}`]);
});

test('with no Pi attached, Neovim keeps nothing for Pi: a removal in a menu closing then is not known to its session, back', { skip }, async () => {
  const [mine, x, y] = [await file(), await file(), await file()];
  await add(mine);
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [y] });
  await p.harpoon({ action: 'pin', files: [x] });
  await p.fire('agent_end');
  await shows([value(mine), value(x), value(y)]);
  await lua(`local h = require('harpoon'); h.ui:toggle_quick_menu(h:list())
    vim.api.nvim_buf_set_lines(0, 1, 2, false, {})`);
  await p.shutdown();
  p.nvim.close();
  running.delete(p);
  await eventually(async () => await lua(`local S = package.loaded['nvim_harpoon.v1']; return S ~= nil and next(S.pis) == nil`));
  await lua(`require('harpoon').ui:toggle_quick_menu()`);
  await eventually(async () => !(await lua(`return package.loaded['nvim_harpoon.v1'] ~= nil`)));
  await shows([value(mine)]);
  // Its session back: as it was saved, x too, and told nothing.
  const back = await pi(p.branch);
  await shows([value(mine), value(x), value(y)]);
  assert.equal(await back.told(), undefined);
});

test('a clear, mode, limit or config change the editor does not take is sent once more, and said if that fails too', { skip }, async () => {
  const [a, b] = [await file(), await file()];
  const p = await pi();
  // The editor refusing the next `fails` updates.
  const refuse = (fails: number) => {
    const lua = p.nvim.lua;
    p.nvim.lua = async (code, args = [], options) => {
      if (fails > 0 && args[0] === 'set') {
        fails--;
        throw new Error('refused');
      }
      return lua(code, args, options);
    };
  };
  const config = join(dir, 'agent', 'nvim-harpoon.json');
  try {
    await p.result('read', { path: a });
    await p.result('write', { path: b });
    await shows([value(b), value(a)]);
    refuse(1);
    assert.equal(await p.run('nvim-harpoon-mode', 'writes'), 'mode writes (this session)');
    await shows([value(b)]);
    refuse(2);
    assert.equal(await p.run('nvim-harpoon-mode', 'all'),
      "mode all (this session) for Pi, but the editor's list could not be updated (refused): it changes once it can");
    await shows([value(b)]);
    refuse(2);
    assert.match(await p.run('nvim-harpoon-limit', 'tracked 1'), /^trackedLimit 1 \(this session\) for Pi, but .*\(refused\)/);
    refuse(2);
    assert.match(await p.run('nvim-harpoon-config', 'pinnedLimit 3'), /^pinnedLimit 3, in .* for Pi, but .*\(refused\)/);
    refuse(2);
    assert.equal(await p.run('nvim-harpoon-clear', 'tracked'),
      "Cleared Pi's tracked files from the harpoon list for Pi, but the editor's list could not be updated (refused): they go from it once it can");
    // The next update shows them all.
    await p.fire('before_agent_start');
    await shows([]);
  } finally {
    await rm(config, { force: true });
  }
});

test('a Neovim command the editor does not take says why, as a warning, in what fits', { skip }, async () => {
  const p = await pi();
  // Its own first send settled, so as not to take a refusal meant for the command's.
  await p.fire('before_agent_start');
  let fails = 0;
  const lua_ = p.nvim.lua;
  p.nvim.lua = async (code, args = [], options) => {
    if (fails > 0 && args[0] === 'set') {
      fails--;
      throw new Error('refused');
    }
    return lua_(code, args, options);
  };
  // What the editor says, and at what level; a message line too short for the whole.
  await lua(`_G.said, _G.notify = {}, vim.notify
    vim.notify = function(text, level) table.insert(_G.said, { text, level }) end
    _G.columns, vim.o.columns = vim.o.columns, 80`);
  const said = () => eventually(async () => (await lua(`return table.remove(_G.said, 1)`)) as [string, number] | undefined);
  try {
    fails = 2;
    await lua(`vim.cmd('PiHarpoonMode writes')`);
    assert.deepEqual(await said(), ["mode writes: the editor's list could not be updated (refused)", 3]);
    await lua(`vim.cmd('PiHarpoonMode all')`);
    assert.deepEqual(await said(), ['mode all (this session)', 2]);
  } finally {
    await lua(`vim.notify, vim.o.columns, _G.said, _G.notify, _G.columns = _G.notify, _G.columns, nil, nil, nil`);
  }
});

test('a file with a newline in its name, which harpoon cannot list, is neither tracked nor pinned: the menu still opens', { skip }, async () => {
  const [mine, read, asked, kept] = [await file('mine.ts'), await file('a\nb.ts'), await file('c\nd.ts'), await file('e\nf.ts')];
  await add(mine);
  const p = await pi([{ type: 'custom', customType: 'nvim-harpoon', data: { ...empty(), pins: { [kept]: Date.now() } } }]);
  await p.result('read', { path: read });
  assert.equal(await p.harpoon({ action: 'pin', files: [asked] }),
    'Not pinned, as harpoon cannot list a name with a newline: "c\\nd.ts"\nPinned now: none');
  assert.equal(await p.harpoon({ action: 'unpin', files: [asked] }), 'Not pinned: "c\\nd.ts"\nPinned now: none');
  await shows(['mine.ts']);
  await lua(`local h = require('harpoon'); h.ui:toggle_quick_menu(h:list()); h.ui:toggle_quick_menu()`);
  await shows(['mine.ts']);
  assert.match(await saved(), /mine\.ts/);
});

test('a saved path that is not absolute, not one Pi saves, is not restored, though a file by it is here', { skip }, async () => {
  const [here, x] = [await file(), await file()];
  const p = await pi([{ type: 'custom', customType: 'nvim-harpoon', data: { ...empty(), pins: { [relative(process.cwd(), here)]: Date.now(), [x]: Date.now() - 1 } } }]);
  await shows([value(x)]);
  assert.equal(await p.harpoon({ action: 'list' }), `Pinned now: ${value(x)}`);
});

test('harpoon reloaded while Pi is attached: Pi\'s files go to the new one, and the old one is let go', { skip }, async () => {
  const [mine, x, y] = [await file('mine.ts'), await file('x.ts'), await file('y.ts')];
  await add(mine);
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [x] });
  await shows(['mine.ts', 'x.ts']);
  await saved();
  await lua(`_G.old_list = require('harpoon.list')
    require('plenary.reload').reload_module('harpoon')
    require('harpoon'):setup({ settings = { save_on_toggle = true } })`);
  await p.harpoon({ action: 'pin', files: [y] });
  await shows(['mine.ts', 'y.ts', 'x.ts']);
  assert.doesNotMatch(await saved(), /[xy]\.ts/);
  assert.equal(await lua(`local old = _G.old_list; _G.old_list = nil
    return debug.getinfo(old.add, 'S').source:find('/harpoon/lua/harpoon/') ~= nil`), true);
});

test('a config file starting with a byte-order mark is read, and changed, as one without', { skip }, async () => {
  const path = join(dir, 'agent', 'nvim-harpoon.json');
  await writeFile(path, `\uFEFF${JSON.stringify({ pinnedLimit: 1 })}`);
  after(() => rm(path, { force: true }));
  const [a, b] = [await file(), await file()];
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [b, a] });
  await shows([value(b)]);
  assert.equal(await p.run('nvim-harpoon-config', 'pinnedLimit 2'), `pinnedLimit 2, in ${path}`);
  await shows([value(b), value(a)]);
  await rm(path);
});

test('a session with far more entries than Pi keeps starts, its files gone or not', { skip }, async () => {
  const kept = await file();
  const reads = Object.fromEntries(Array.from({ length: 300_000 }, (_, i) => [`/nonexistent/r${i}`, i]));
  await pi([{ type: 'custom', customType: 'nvim-harpoon', data: { ...empty(), reads: { ...reads, [kept]: Date.now() } } }]);
  await shows([value(kept)]);
});

// The editor answering `action` (inspect, set) only after `ms`.
function slow(p: { nvim: Remote }, action: string, ms: number) {
  const lua = p.nvim.lua.bind(p.nvim);
  p.nvim.lua = (async (code: string, args: unknown[] = [], ...rest: unknown[]) => {
    if (args[0] === action) await delay(ms);
    return (lua as any)(code, args, ...rest);
  }) as typeof p.nvim.lua;
  return () => { p.nvim.lua = lua; };
}

test('a pin waiting on the editor when the session switches pins nothing, in either session', { skip }, async () => {
  const [x, y] = [await file(), await file()];
  const p = await pi();
  await p.fire('before_agent_start');
  const fast = slow(p, 'inspect', 300);
  const pinning = p.harpoon({ action: 'pin', files: [x] });
  await delay(50);
  p.branch.splice(0, Infinity, { type: 'custom', customType: 'nvim-harpoon', data: { ...empty(), pins: { [y]: Date.now() } } });
  await p.fire('session_start');
  await assert.rejects(pinning, /The session changed while pinning: nothing was pinned/);
  fast();
  assert.equal(await p.harpoon({ action: 'list' }), `Pinned now: ${value(y)}`);
  await shows([value(y)]);
});

test('a pin or unpin cancelled while the editor is slow stops waiting at once, saying what was done', { skip }, async () => {
  const [x, y] = [await file(), await file()];
  const p = await pi();
  await p.harpoon({ action: 'pin', files: [y] });
  let fast = slow(p, 'inspect', 5000);
  let stop = new AbortController();
  setTimeout(() => stop.abort(), 50);
  let started = Date.now();
  await assert.rejects(p.harpoon({ action: 'pin', files: [x] }, stop.signal), /^Error: Cancelled: nothing was pinned$/);
  assert.ok(Date.now() - started < 1000);
  fast();
  assert.equal(await p.harpoon({ action: 'list' }), `Pinned now: ${value(y)}`);
  fast = slow(p, 'set', 1500);
  stop = new AbortController();
  setTimeout(() => stop.abort(), 50);
  started = Date.now();
  await assert.rejects(p.harpoon({ action: 'unpin', files: [y] }, stop.signal),
    new RegExp(`^Error: Cancelled while the editor was updated: unpinned ${value(y)} for Pi, gone from it once it can$`));
  assert.ok(Date.now() - started < 1000);
  fast();
  await shows([]);
});

// Last: should it fail, the stamps of the tests after it would be stuck too.
test('times past what a Date can hold are given again after the others, in order: later pins go on top, and restore again', { skip }, async () => {
  const [a, b, c, d, old, older] = [await file(), await file(), await file(), await file(), await file(), await file()];
  const p = await pi([{ type: 'custom', customType: 'nvim-harpoon', data: { ...empty(), pins: { [a]: 1e300, [d]: 2 ** 53, [old]: 2000, [older]: 1000 } } }]);
  await p.harpoon({ action: 'pin', files: [b] });
  await p.harpoon({ action: 'pin', files: [c] });
  const order = [c, b, a, d, old, older].map(value);
  await shows(order);
  await p.shutdown();
  p.nvim.close();
  running.delete(p);
  await pi(p.branch);
  await shows(order);
});
