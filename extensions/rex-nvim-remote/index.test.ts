import assert from 'node:assert/strict';
import { after, afterEach, test } from 'node:test';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { launch } from '../nvim-service/service.mjs';
import { useRemote, type Remote } from '../nvim-remote/api.ts';
import register from './index.ts';

const editors = [launch({ cwd: '/tmp', init: 'NONE', graceMs: 100, killMs: 300 }), launch({ cwd: '/tmp', init: 'NONE', graceMs: 100, killMs: 300 })];
const [first, second] = await Promise.all(editors.map(e => e.ready));
after(() => Promise.all(editors.map(e => e.stop())));

// A `rex` that answers `pi_nvim` with $FAKE_REX_REPLY.
const bin = mkdtempSync(join(tmpdir(), 'fake-rex-'));
after(() => rmSync(bin, { recursive: true, force: true }));
writeFileSync(join(bin, 'rex'), '#!/bin/sh\nprintf "%s" "$FAKE_REX_REPLY"\n');
chmodSync(join(bin, 'rex'), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;

const answer = (editor?: { pid: number }) => { process.env.FAKE_REX_REPLY = JSON.stringify(editor ? { pid: editor.pid } : {}); };
const clean = () => {
  delete process.env.NVIM; delete process.env.PI_NVIM_REMOTE;
  process.env.REX_BLOCK = 'block:agent';
  answer(first);
};
clean();
afterEach(clean);

type Command = { handler(args: string, ctx: object): Promise<void> };

function fakePi() {
  const bus = new EventEmitter(), hooks = new EventEmitter();
  const commands: Record<string, Command> = {}, notes: [string, string | undefined][] = [];
  const pi = {
    events: { on: (channel: string, handler: (data: unknown) => void) => bus.on(channel, handler), emit: (channel: string, data: unknown) => bus.emit(channel, data) },
    on: (event: string, handler: () => void) => hooks.on(event, handler),
    registerCommand: (name: string, command: Command) => { commands[name] = command; },
  } as unknown as ExtensionAPI;
  const ctx = { cwd: '/work', hasUI: true, ui: { setStatus() {}, notify: (text: string, type?: string) => notes.push([text, type]) } };
  const fire = (event: string) => Promise.all(hooks.listeners(event).map(handler => handler({}, ctx)));
  const ready = () => new Promise<Remote>(resolve => bus.once('nvim-remote:ready', value => resolve(value as Remote)));
  return { pi, commands, notes, ctx, fire, ready };
}

test('outside Rex, or in a Neovim terminal (nvim-remote attaches there), it does nothing', () => {
  delete process.env.REX_BLOCK;
  const outside = fakePi();
  register(outside.pi);
  assert.deepEqual(outside.commands, {});

  process.env.REX_BLOCK = 'block:agent';
  process.env.NVIM = first.socket;
  const inNvim = fakePi();
  register(inNvim.pi);
  assert.deepEqual(inNvim.commands, {});
});

test('in a Rex pane it attaches to the Neovim Rex names, finding its socket by pid, for extensions built on nvim-remote', async () => {
  const fake = fakePi();
  const nvim = useRemote(fake.pi);
  register(fake.pi);
  const ready = fake.ready();
  await fake.fire('session_start');
  const remote = await ready;
  assert.equal(remote.info.socket, first.socket);
  assert.equal(remote.info.terminal, undefined);
  assert.equal(nvim(), remote);
  assert.equal(await remote.lua('return remote.cwd'), '/work');
  await fake.fire('session_shutdown');
});

test('a Pi started by it stays out of its editor', () => {
  process.env.PI_NVIM_REMOTE = '1:rex:block:agent';
  const nested = fakePi();
  register(nested.pi);
  assert.deepEqual(nested.commands, {});
});

test('before a prompt it follows the agent to another Neovim, and stays put otherwise', async () => {
  const fake = fakePi();
  const nvim = useRemote(fake.pi);
  register(fake.pi);
  const ready = fake.ready();
  await fake.fire('session_start');
  const before = await ready;

  await fake.fire('before_agent_start');
  assert.equal(nvim(), before);

  answer(second);
  await fake.fire('before_agent_start');
  assert.equal(before.closed, true);
  assert.equal(nvim()?.info.socket, second.socket);

  answer(); // The agent's Neovim is gone: keep what there is.
  const current = nvim();
  await fake.fire('before_agent_start');
  assert.equal(nvim(), current);
  await fake.fire('session_shutdown');
});

test('in a Rex pane with no Neovim it stays quiet until asked', async () => {
  answer();
  const fake = fakePi();
  register(fake.pi);
  await fake.fire('session_start');
  await fake.commands['nvim-remote'].handler('', fake.ctx);
  assert.deepEqual(fake.notes, [['Not attached to Neovim: no Neovim found. Run /nvim-remote reconnect.', 'warning']]);
  await fake.fire('session_shutdown');
});

test('a Neovim with a TUI is found by the server its pid started', async () => {
  // As since 0.10: Rex sees the TUI's pid; the socket is its --embed child's.
  const { spawn } = await import('node:child_process');
  const socket = join(bin, 'tui.sock');
  const tui = spawn('sh', ['-c', `nvim --clean --headless --listen ${socket} & wait`], { detached: true, stdio: 'ignore' });
  after(() => process.kill(-tui.pid!));
  const { socketOf } = await import('./index.ts');
  for (let i = 0; i < 100 && await socketOf(tui.pid!) !== socket; i++) await new Promise(r => setTimeout(r, 30));
  assert.equal(await socketOf(tui.pid!), socket);
});

test("a plugin's own socket, listed before Neovim's server, is passed over", async () => {
  const { spawn, execFileSync } = await import('node:child_process');
  const plugin = join(bin, 'plugin.sock'), server = join(bin, 'server.sock');
  // The server's socket is closed and opened again after the plugin's, so lsof lists the plugin's first.
  const setup = `vim.fn.serverstop(vim.v.servername); P = vim.uv.new_pipe(); P:bind('${plugin}'); P:listen(1, function() end); vim.fn.serverstart('${server}')`;
  const nvim = spawn('nvim', ['--clean', '--headless', '-c', `lua ${setup}`], { stdio: 'ignore' });
  after(() => nvim.kill());
  const { socketOf } = await import('./index.ts');
  for (let i = 0; i < 100 && await socketOf(nvim.pid!) !== server; i++) await new Promise(r => setTimeout(r, 30));
  const listed = execFileSync('lsof', ['-a', '-p', String(nvim.pid), '-U', '-Fn'], { encoding: 'utf8' }).split('\n').filter(l => l.startsWith('n/'));
  assert.equal(listed[0], `n${plugin}`);
  assert.equal(await socketOf(nvim.pid!), server);
});

test('a socket path lsof escapes is found as it is on disk', async () => {
  const { spawn } = await import('node:child_process');
  const dir = mkdtempSync('/tmp/rnr-'); // Short: socket paths are limited to about 104 bytes.
  after(() => rmSync(dir, { recursive: true, force: true }));
  const { socketOf } = await import('./index.ts');
  const names = ['back\\slash', 'line\nbreak', 'tab\there', 'ctl\x01a', 'caret^Ax', 'del\x7fx', 'lit\\nx', 'hi éλ', 'nel\u0085x',
    // A literal ^X beside a control character lsof also writes as ^X, and an escaped directory.
    'lit^A-ctl\x02', 'ctl\x01-lit^B', 'lit^^-esc\x1b', 'd^A\x01/s'];
  await Promise.all(names.map(async (name, i) => {
    const socket = join(dir, `${i}${name}`);
    mkdirSync(dirname(socket), { recursive: true });
    const nvim = spawn('nvim', ['--clean', '--headless', '--listen', socket], { stdio: 'ignore' });
    after(() => nvim.kill());
    for (let n = 0; n < 100 && await socketOf(nvim.pid!) !== socket; n++) await new Promise(r => setTimeout(r, 30));
    assert.equal(await socketOf(nvim.pid!), socket, JSON.stringify(name));
  }));
});

test("a literal ^ socket in a directory that can't be listed, only passed through, is found", async () => {
  const { spawn } = await import('node:child_process');
  const { chmodSync: chmod, readdirSync } = await import('node:fs');
  const dir = mkdtempSync('/tmp/rnr-');
  after(() => { chmod(dir, 0o700); rmSync(dir, { recursive: true, force: true }); });
  const socket = join(dir, 'n^A.sock');
  const nvim = spawn('nvim', ['--clean', '--headless', '--listen', socket], { stdio: 'ignore' });
  after(() => nvim.kill());
  const { socketOf } = await import('./index.ts');
  for (let n = 0; n < 100 && await socketOf(nvim.pid!) !== socket; n++) await new Promise(r => setTimeout(r, 30));
  chmod(dir, 0o300);
  assert.throws(() => readdirSync(dir), { code: 'EACCES' });
  assert.equal(await socketOf(nvim.pid!), socket);
});
