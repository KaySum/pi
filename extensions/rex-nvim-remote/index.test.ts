import assert from 'node:assert/strict';
import { after, afterEach, test } from 'node:test';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { launch } from '../nvim-service/service.mjs';
import { useRemote, type Remote } from '../nvim-remote/api.ts';
import register from './index.ts';

const editors = [launch({ cwd: '/tmp', init: 'NONE', graceMs: 100, killMs: 300 }), launch({ cwd: '/tmp', init: 'NONE', graceMs: 100, killMs: 300 })];
const [first, second] = await Promise.all(editors.map(async e => (await e.ready).socket));
after(() => Promise.all(editors.map(e => e.stop())));

// A `rex` that answers `agent_nvim` with $FAKE_REX_REPLY.
const bin = mkdtempSync(join(tmpdir(), 'fake-rex-'));
after(() => rmSync(bin, { recursive: true, force: true }));
writeFileSync(join(bin, 'rex'), '#!/bin/sh\nprintf "%s" "$FAKE_REX_REPLY"\n');
chmodSync(join(bin, 'rex'), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;

const answer = (socket?: string) => { process.env.FAKE_REX_REPLY = JSON.stringify(socket ? { socket } : {}); };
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
  process.env.NVIM = first;
  const inNvim = fakePi();
  register(inNvim.pi);
  assert.deepEqual(inNvim.commands, {});
});

test('in an agent split it attaches to the Neovim Rex names, for extensions built on nvim-remote', async () => {
  const fake = fakePi();
  const nvim = useRemote(fake.pi);
  register(fake.pi);
  const ready = fake.ready();
  await fake.fire('session_start');
  const remote = await ready;
  assert.equal(remote.info.socket, first);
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
  assert.equal(nvim()?.info.socket, second);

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
