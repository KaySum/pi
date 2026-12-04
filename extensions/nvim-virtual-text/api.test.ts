import assert from 'node:assert/strict';
import { after, afterEach, test } from 'node:test';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { launch } from '../nvim-service/service.mjs';
import { createScreen } from '../nvim-service/screen.mjs';
import { attach, connect } from '../nvim-remote/remote.ts';
import { virtualText } from './api.ts';

const service = launch({ cwd: '/tmp', init: 'NONE', graceMs: 100, killMs: 300 });
const { socket } = await service.ready;
after(() => service.stop());
const editor = await connect(socket); // The user.
after(() => editor.close());
const lua = (code: string, ...args: unknown[]): Promise<any> => editor.request('nvim_exec_lua', [code, args]);
const remote = await attach(socket, { onError: () => {} });
after(() => remote.close());

const dir = await realpath(await mkdtemp(join(tmpdir(), 'nvim-virtual-text-')));
after(() => rm(dir, { recursive: true, force: true }));
let files = 0;
async function file(text = 'one\ntwo\nthree\n') {
  const path = join(dir, `file-${++files}.txt`);
  await writeFile(path, text);
  return path;
}

const text = virtualText(remote, 'test');
afterEach(async () => {
  await text.clear();
  await lua('vim.cmd("silent! only | silent! %bwipeout!")');
});

type Extmark = [id: number, row: number, col: number, details: Record<string, any>];
/** The extmarks of `group` in the buffer of `path`; none if there is no such buffer. */
const extmarks = (path: string, group = 'test'): Promise<Extmark[]> => lua(`local path, group = ...
  local ns, buf = vim.api.nvim_get_namespaces()['nvim-virtual-text.${remote.channel}.' .. group], vim.fn.bufnr(path)
  return buf == -1 and {} or vim.api.nvim_buf_get_extmarks(buf, ns, 0, -1, { details = true })`, path, group);
/** Those that show text: [row, col, details]. */
const shown = async (path: string, group?: string) =>
  (await extmarks(path, group)).filter(m => m[3].virt_text || m[3].virt_lines).map(([, row, col, details]) => [row, col, details] as const);
const words = (line: string[][]) => line.map(chunk => chunk[0]).join('');
const open = (path: string) => lua('vim.cmd.edit(...)', path);

test('text goes where it is asked to, in the highlights given', async () => {
  const path = await file();
  const ids = await text.place([
    { path, line: 1, text: 'after', hl: 'PiVirtualTextInfo' },
    { path, line: 2, col: 1, text: [['in', 'ErrorMsg'], ['line']], position: 'inline' },
    { path, line: 3, text: 'right', position: 'right' },
    { path, line: 3, text: 'aligned\nacross', position: 40 },
  ]);
  assert.equal(ids.length, 4);
  const found = await shown(path);
  const [eol, inline, right, column] = ['eol', 'inline', 'right_align', 'win_col'].map(pos => found.find(m => m[2].virt_text_pos === pos)!);
  assert.deepEqual([eol[0], eol[2].virt_text, eol[2].virt_text_pos], [0, [['after', 'PiVirtualTextInfo']], 'eol']);
  assert.deepEqual([inline[0], inline[1], inline[2].virt_text, inline[2].virt_text_pos], [1, 1, [['in', 'ErrorMsg'], ['line', 'PiVirtualText']], 'inline']);
  assert.equal(right[2].virt_text_pos, 'right_align');
  assert.deepEqual([column[2].virt_text_win_col, words(column[2].virt_text)], [40, 'aligned across']);
  // A file the user has not opened is loaded, not listed.
  assert.deepEqual(await lua('local b = vim.fn.bufnr(...); return { vim.api.nvim_buf_is_loaded(b), vim.bo[b].buflisted }', path), [true, false]);
});

test('lines above and below, split at newlines, below the last line marked', async () => {
  const path = await file();
  await text.place([
    { path, line: 1, text: 'first\nsecond', position: 'above' },
    { path, line: 1, endLine: 2, text: 'under', position: 'below', highlight: 'Visual' },
  ]);
  const [above, below] = await shown(path);
  assert.deepEqual([above[2].virt_lines, above[2].virt_lines_above], [[[['first', 'PiVirtualText']], [['second', 'PiVirtualText']]], true]);
  assert.equal(below[0], 1);
  const span = (await extmarks(path)).find(m => m[3].hl_group)!;
  assert.deepEqual([span[1], span[3].end_row, span[3].hl_eol], [0, 2, true]);
});

test('a span of characters, and a sign by the line', async () => {
  const path = await file('let answer = 42\n');
  await text.place({ path, line: 1, col: 4, endCol: 10, highlight: 'Search', sign: ['▶', 'WarningMsg'] });
  const found = await extmarks(path);
  const [, row, col, span] = found.find(m => m[3].hl_group)!;
  assert.deepEqual([row, col, span.end_row, span.end_col, span.hl_eol], [0, 4, 0, 10, false]);
  const [, signRow, , sign] = found.find(m => m[3].sign_text)!;
  assert.deepEqual([signRow, sign.sign_text.trim(), sign.sign_hl_group], [0, '▶', 'WarningMsg']);
});

/** The editor's screen as the user sees it, 60 by 8, while `work` runs; `resize` resizes it. */
async function screen<T>(work: (rows: () => Promise<string[]>, resize: (width: number, height: number) => Promise<unknown>) => Promise<T>) {
  const ui = await connect(socket);
  const grid = createScreen();
  ui.on('redraw', (...batches: unknown[]) => grid.apply(batches));
  try {
    await ui.request('nvim_ui_attach', [60, 8, { ext_linegrid: true }]);
    return await work(
      async () => { await lua('vim.cmd.redraw()'); await delay(50); return grid.lines(); },
      (width, height) => ui.request('nvim_ui_try_resize', [width, height]),
    );
  } finally { ui.close(); }
}

test('a sign shows by its first line only, however many it marks', async () => {
  const path = await file('a\ntarget\nb\nc\n');
  await open(path);
  await text.place({ path, line: 2, endLine: 3, sign: '!', highlight: 'Visual' });
  const rows = await screen(rows => rows());
  assert.deepEqual(rows.slice(0, 4).map(row => row.trimEnd()), ['  a', '! target', '  b', '  c']);
});

test('numberHl and lineHl color the line numbers and whole rows of the lines marked, no more', async () => {
  const path = await file('a\nb\nc\nd\n');
  await open(path);
  await lua('vim.wo.number = true');
  await text.place({ path, line: 2, endLine: 3, numberHl: { fg: '#ff0000' }, lineHl: { bg: '#203040' } });
  const [, , , gutter] = (await extmarks(path)).find(m => m[3].number_hl_group)!;
  assert.match(gutter.line_hl_group, /^PiVirtualText_/);
  await screen(async rows => {
    await rows();
    // Screen attributes: the number column (col 1), and a cell past the text (col 20), rows 1-4.
    const attrs = await lua('local out = {} for row = 1, 4 do out[row] = { vim.fn.screenattr(row, 1), vim.fn.screenattr(row, 20) } end return out');
    const [plain, second, third, fourth] = attrs;
    assert.deepEqual(fourth, plain); // The line after is not marked.
    assert.deepEqual(second, third);
    assert.notEqual(second[0], plain[0]); // Its number,
    assert.notEqual(second[1], plain[1]); // and the row beyond its text.
  });
  await lua('vim.wo.number = false');
});

test('a gutter whose last line is deleted colors only what is left, not the line after', async () => {
  for (const extra of [{}, { text: 'note' }]) {
    for (const color of [{ numberHl: { fg: '#ff0000', bold: true } }, { lineHl: { bg: '#123456' } }]) {
      const path = await file('head\nfirst\nsecond\ntail\n');
      await open(path);
      await lua('vim.wo.number = true');
      await text.place({ path, line: 2, endLine: 3, ...color, ...extra });
      await screen(async rows => {
        await lua('vim.cmd("normal! 3Gdd")');
        await rows();
        // Rows on screen: head, first (marked), tail (not). The number column, and past the text.
        const [head, first, tail] = await lua('local out = {} for row = 1, 3 do out[row] = { vim.fn.screenattr(row, 1), vim.fn.screenattr(row, 30) } end return out');
        assert.deepEqual(tail, head, JSON.stringify({ color, extra }));
        assert.notDeepEqual(first, head, JSON.stringify({ color, extra }));
      });
      assert.deepEqual((await text.list()).map(m => [m.line, m.endLine]), [[2, 2]]);
      await lua('vim.wo.number = false');
      await text.clear();
    }
  }
});

test('indent lines up with the code, and wrap breaks at spaces', async () => {
  const path = await file('top\n\t  nested\n');
  await lua('vim.o.tabstop = 4');
  await text.place([
    { path, line: 2, text: 'about nested', position: 'above', indent: true },
    { path, line: 1, text: 'one two three four five', position: 'below', indent: 2, wrap: 12 },
  ]);
  const [[, , below], [, , above]] = await shown(path);
  assert.deepEqual(above.virt_lines, [[['      '], ['about nested', 'PiVirtualText']]]);
  assert.deepEqual(below.virt_lines.map(words), ['  one two ', '  three four ', '  five']);
});

test('wrap keeps a word whole across highlights', async () => {
  const path = await file();
  await text.place({ path, line: 1, text: [['hel', 'Title'], ['lo world', 'ErrorMsg']], position: 'below', wrap: 4 });
  const [[, , details]] = await shown(path);
  assert.deepEqual(details.virt_lines, [[['hel', 'Title'], ['lo ', 'ErrorMsg']], [['world', 'ErrorMsg']]]);
});

test('wrap measures tabs where they fall, so text that fits stays on one line', async () => {
  for (const tabstop of [2, 4, 8]) {
    const path = await file();
    await lua('local path, tabstop = ...; local b = vim.fn.bufadd(path); vim.fn.bufload(b); vim.bo[b].tabstop = tabstop', path, tabstop);
    const width = await lua('return vim.api.nvim_buf_call(vim.fn.bufnr(...), function() return vim.fn.strdisplaywidth("a\\tb") end)', path);
    await text.place([
      { path, line: 1, text: 'a\tb', position: 'below', wrap: width },
      { path, line: 2, text: 'a\tb', position: 'below', wrap: width - 1 },
    ]);
    const [[, , fits], [, , over]] = await shown(path);
    assert.equal(fits.virt_lines.length, 1, `tabstop ${tabstop}`);
    assert.equal(over.virt_lines.length, 2, `tabstop ${tabstop}`);
    await text.clear();
  }
});

test('wrap fits the window showing the buffer', async () => {
  const path = await file();
  await open(path);
  const width = await lua('return vim.api.nvim_win_get_width(0) - vim.fn.getwininfo(vim.api.nvim_get_current_win())[1].textoff');
  await text.place({ path, line: 1, text: 'word '.repeat(width), position: 'below', wrap: true });
  const [[, , details]] = await shown(path);
  assert.ok(details.virt_lines.length > 1);
  for (const line of details.virt_lines) assert.ok(words(line).trimEnd().length <= width);
});

test('fill pads virtual lines to the editor, cut at the edge of narrower windows', async () => {
  const path = await file();
  await open(path);
  await text.place({ path, line: 2, text: 'removed', position: 'above', fill: true, hl: 'DiffDelete' });
  const [[, , details]] = await shown(path);
  assert.equal(words(details.virt_lines[0]).length, await lua('return vim.o.columns'));

  // As the user sees it, beside another window.
  const ui = await connect(socket);
  const screen = createScreen();
  ui.on('redraw', (...batches: unknown[]) => screen.apply(batches));
  try {
    await ui.request('nvim_ui_attach', [60, 8, { ext_linegrid: true }]);
    await lua(`vim.cmd('rightbelow vnew'); vim.api.nvim_buf_set_lines(0, 0, -1, true, { 'beside' }); vim.cmd('wincmd p')`);
    await delay(100);
    const rows = screen.lines();
    assert.match(rows[1], /^removed +│~/);
    assert.match(rows[0], /^one +│beside/);
  } finally { ui.close(); }
});

test('fill gives blank lines and indentation the background too', async () => {
  const path = await file();
  await text.place({ path, line: 1, text: 'first\n\nlast', position: 'below', indent: 4, fill: true, hl: 'DiffDelete' });
  const [[, , details]] = await shown(path);
  const columns = await lua('return vim.o.columns');
  for (const line of details.virt_lines) {
    assert.equal(words(line).length, columns);
    assert.ok(line.every((chunk: string[]) => chunk[1] === 'DiffDelete'), JSON.stringify(line));
  }
});

test('fill measures a tab where it falls, and fills again when the editor grows', async () => {
  const path = await file();
  await open(path);
  const padded = async () => {
    const [[, , details]] = await shown(path);
    return lua('local width = 0; for _, c in ipairs(...) do width = width + vim.fn.strdisplaywidth(c[1], width) end; return width', details.virt_lines[0]);
  };
  await text.place({ path, line: 2, text: [['a', 'Title'], ['\t', 'ErrorMsg']], position: 'below', fill: true });
  assert.equal(await padded(), await lua('return vim.o.columns'));
  await screen(async (_rows, resize) => {
    await resize(100, 8);
    await delay(50);
    assert.equal(await lua('return vim.o.columns'), 100);
    assert.equal(await padded(), 100);
  });
});

test('fill measures tabs as the buffer it is in shows them, not the current one', async () => {
  const path = await file('a\nb\n');
  await lua('local b = vim.fn.bufadd(...); vim.fn.bufload(b); vim.bo[b].tabstop = 2; vim.cmd.enew(); vim.bo.tabstop = 8', path);
  await text.place({ path, line: 1, text: [['a', 'Title'], ['\tb', 'ErrorMsg']], position: 'below', fill: true });
  const [[, , details]] = await shown(path);
  const width = await lua(`local b, chunks = ...
    return vim.api.nvim_buf_call(b, function()
      local width = 0
      for _, c in ipairs(chunks) do width = width + vim.fn.strdisplaywidth(c[1], width) end
      return width
    end)`, await lua('return vim.fn.bufnr(...)', path), details.virt_lines[0]);
  assert.equal(width, await lua('return vim.o.columns'));
});

test('a style of its own becomes a highlight group, kept across a colorscheme', async () => {
  const path = await file();
  await text.place({ path, line: 1, text: 'hi', hl: { fg: '#ff0000', bold: true } });
  const [[, , details]] = await shown(path);
  const name = details.virt_text[0][1];
  assert.match(name, /^PiVirtualText_/);
  await lua('vim.cmd.colorscheme("default")');
  const { fg, bold } = await lua('return vim.api.nvim_get_hl(0, { name = ... })', name);
  assert.deepEqual({ fg, bold }, { fg: 0xff0000, bold: true });
});

test('list gives the marks as placed, where edits have moved them', async () => {
  const path = await file('a\nb\nc\nd\n');
  const [id] = await text.place({ path, line: 2, endLine: 3, text: 'note', highlight: 'Visual', position: 'below' });
  await lua('local b = vim.fn.bufnr(...); vim.api.nvim_buf_set_lines(b, 0, 0, true, { "new", "new" })', path);
  const [mark] = await text.list();
  assert.deepEqual(
    { id: mark.id, group: mark.group, path: mark.path, line: mark.line, endLine: mark.endLine, text: mark.text },
    { id, group: 'test', path, line: 4, endLine: 5, text: 'note' },
  );
  assert.deepEqual(await text.list({ path: join(dir, 'elsewhere.txt') }), []);
});

test('update changes a mark in place, keeping its id and where it moved', async () => {
  const path = await file('a\nb\nc\n');
  const [id] = await text.place({ path, line: 2, text: 'before', highlight: 'Visual' });
  await lua('local b = vim.fn.bufnr(...); vim.api.nvim_buf_set_lines(b, 0, 0, true, { "new" })', path);
  assert.equal(await text.update(id, { text: 'after', highlight: null, hl: 'PiVirtualTextWarn' }), true);
  const [mark] = await text.list();
  assert.deepEqual([mark.id, mark.line, mark.text, mark.highlight], [id, 3, 'after', undefined]);
  const [[row, , details]] = await shown(path);
  assert.deepEqual([row, details.virt_text], [2, [['after', 'PiVirtualTextWarn']]]);
  assert.equal((await extmarks(path)).filter(m => m[3].hl_group).length, 0);

  assert.equal(await text.update(id, { line: 1 }), true);
  assert.equal((await shown(path))[0][0], 0);
  assert.equal(await text.update(999, { text: 'x' }), false);
  assert.equal(await virtualText(remote, 'other').update(id, { text: 'theirs' }), false);
});

test('match finds code by its text, the occurrence nearest line', async () => {
  const path = await file('function a() {\n  return 1;\n}\nfunction b() {\n  return 1;\n}\n');
  const [first, near] = await text.place([
    { path, match: 'return 1;' },
    { path, match: 'return 1;', line: 6 },
  ]);
  await text.place({ path, match: '\nfunction b() {\n    return 1;\n', highlight: 'Visual' }); // Indented otherwise.
  const marks = await text.list();
  assert.deepEqual(marks.map(m => [m.id, m.line, m.endLine]), [[first, 2, 2], [near, 5, 5], [near + 1, 4, 5]]);
  await assert.rejects(text.place({ path, match: 'return 2;' }), /not found/);
  await assert.rejects(text.place({ path, match: '\n  \n' }), /only space/);
  await assert.rejects(text.place({ path }), /line or a match/);
});

test('columns marks just the matched text, with text before, after or over it', async () => {
  const path = await file('\tlet café = retryCount + 1;\nother\n');
  await open(path);
  // A tab and a two-byte letter before it: columns are bytes in the real line, as Neovim counts.
  const [span] = await text.place({ path, match: 'retryCount', columns: true, highlight: 'Search' });
  const [mark] = await text.list();
  assert.deepEqual([mark.id, mark.line, mark.col, mark.endCol], [span, 1, 13, 23]);
  const [, , , details] = (await extmarks(path)).find(m => m[3].hl_group)!;
  assert.deepEqual([details.end_row, details.end_col, details.hl_eol], [0, 23, false]);
  await text.clear();

  await text.place([
    { path, match: 'retryCount', columns: true, text: '«', position: 'inline' },
    { path, match: 'retryCount', columns: true, text: '»', position: 'after' },
    { path, match: 'other', columns: true, text: 'OVER', position: 'overlay' },
  ]);
  const rows = await screen(rows => rows());
  assert.match(rows[0], /let café = «retryCount» \+ 1;/);
  assert.match(rows[1], /^OVER/);
});

test('columns spans a match over several lines, from its start to its end', async () => {
  const path = await file('x = call(\n    a,\n    b) + 1\n');
  await text.place({ path, match: 'call(\na,\nb)', columns: true, highlight: 'Visual' });
  const [mark] = await text.list();
  assert.deepEqual([mark.line, mark.endLine, mark.col, mark.endCol], [1, 3, 4, 6]);
});

test('a columns mark follows its text through edits and reloads, along its line too', async () => {
  const path = await file('let retryCount = 0;\nnext\n');
  await open(path);
  const [id] = await text.place({ path, match: 'retryCount', columns: true, text: '!', position: 'after' });
  const at = async () => { const [m] = await text.list(); return [m.line, m.col, m.endCol]; };
  await lua('vim.api.nvim_buf_set_text(0, 0, 0, 0, 0, { "const " })'); // Edited before it, in the buffer.
  assert.deepEqual(await at(), [1, 10, 20]);
  await writeFile(path, 'let x = 1, retryCount = 0;\nnext\n'); // Reloaded: same line, further along.
  await lua('vim.cmd("edit!")');
  assert.deepEqual(await at(), [1, 11, 21]);
  assert.deepEqual((await shown(path)).map(([row, col]) => [row, col]), [[0, 21]]);
  await writeFile(path, 'top\n  retryCount++;\n'); // Reloaded: another line.
  await lua('vim.cmd("edit!")');
  assert.deepEqual(await at(), [2, 2, 12]);
  await text.update(id, { columns: null }); // No longer by columns: the line, as given.
  assert.equal((await text.list())[0].columns, undefined);
  await assert.rejects(text.place({ path, line: 1, columns: true }), /columns needs a match/);
});

test('after text stays at the end of the match, whatever is typed there', async () => {
  for (const [content, match] of [['target suffix\n', 'target'], ['call(\n  a) + 1\n', 'call(\na)']] as const) {
    const path = await file(content);
    await open(path);
    await text.place({ path, match, columns: true, text: 'NOTE', position: 'after' });
    const [mark] = await text.list();
    await lua('local row, col = ...; vim.api.nvim_buf_set_text(0, row, col, row, col, { "EXTRA" })', mark.endLine! - 1, mark.endCol);
    await delay(20);
    const [moved] = await text.list();
    assert.equal(moved.endCol, mark.endCol, match);
    assert.deepEqual((await shown(path)).map(([row, col]) => [row, col]), [[mark.endLine! - 1, mark.endCol]], match);
    await text.clear();
  }
});

test('turning columns off marks the match\'s whole lines again; columns given stay through edits', async () => {
  for (const off of [false, null]) {
    const path = await file('prefix target tail\n');
    const [id] = await text.place({ path, match: 'target', columns: true, highlight: 'Visual' });
    await text.update(id, { columns: off });
    const [, , col, span] = (await extmarks(path)).find(m => m[3].hl_group)!;
    assert.deepEqual([col, span.hl_eol], [0, true], `columns: ${off}`);
    await text.clear();
  }
  const path = await file('let total = 1;\n');
  await open(path);
  const [id] = await text.place({ path, line: 1, col: 4, endCol: 9, highlight: 'Visual' });
  await lua('vim.api.nvim_buf_set_text(0, 0, 0, 0, 0, { "const " })');
  await text.update(id, { highlight: 'Search' });
  const [mark] = await text.list();
  assert.deepEqual([mark.col, mark.endCol], [10, 15]);
});

test('false is a value an update keeps, so set knows the mark unchanged', async () => {
  const path = await file('a\nb\nc\n');
  await open(path);
  const spec = { key: 'k', path, line: 2, text: 'note', position: 'below' as const, fill: true };
  const [id] = await text.set([spec]);
  await text.update(id, { fill: false });
  assert.equal((await text.list())[0].fill, false);
  await lua('vim.api.nvim_buf_set_lines(0, 0, 0, true, { "new" })');
  await text.set([{ ...spec, fill: false }]); // Just as last given: left where it moved.
  assert.deepEqual((await text.list()).map(m => [m.id, m.line]), [[id, 3]]);
});

test('reloaded from disk, marks move back onto their text', async () => {
  const path = await file('a\nb\nc\nd\n');
  await open(path);
  const [byLine, byMatch, span] = await text.place([
    { path, line: 3, text: 'on c' },
    { path, match: 'd', text: 'on d' },
    { path, line: 2, endLine: 3, highlight: 'Visual' },
  ]);
  const lines = async () => Object.fromEntries((await text.list()).map(m => [m.id, [m.line, m.endLine]]));

  await writeFile(path, 'new\nnew\na\nb\nc\nd\n');
  await lua('vim.cmd.edit()');
  assert.deepEqual(await lines(), { [byLine]: [5, 5], [byMatch]: [6, 6], [span]: [4, 5] });

  // As autoread reloads it.
  await delay(1100); // A change within the same second can go unseen.
  await writeFile(path, 'new\na\nb\nc\nd\n');
  await lua('vim.o.autoread = true; vim.cmd.checktime()');
  assert.deepEqual(await lines(), { [byLine]: [4, 4], [byMatch]: [5, 5], [span]: [3, 4] });

  // Text that is gone leaves its mark where it was.
  await writeFile(path, 'x\ny\nz\nw\nv\n');
  await lua('vim.cmd.edit()');
  assert.deepEqual(await lines(), { [byLine]: [4, 4], [byMatch]: [5, 5], [span]: [3, 4] });
});

test('reloaded shorter, a mark keeps all of its lines, where its old ones were past the end', async () => {
  const rows = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `row ${from + i}`).join('\n') + '\n';
  const path = await file(rows(1, 100));
  await open(path);
  const [byMatch, span] = await text.place([
    { path, match: 'row 40\nrow 41\nrow 42', text: 'on 40-42' },
    { path, line: 40, endLine: 42, highlight: 'Visual' },
  ]);
  const lines = async () => Object.fromEntries((await text.list()).map(m => [m.id, [m.line, m.endLine]]));
  // 20 lines then, all its old ones past the end; 41, its last one: they were cut to fit.
  for (const last of [50, 71]) {
    await writeFile(path, rows(31, last));
    await lua('vim.cmd.edit()');
    assert.deepEqual(await lines(), { [byMatch]: [10, 12], [span]: [10, 12] }, `rows 31-${last}`);
    await writeFile(path, rows(1, 100));
    await lua('vim.cmd.edit()');
    assert.deepEqual(await lines(), { [byMatch]: [40, 42], [span]: [40, 42] });
  }
});

test('reloaded from an autocommand not nested, its marks are listed where the reload put them, at once', async () => {
  const rows = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `row ${from + i}`).join('\n') + '\n';
  const path = await file(rows(1, 100));
  await open(path);
  const [id] = await text.place([{ path, match: 'row 40\nrow 41\nrow 42', text: 'on 40-42' }]);
  await writeFile(path, rows(31, 50));
  // No BufReadPost from within an autocommand not nested: listed in the same call, before Neovim can do what it put off.
  const listed = await remote.lua(`vim.api.nvim_create_autocmd('User', { pattern = 'VirtualTextReload', once = true, command = 'edit!' })
    vim.cmd.doautocmd('User VirtualTextReload')
    return vim.tbl_map(function(mark) return { mark.id, mark.line, mark.endLine } end, remote.nvim_virtual_text.list('test', {}))`);
  assert.deepEqual(listed, [[id, 10, 12]]);
});

test('reloaded unchanged, a buffer is still watched: its marks follow later edits', async () => {
  const path = await file('top\ncode\n');
  await open(path);
  await text.place([{ path, line: 2, text: 'about code', position: 'above', indent: true }]);
  const pad = async () => (await shown(path))[0][2].virt_lines[0].length === 1 ? '' : (await shown(path))[0][2].virt_lines[0][0][0];
  // BufReadPost reanchors it at once, with nothing to move.
  await lua('vim.cmd("edit!")');
  await lua('vim.api.nvim_buf_set_text(0, 1, 0, 1, 0, { "    " })');
  await eventually(async () => await pad() === '    ');
  // Back as on disk; then reloaded unchanged and edited in the same call, before it is watched
  // again: caught up on once it is.
  await lua('vim.cmd("edit!")');
  await eventually(async () => await pad() === '');
  await lua('vim.cmd("edit!"); vim.api.nvim_buf_set_text(0, 1, 0, 1, 0, { "  " })');
  await eventually(async () => await pad() === '  ');
});

test('reloaded from an autocommand not nested, then edited within a mark before it is reanchored, the mark grows', async () => {
  const path = await file('a\nb\nc\nd\ne\n');
  await open(path);
  const [id] = await text.place([{ path, match: 'b\nc\nd', text: 'on b-d', invalidate: true }]);
  // The file written after, without its text: what was loaded, and is still there, counts.
  await lua(`local path = ...
    vim.api.nvim_create_autocmd('User', { pattern = 'VirtualTextGrow', once = true, callback = function()
      vim.cmd('edit!')
      vim.api.nvim_buf_set_lines(0, 2, 2, true, { 'new' })
      vim.fn.writefile({ 'x', 'y', 'z', 'w', 'v' }, path)
    end })
    vim.cmd.doautocmd('User VirtualTextGrow')`, path);
  assert.deepEqual((await text.list()).map(m => [m.id, m.line, m.endLine]), [[id, 2, 5]]);
  // But a reload that loses its text, then an edit elsewhere: gone, though the file written after
  // has it again.
  await lua(`local path = ...
    vim.api.nvim_create_autocmd('User', { pattern = 'VirtualTextLose', once = true, callback = function()
      vim.fn.writefile({ 'x', 'y', 'z', 'w', 'v' }, path)
      vim.cmd('edit!')
      vim.api.nvim_buf_set_text(0, 0, 0, 0, 0, { '  ' })
      vim.fn.writefile({ 'a', 'b', 'c', 'd', 'e' }, path)
    end })
    vim.cmd.doautocmd('User VirtualTextLose')`, path);
  assert.deepEqual(await text.list(), []);
});

test('reloaded from an autocommand not nested, then edited within a mark whose text is also elsewhere, it stays on its own', async () => {
  const path = await file('a\nb\nc\nd\ne\nb\nc\nd\n');
  await open(path);
  const [id] = await text.place([{ path, match: 'b\nc\nd', line: 2, text: 'on the first', invalidate: true }]);
  await lua(`vim.api.nvim_create_autocmd('User', { pattern = 'VirtualTextCopy', once = true, callback = function()
      vim.cmd('edit!')
      vim.api.nvim_buf_set_lines(0, 2, 2, true, { 'new' })
    end })
    vim.cmd.doautocmd('User VirtualTextCopy')`);
  assert.deepEqual((await text.list()).map(m => [m.id, m.line, m.endLine]), [[id, 2, 5]]);
});

test('reloaded from an autocommand not nested, a mark keeps lines added within it, and loses those the reload took', async () => {
  const path = await file('a\nb\nc\nd\ne\n');
  await open(path);
  const [id] = await text.place([{ path, match: 'b\nc\nd', text: 'on b-d', invalidate: true }]);
  const reload = (then: string) => lua(`vim.api.nvim_create_autocmd('User', { pattern = 'VirtualTextReload', once = true, callback = function()
      vim.cmd('edit!')
      ${then}
    end })
    vim.cmd.doautocmd('User VirtualTextReload')`);
  const lines = async () => (await text.list()).map(m => [m.id, m.line, m.endLine]);
  // A copy of its last line added before it: its first lines read as all of its text again.
  await reload(`vim.api.nvim_buf_set_lines(0, 3, 3, true, { 'd' })`);
  assert.deepEqual(await lines(), [[id, 2, 5]]);
  // Added unsaved, then reloaded as saved: gone again.
  await reload('');
  assert.deepEqual(await lines(), [[id, 2, 4]]);
  // Added and saved: kept.
  await reload(`vim.api.nvim_buf_set_lines(0, 2, 2, true, { 'new' }); vim.cmd('write!')`);
  assert.deepEqual(await lines(), [[id, 2, 5]]);
  // Reloaded at once (BufReadPost), where the line after it is a copy of its last, which its
  // range then ends on: the line added unsaved is gone again.
  await writeFile(path, 'a\nb\nc\nd\nd\ne\n');
  await lua('vim.cmd("edit!")');
  assert.deepEqual(await lines(), [[id, 2, 4]]);
  await lua('vim.api.nvim_buf_set_lines(0, 2, 2, true, { "new" })');
  assert.deepEqual(await lines(), [[id, 2, 5]]);
  await lua('vim.cmd("edit!")');
  assert.deepEqual(await lines(), [[id, 2, 4]]);
  // A line within it edited, not added: kept, its first and last lines as they were.
  await reload(`vim.api.nvim_buf_set_text(0, 2, 0, 2, 1, { 'C' })`);
  assert.deepEqual(await lines(), [[id, 2, 4]]);
});

test('invalidate hides a mark while its lines are deleted, and removes it when a reload loses its text', async () => {
  const path = await file('a\nb\nc\nd\n');
  await open(path);
  const [hidden, kept] = await text.place([
    { path, line: 2, endLine: 3, text: 'note', highlight: 'Visual', invalidate: true },
    { path, line: 4, text: 'stays' },
  ]);
  const invalid = async () => Object.fromEntries((await text.list()).map(m => [m.id, m.invalid ?? false]));
  await lua('vim.cmd("normal! 2Gdj")');
  assert.deepEqual(await invalid(), { [hidden]: true, [kept]: false });
  assert.ok((await extmarks(path)).filter(m => m[3].invalid).length >= 2);
  await lua('vim.cmd.undo()');
  assert.deepEqual(await invalid(), { [hidden]: false, [kept]: false });

  await writeFile(path, 'a\nd\n');
  await lua('vim.cmd.edit()');
  assert.deepEqual((await text.list()).map(m => [m.id, m.line]), [[kept, 2]]);
});

test('a mark whose lines are partly deleted shows on what is left of them, and back on undo', async () => {
  for (const [position, deleted, survivor] of [
    ['eol', 2, 'second'], ['inline', 2, 'second'], ['overlay', 2, 'second'], ['above', 2, 'second'], ['below', 3, 'first'],
  ] as const) {
    const path = await file('head\nfirst\nsecond\ntail\n');
    await open(path);
    await text.place({ path, line: 2, endLine: 3, col: 0, text: 'NOTE', position, invalidate: true });
    await screen(async rows => {
      await lua(`vim.cmd("normal! ${deleted}Gdd")`);
      const after = (await rows()).join('\n');
      assert.match(after, /NOTE/, `${position}: ${after}`);
      assert.equal((await text.list())[0].invalid, undefined);
      assert.ok((await extmarks(path)).every(m => !m[3].invalid), position);
      const [[row]] = await shown(path);
      assert.equal(row, 1, `${position} on ${survivor}`);
      await lua('vim.cmd.undo()');
      assert.match((await rows()).join('\n'), /NOTE/, position);
      assert.equal((await shown(path))[0][0], position === 'below' ? 2 : 1, `${position} after undo`);
    });
    await text.clear();
  }
});

test('a mark changed while hidden stays hidden until undo, then shows the change', async () => {
  const path = await file('a\ntarget\nb\n');
  await open(path);
  const [id] = await text.place({ path, line: 2, text: 'NOTE', invalidate: true });
  await lua('vim.cmd("normal! 2Gdd")');
  await screen(async rows => {
    assert.equal(await text.update(id, { text: 'CHANGED' }), true);
    await assert.rejects(text.update(id, { match: 'nowhere' }), /not found/);
    assert.equal((await text.list())[0].invalid, true);
    assert.ok(!(await rows()).some(row => /NOTE|CHANGED/.test(row)));
    await lua('vim.cmd.undo()');
    const after = await rows();
    assert.ok(after.some(row => /^target +CHANGED/.test(row)), after.join('\n'));
  });
  const [mark] = await text.list();
  assert.deepEqual([mark.line, mark.text, mark.invalid], [2, 'CHANGED', undefined]);
  assert.equal((await shown(path)).length, 1);
});

test('a mark changed while hidden comes back with every undo, not only the first', async () => {
  const path = await file('head\ntarget\ntail\n');
  await open(path);
  const [id] = await text.place({ path, line: 2, text: 'OLD', invalidate: true });
  await lua('vim.cmd("normal! 2Gdd")');
  await text.update(id, { text: 'NEW' });
  await screen(async rows => {
    for (const cycle of [1, 2, 3]) {
      await lua('vim.cmd.undo()');
      assert.ok((await rows()).some(row => /^target +NEW/.test(row)), `undo ${cycle}`);
      assert.equal((await text.list())[0].invalid, undefined);
      await lua('vim.cmd.redo()');
      assert.ok(!(await rows()).some(row => /NEW|OLD/.test(row)), `redo ${cycle}`);
      assert.equal((await text.list())[0].invalid, true);
    }
  });
  assert.deepEqual((await text.list()).map(m => m.id), [id]);
});

test('a reload that brings back a hidden mark\'s text shows it again, where it was', async () => {
  const path = await file('a\ntarget\nb\n');
  await open(path);
  await text.place({ path, line: 2, text: 'NOTE', invalidate: true });
  await lua('vim.cmd("normal! 2Gdd")');
  await lua('vim.cmd("edit!")');
  const [mark] = await text.list();
  assert.deepEqual([mark.line, mark.invalid], [2, undefined]);
  assert.ok((await extmarks(path)).every(m => !m[3].invalid));
});

test('a mark that cannot be drawn leaves nothing drawn, placed or updated', async () => {
  const path = await file();
  const bad = { text: [['x', { fg: 'definitely-not-a-color' }]] as [string, { fg: string }][], highlight: 'Visual' };
  await assert.rejects(text.place({ path, line: 1, ...bad }));
  assert.deepEqual([await text.list(), await extmarks(path)], [[], []]);
  const [id] = await text.place({ path, line: 1, text: 'fine', highlight: 'Visual' });
  await assert.rejects(text.update(id, bad));
  assert.equal((await extmarks(path)).length, 2);
  assert.equal((await text.list())[0].text, 'fine');
});

test('a match is found far from its line in a long file, across the lines read at once', async () => {
  const lines = Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`);
  lines.splice(1023, 2, 'alpha();', 'beta();');
  const path = await file(`${lines.join('\n')}\n`);
  await open(path);
  await text.place({ path, match: 'alpha();\nbeta();', line: 2900, text: 'NOTE' });
  assert.deepEqual((await text.list()).map(mark => [mark.line, mark.endLine]), [[1024, 1025]]);
  await lua('vim.api.nvim_buf_set_lines(0, 0, 0, true, { "x", "y" })');
  await text.place({ path, match: 'line 2999', line: 1, text: 'FAR' });
  assert.deepEqual((await text.list()).map(mark => mark.line), [1026, 3001]);
});

test('a matched mark keeps to its lines once their text is edited, through redraws', async () => {
  const path = await file('head\ntarget\nseparator\ntarget\ntail\n');
  await open(path);
  const [id] = await text.place({ path, match: 'target', line: 2, text: 'NOTE', position: 'below', fill: true });
  await lua('vim.api.nvim_buf_set_text(0, 1, 0, 1, 6, { "changed" })');
  await screen(async (_rows, resize) => {
    await resize(100, 8);
    await delay(50);
  });
  assert.equal((await text.list())[0].line, 2);
  await text.update(id, { text: 'UPDATED' });
  assert.equal((await text.list())[0].line, 2);
  await text.update(id, { line: 4 }); // Moved, it looks for its text again.
  assert.equal((await text.list())[0].line, 4);
});

test('redraws keep what a reload looks for: the text the mark was placed on', async () => {
  for (const invalidate of [false, true]) {
    const path = await file('head\ntarget\ntail\n');
    await open(path);
    const [id] = await text.place({ path, line: 2, text: 'NOTE', position: 'below', fill: true, invalidate });
    await lua('vim.api.nvim_buf_set_text(0, 1, 0, 1, 6, { "changed" })');
    await screen(async (_rows, resize) => { await resize(100, 8); await delay(50); });
    await text.update(id, { text: 'UPDATED' });
    await writeFile(path, 'prefix\nhead\ntarget\ntail\n');
    await lua('vim.cmd("edit!")');
    assert.deepEqual((await text.list()).map(m => m.line), [3], `invalidate: ${invalidate}`);
    await text.clear();
  }
});

test('a reload finds a mark\'s line however far it moved, an exact copy before one that only holds it', async () => {
  const path = await file('a\ntarget\nb\n');
  await open(path);
  const [byLine, byMatch] = await text.place([{ path, line: 2, text: 'by line' }, { path, match: 'target', text: 'by match' }]);
  await writeFile(path, 'a\nb\n  target();\n' + 'filler\n'.repeat(500) + 'target\n');
  await lua('vim.cmd("edit!")');
  const lines = Object.fromEntries((await text.list()).map(m => [m.id, m.line]));
  assert.deepEqual(lines, { [byLine]: 504, [byMatch]: 3 }); // A match is found within a line, nearest first.
});

test('a mark never claims a line past the end', async () => {
  const path = await file('a\nb\nc\nd\n');
  await open(path);
  await text.place({ path, line: 4, text: 'last' });
  await lua('vim.api.nvim_buf_set_lines(0, 0, -1, true, { "x", "y" })');
  assert.deepEqual((await text.list()).map(m => [m.line, m.endLine]), [[2, 2]]);
});

test('an update whose match is not found leaves the mark as it was', async () => {
  const path = await file();
  const [id] = await text.place({ path, match: 'two', text: 'note' });
  await assert.rejects(text.update(id, { match: 'four', text: 'changed' }), /not found/);
  const [mark] = await text.list();
  assert.deepEqual([mark.id, mark.line, mark.match, mark.text], [id, 2, 'two', 'note']);
  assert.equal((await shown(path)).length, 1);
});

test('a mark set into another buffer leaves nothing in its old one, though the new extmarks have its old ids', async () => {
  const [from, to] = [await file(), await file()];
  await open(from);
  const [id] = await text.set([{ key: 'one', path: from, line: 1, text: 'here' }, { key: 'two', path: from, line: 3, text: 'kept' }]);
  // Both buffers new, the extmarks of each numbered from 1: drawn in `to` after the same trial
  // drawings as in `from`, 'one' has the ids it had there.
  assert.deepEqual(await text.set([{ key: 'one', path: to, line: 2, text: 'there' }]), [id]);
  assert.deepEqual(await shown(from), []);
  assert.equal((await shown(to)).length, 1);
  await text.clear();
  assert.deepEqual([await shown(from), await shown(to)], [[], []]);
});

test('every change asked of a group\'s marks is counted, a set or clear that changes nothing too, and none of another\'s', async () => {
  const path = await file();
  const writes = () => lua(`local writes = require('nvim_remote.v1').contexts[${remote.channel}].nvim_virtual_text.writes
    return type(writes) == 'table' and writes.test or 0`);
  const mark = { key: 'one', path, line: 1, text: 'one' };
  let before = await writes();
  await text.set([mark]); // Made, and placed.
  assert.equal(await writes(), before + 2);
  before = await writes();
  await text.set([mark]); // Made, all left be.
  assert.equal(await writes(), before + 1);
  await text.clear();
  before = await writes();
  await text.clear(); // None to remove.
  assert.equal(await writes(), before + 1);
  const other = virtualText(remote, 'other');
  before = await writes();
  await other.place({ path, line: 2, text: 'theirs' });
  await other.clear();
  await other.clear();
  assert.equal(await writes(), before);
});

test('a mark gone unasked, its buffer wiped, is noted lost for a group followed so; one removed as asked is not', async () => {
  const [kept, wiped] = [await file(), await file()];
  await open(kept);
  const state = `require('nvim_remote.v1').contexts[${remote.channel}].nvim_virtual_text`;
  await lua(`local vt = ${state}; vt.lost = vt.lost or {}; vt.lost.test = {}`);
  const [removed, gone] = await text.set([{ key: 'one', path: kept, line: 1, text: 'one' }, { key: 'two', path: wiped, line: 1, text: 'two' }]);
  const other = virtualText(remote, 'other');
  await other.place({ path: wiped, line: 2, text: 'theirs' });
  const lost = (group: string) => lua(`local lost = ${state}.lost
    return vim.tbl_keys(lost and lost[...] or {})`, group);
  await text.remove(removed);
  await lua('vim.api.nvim_buf_delete(vim.fn.bufnr(...), { force = true })', wiped);
  assert.deepEqual(await text.list(), []);
  const ids = await lost('test');
  assert.ok(ids.includes(gone));
  assert.ok(!ids.includes(removed));
  assert.deepEqual(await lost('other'), []); // Not followed: none kept.
});

test('set makes a list the group\'s marks: the same left be, the changed redrawn, the rest placed or gone', async () => {
  const path = await file('a\nb\nc\nd\n');
  await open(path);
  const other = virtualText(remote, 'other');
  await other.place({ path, line: 4, text: 'theirs' });
  const first = await text.set([
    { key: 'one', path, line: 1, text: 'one' },
    { key: 'two', path, line: 2, text: 'two', ttl: 300 },
    { path, line: 3, text: 'keyless' },
  ]);
  // A redraw by `set` starts the mark's ttl again, so counts another generation of it.
  const partsOf = (id: number) => lua(`local mark = require('nvim_remote.v1').contexts[${remote.channel}].nvim_virtual_text.marks[...]
    return { mark.extmarks, mark.generation }`, id);
  const before = await partsOf(first[0]);
  await lua('vim.api.nvim_buf_set_lines(0, 0, 0, true, { "new" })'); // Your edit moves them all.
  await delay(150);

  const second = await text.set([
    { key: 'one', path, line: 1, text: 'one' },          // Just as before: left be, where it moved.
    { key: 'two', path, line: 2, text: 'TWO', ttl: 300 }, // Changed: drawn as given, same id.
    { key: 'three', path, line: 4, text: 'three' },      // New.
  ]);
  assert.deepEqual([second[0], second[1]], [first[0], first[1]]);
  assert.ok(!first.includes(second[2]));
  const marks = Object.fromEntries((await text.list()).map(m => [m.key, [m.id, m.line, m.text]]));
  assert.deepEqual(marks, { one: [first[0], 2, 'one'], two: [first[1], 2, 'TWO'], three: [second[2], 4, 'three'] });
  assert.deepEqual(await partsOf(first[0]), before); // Left be: not even redrawn.
  assert.equal((await other.list()).length, 1); // Another group's are not this one's.

  // Unchanged, 'one' kept its extmarks; changed, 'two' restarted its ttl and outlives the first.
  await delay(200);
  assert.ok((await text.list()).some(m => m.key === 'two'));
  await delay(200);
  assert.ok(!(await text.list()).some(m => m.key === 'two'));

  // All or nothing.
  const kept = await text.list();
  await assert.rejects(text.set([{ key: 'one', path, line: 1, text: [['x', { fg: 'not-a-color' }]] }]));
  await assert.rejects(text.set([{ key: 'a', path, line: 1 }, { key: 'a', path, line: 2 }]), /key given twice: a/);
  assert.deepEqual(await text.list(), kept);
  assert.deepEqual(await text.set([]), []);
  assert.deepEqual(await text.list(), []);
  await other.clear();
});

test('marks go by id, by file, after their ttl, and with each group apart', async () => {
  const a = await file(), b = await file();
  const other = virtualText(remote, 'other');
  const [first] = await text.place([{ path: a, line: 1, text: 'x' }, { path: a, line: 2, text: 'y' }]);
  await text.place({ path: b, line: 1, text: 'z' });
  const [theirs] = await other.place({ path: a, line: 3, text: 'theirs' });
  await text.remove([first, theirs]); // Another group's id is not this one's to remove.
  assert.equal((await text.list({ path: a })).length, 1);
  assert.equal(await text.clear({ path: b }), 1);
  assert.equal((await text.list({ path: b })).length, 0);
  assert.equal(await text.clear(), 1);
  assert.equal((await other.list()).length, 1);
  await other.clear();

  const [brief] = await text.place({ path: a, line: 1, text: 'brief', ttl: 100 });
  await delay(60);
  await text.update(brief, { text: 'renewed' }); // Starts its ttl again.
  await delay(60);
  assert.equal((await shown(a)).length, 1);
  await delay(100);
  assert.equal((await shown(a)).length, 0);
  assert.deepEqual(await text.list(), []);
});

test('lines past the end are clamped, and bad marks are refused', async () => {
  const path = await file();
  await text.place({ path, line: 99, text: 'end' });
  assert.equal((await shown(path))[0][0], 2);
  await assert.rejects(text.place({ path: 'relative.txt', line: 1 }), /absolute/);
  await assert.rejects(text.place({ path, line: 0 }), /line/);
  await assert.rejects(text.place({ path, buf: 1, line: 1 }), /not both/);
  await assert.rejects(text.place({ path: join(dir, 'missing.txt'), line: 1, text: 'x' }), /no such file/);
  assert.throws(() => virtualText(remote, 'bad name'), /group/);
});

test('a file that cannot be one is refused, and one loaded for a mark that fails is not left loaded', async () => {
  const folder = join(dir, `folder-${++files}`);
  await mkdir(folder);
  await assert.rejects(text.place({ path: folder, line: 1, text: 'x' }), /not a file/);
  const locked = await file();
  await chmod(locked, 0o000);
  try {
    await assert.rejects(text.place({ path: locked, line: 1, text: 'x' }), /cannot read/);
  } finally {
    await chmod(locked, 0o644);
  }
  const path = await file();
  await assert.rejects(text.place({ path, match: 'nowhere', text: 'x' }), /not found/);
  assert.equal(await lua('return vim.fn.bufexists(...)', path), 0);
  const open = await file();
  await lua('vim.cmd.edit(...); vim.cmd.enew()', open);
  await assert.rejects(text.place({ path: open, match: 'nowhere', text: 'x' }), /not found/);
  assert.equal(await lua('return vim.fn.bufexists(...)', open), 1, 'one the user opened stays');
  assert.deepEqual([await text.list(), await lua('local folder = ...; return #vim.tbl_filter(function(b) return vim.api.nvim_buf_get_name(b) == folder end, vim.api.nvim_list_bufs())', folder)], [[], 0]);
});

test('the user\'s autocommands failing as a file is read do not fail a mark; one making it no file does', async () => {
  await lua(`vim.api.nvim_create_augroup('user', {})
    vim.api.nvim_create_autocmd('BufReadPost', { group = 'user', pattern = '*.txt', callback = function() error('broken plugin') end })
    vim.api.nvim_create_autocmd('BufReadPost', { group = 'user', pattern = '*.scratch', command = 'setlocal buftype=nofile' })`);
  try {
    const path = await file();
    await text.place({ path, line: 2, text: 'fine' });
    assert.equal((await shown(path)).length, 1);
    const scratch = join(dir, `file-${++files}.scratch`);
    await writeFile(scratch, 'one\n');
    await assert.rejects(text.place({ path: scratch, line: 1, text: 'x' }), /not a file/);
    assert.equal(await lua('return vim.fn.bufexists(...)', scratch), 0);
  } finally {
    await lua("vim.api.nvim_del_augroup_by_name('user')");
  }
});

test('wrapped to the window, lines wrap again as its width changes; to a number of columns, they stay', async () => {
  const path = await file('    code();\n');
  await lua('vim.o.columns = 120; vim.cmd.edit(...)', path);
  try {
    const sentence = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ');
    await text.place([
      { path, line: 1, text: sentence, position: 'above', wrap: true, indent: true },
      { path, line: 1, text: sentence, position: 'below', wrap: 50 },
    ]);
    // [above's rows, below's], whichever Neovim lists first.
    const rows = async () => {
      const found = await shown(path);
      return [true, false].map(above => (found.find(([, , d]) => !!d.virt_lines_above === above)![2].virt_lines as unknown[]).length);
    };
    const widest = async () => {
      const above = (await shown(path)).find(([, , d]) => d.virt_lines_above)![2].virt_lines as string[][][];
      return Math.max(...above.map(line => words(line).length));
    };
    const [wide, fixed] = await rows();
    await lua('vim.cmd("vsplit | vertical resize 40")');
    await delay(50);
    const [narrow, stillFixed] = await rows();
    assert.ok(narrow > wide, `${wide} rows at 120 columns, ${narrow} at 40`);
    assert.equal(stillFixed, fixed);
    // The widest window showing it counts: closing the narrow one, they widen again.
    await lua('vim.cmd("close")');
    await delay(50);
    assert.deepEqual(await rows(), [wide, fixed]);
    // Shown nowhere, the editor's width; the same on the screen of a resized editor.
    await lua('vim.o.columns = 60');
    await delay(50);
    assert.ok((await rows())[0] > wide);
    assert.ok(await widest() <= 60);
  } finally { await lua('vim.o.columns = 80'); }
});

test('wrapped to the window, a buffer in none is left as it was, until a window shows it: one opened without autocommands too', async () => {
  const path = await file('code();\n');
  await lua('vim.o.columns = 120; vim.cmd.edit(...)', path);
  try {
    await text.place({ path, line: 1, text: Array.from({ length: 40 }, (_, i) => `word${i}`).join(' '), position: 'above', wrap: 'window' });
    const rows = async () => ((await shown(path))[0][2].virt_lines as unknown[]).length;
    const wide = await rows();
    await lua('vim.cmd("vsplit | vertical resize 40 | wincmd l | enew")');
    await delay(50);
    const narrow = await rows();
    assert.ok(narrow > wide, `${wide} rows at 120 columns, ${narrow} at 40`);
    await lua('vim.cmd("wincmd h | enew")');
    await delay(50);
    assert.equal(await rows(), narrow);
    await lua(`vim.api.nvim_open_win(vim.fn.bufnr(...), false, { relative = 'editor', width = 60, height = 3, row = 1, col = 1, noautocmd = true })
vim.cmd.redraw()`, path);
    await delay(50);
    const between = await rows();
    assert.ok(between < narrow && between > wide, `${between} rows at 60 columns`);
  } finally { await lua('vim.cmd("silent! only! | enew!"); vim.o.columns = 80'); }
});

test('reloaded by checktime, as autoread does, marks find their text where it now is', async () => {
  for (const columns of [false, true]) {
    const path = await file('head\ntarget\ntail\n');
    await open(path);
    await text.place({ path, match: 'target', columns, text: 'NOTE' });
    await delay(1100); // A later mtime.
    await writeFile(path, 'new\nlines\nhead\ntarget\ntail\n');
    await lua('vim.o.autoread = true; vim.cmd("checktime")');
    try {
      assert.deepEqual((await text.list()).map(mark => [mark.line, mark.col ?? null]), [[4, columns ? 0 : null]], `columns: ${columns}`);
    } finally {
      await lua('vim.o.autoread = false');
      await text.clear();
    }
  }
});

test('undoing a reload puts marks back where they were in that text; redo, where the reload moved them', async () => {
  for (const [how, columns] of [['edit!', false], ['checktime', true]] as const) {
    const path = await file('head\ntarget here\ntail\n');
    await open(path);
    await text.place([{ path, match: 'target', columns, text: 'NOTE' }, { path, line: 3, text: 'BY LINE' }]);
    const at = async () => (await text.list()).map(mark => [mark.line, mark.col ?? null]);
    const before = await at();
    await delay(1100); // A later mtime.
    await writeFile(path, 'new\nlines\nhead\ntarget here\ntail\n');
    await lua('vim.o.autoread = true; vim.cmd(...)', how);
    try {
      const after = await at();
      assert.deepEqual(after, [[4, columns ? 0 : null], [5, null]], how);
      await editor.request('nvim_input', ['u']);
      await delay(100);
      assert.deepEqual(await lua('return vim.api.nvim_buf_get_lines(0, 0, -1, true)'), ['head', 'target here', 'tail']);
      assert.deepEqual(await at(), before, `${how}: undone`);
      await editor.request('nvim_input', ['<C-r>']);
      await delay(100);
      assert.deepEqual(await at(), after, `${how}: redone`);
    } finally {
      await lua('vim.o.autoread = false');
      await text.clear();
    }
  }
});

test('undoing a reload that moved a mark along its own line puts its columns back', async () => {
  const path = await file('head\n    target and the rest\ntail\n');
  await open(path);
  await text.place({ path, match: 'target', columns: true, text: 'NOTE' });
  const at = async () => (await text.list()).map(mark => [mark.line, mark.col, mark.endCol]);
  assert.deepEqual(await at(), [[2, 4, 10]]);
  await delay(1100); // A later mtime.
  await writeFile(path, 'head\ntarget and the rest\ntail\n');
  await lua('vim.cmd("edit!")');
  assert.deepEqual(await at(), [[2, 0, 6]]);
  await editor.request('nvim_input', ['u']);
  await delay(100);
  assert.equal(await lua('return vim.api.nvim_buf_get_lines(0, 1, 2, true)[1]'), '    target and the rest');
  assert.deepEqual(await at(), [[2, 4, 10]], 'undone');
  await editor.request('nvim_input', ['<C-r>']);
  await delay(100);
  assert.deepEqual(await at(), [[2, 0, 6]], 'redone');
});

test('positions saved around reloads stay few and small, however many reloads; the latest still undoes', async () => {
  const path = await file('head\ntarget\ntail\n');
  await open(path);
  await text.place({ path, match: 'target', columns: true, text: 'NOTE' });
  for (let i = 0; i < 30; i++) await lua('vim.cmd("edit!")');
  await delay(1100); // A later mtime.
  await writeFile(path, 'new\nlines\nhead\ntarget\ntail\n');
  await lua('vim.cmd("edit!")');
  const [states, shapes] = await remote.lua(`local saved = remote.nvim_virtual_text.saved[vim.fn.bufnr(...)]
    local shapes = {}
    for _, positions in pairs(saved.at) do
      for _, p in pairs(positions) do
        local kinds = vim.tbl_map(type, p)
        table.insert(shapes, table.concat(kinds, ' '))
      end
    end
    return { vim.tbl_count(saved.at), vim.fn.uniq(vim.fn.sort(shapes)) }`, [path]);
  assert.ok(states <= 40, `${states} states saved`);
  assert.deepEqual(shapes, ['number number number number']);
  await editor.request('nvim_input', ['u']);
  await delay(100);
  assert.deepEqual((await text.list()).map(mark => [mark.line, mark.col]), [[2, 0]]);
});

test('after an autoread reload, a mark updated while hidden shows the update once undo brings it back', async () => {
  const path = await file('head\ntarget\ntail\n');
  await open(path);
  const [id] = await text.place({ path, match: 'target', text: 'original', position: 'above', invalidate: true });
  await delay(1100); // A later mtime.
  await writeFile(path, 'new\nhead\ntarget\ntail\n');
  await lua('vim.o.autoread = true; vim.cmd("checktime")');
  try {
    await delay(50);
    assert.equal((await text.list())[0].line, 3);
    await lua('vim.api.nvim_buf_set_lines(0, 2, 3, true, {})');
    await text.update(id, { text: 'pending after reload' });
    await editor.request('nvim_input', ['u']);
    await delay(100);
    const drawn = (await shown(path)).flatMap(([, , d]) => (d.virt_lines as string[][][] ?? []).map(words));
    assert.deepEqual(drawn, ['pending after reload']);
  } finally { await lua('vim.o.autoread = false'); }
});

test('a buffer wiped by a user\'s autocommand, which fires no BufWipeout, takes its marks with it', async () => {
  const path = await file('head\ntarget\ntail\n'), other = await file();
  await open(path);
  await text.place([{ path, match: 'target', text: 'NOTE' }, { path: other, line: 1, text: 'KEPT' }]);
  // Not nested, as autocommands are unless asked: Neovim fires none from within it.
  await lua(`vim.api.nvim_create_autocmd('BufReadPost', { once = true, pattern = vim.fn.fnameescape(...), callback = function(ev)
    vim.api.nvim_buf_delete(ev.buf, { force = true })
  end })`, path);
  await delay(1100); // A later mtime.
  await writeFile(path, 'new\nhead\ntarget\ntail\n');
  await lua('vim.o.autoread = true; vim.cmd("checktime")');
  try {
    assert.equal(await lua('return vim.fn.bufexists(...)', path), 0);
    assert.deepEqual((await text.list()).map(mark => mark.text), ['KEPT']);
    await delay(50); // And once its watcher has seen it go.
    assert.deepEqual((await text.list()).map(mark => mark.text), ['KEPT']);
    assert.equal(await text.clear(), 1);
  } finally { await lua('vim.o.autoread = false'); }
});

test('positions saved for a buffer go once it is wiped, even with its marks cleared first', async () => {
  const path = await file('head\ntarget\ntail\n');
  await open(path);
  await text.place({ path, match: 'target', text: 'NOTE' });
  await lua('vim.cmd("edit!")'); // Saves positions around the reload.
  const buf = await lua('return vim.fn.bufnr(...)', path);
  await text.clear();
  await lua('vim.cmd.enew(); vim.cmd.bunload(...)', buf);
  await delay(50);
  // Wiped from a user's autocommand, not nested: no BufWipeout, and unloaded, no detach either.
  await lua(`local buf = ...
    vim.api.nvim_create_autocmd('User', { pattern = 'WipeIt', once = true, callback = function()
      vim.api.nvim_buf_delete(buf, { force = true })
    end })
    vim.api.nvim_exec_autocmds('User', { pattern = 'WipeIt' })`, buf);
  assert.equal(await lua('return vim.api.nvim_buf_is_valid(...)', buf), false);
  assert.deepEqual(await text.list(), []);
  assert.equal(await remote.lua('return remote.nvim_virtual_text.saved[...] ~= nil', [buf]), false);
});

test('wrapped as the window wraps its code: linebreak, breakindent, showbreak; and not, with nowrap', async () => {
  const path = await file('    code();\n');
  await lua(`vim.o.columns = 40; vim.cmd.edit(...)
    vim.wo.wrap = true; vim.wo.linebreak = true; vim.wo.breakindent = true
    vim.wo.breakindentopt = 'shift:4'; vim.wo.showbreak = '> '`, path);
  const sentence = 'Waits for the server/client handshake, then retries with back-off until the deadline, logging each attempt.';
  try {
    await text.place({ path, line: 1, text: sentence, position: 'above', wrap: 'window', indent: true });
    const lines = async () => (await shown(path))[0][2].virt_lines.map(words) as string[];
    const width = (line: string) => lua('return vim.fn.strdisplaywidth(...)', line) as Promise<number>;
    // The code's indent first; then that and the shift, and the showbreak.
    const strip = (line: string, i: number) => line.slice(i === 0 ? 4 : 10);
    let got = await lines();
    assert.ok(got.length > 2, got.join('|'));
    assert.ok(got[0].startsWith('    W'));
    for (const line of got.slice(1)) assert.ok(line.startsWith('        > '), line);
    for (const line of got) assert.ok(await width(line) <= 40, line);
    assert.equal(got.map(strip).join(''), sentence);
    // Each ends where 'breakat' lets a line break: a space, or one of its characters.
    for (const line of got.slice(0, -1)) assert.match(line, /[ \-/,.]$/, line);

    // Not at word boundaries: cut at the edge, mid-word if need be.
    await lua('vim.wo.linebreak = false; vim.wo.breakindent = false; vim.wo.showbreak = ""');
    await delay(50);
    got = await lines();
    assert.equal(got[0].slice(4) + got.slice(1).join(''), sentence);
    for (const line of got.slice(0, -1)) assert.equal(await width(line), 40, line);

    // Not wrapped: one line, scrolling sideways with the code.
    await lua('vim.wo.wrap = false');
    await delay(50);
    got = await lines();
    assert.deepEqual(got, [`    ${sentence}`]);
    assert.equal((await shown(path))[0][2].virt_lines_overflow, 'scroll');
    await lua('vim.wo.wrap = true');
    await delay(50);
    assert.ok((await lines()).length > 2);
  } finally { await lua('vim.o.columns = 80'); }
});

test('wrapped as the window wraps code, row for row: a break\'s space fits, sbr, mid-word, the narrowest window', async () => {
  const path = await file('x\n');
  await lua(`vim.o.columns = 20; vim.cmd.edit(...)
    vim.wo.wrap = true; vim.wo.linebreak = true; vim.wo.breakindent = false; vim.wo.showbreak = ''`, path);
  const rows = async () => (await shown(path))[0][2].virt_lines.map(words) as string[];
  const note = async (text: string) => {
    await text_.clear();
    await text_.place({ path, line: 1, text, position: 'above', wrap: 'window', indent: true });
    return rows();
  };
  const text_ = text;
  try {
    // "ddddd" ends at the edge, but the space after it, where it may break, does not fit.
    assert.deepEqual(await note('aaaa bbbb cccc ddddd eeee'), ['aaaa bbbb cccc ', 'ddddd eeee']);
    // With "sbr", 'showbreak' takes the first columns of the indent, not columns before it.
    await lua("vim.wo.breakindent = true; vim.wo.breakindentopt = 'shift:4,min:8,sbr'; vim.wo.showbreak = '> '");
    assert.deepEqual(await note('aaaa bbbb cccc dddd eeee ffff'), ['aaaa bbbb cccc dddd ', '>   eeee ffff']);
    // Anywhere: a row is full to the edge, and a space that does not fit starts the next.
    await lua("vim.o.columns = 12; vim.wo.linebreak = false; vim.wo.breakindent = false; vim.wo.showbreak = ''");
    assert.deepEqual(await note('abcdefghijkl mno'), ['abcdefghijkl', ' mno']);
    // A word longer than a row is broken at the edge, as Neovim does, rather than cut off.
    await lua("vim.o.columns = 12; vim.wo.linebreak = true");
    assert.deepEqual(await note('ab ' + 'x'.repeat(30)), ['ab ', 'x'.repeat(12), 'x'.repeat(12), 'x'.repeat(6)]);
    // Measured as cells, whatever the window's own wrapping: a row after a break is full too.
    await lua("vim.wo.linebreak = false; vim.wo.breakindent = true; vim.wo.breakindentopt = 'shift:2,min:4'");
    assert.deepEqual(await note('abcdefghijklmnopqrstuvwxyz'), ['abcdefghijkl', '  mnopqrstuv', '  wxyz']);
    await lua("vim.wo.breakindent = false");
    // A tab across the edge: what fits stays, and its other cells start the next row.
    await lua("vim.wo.linebreak = false; vim.bo.tabstop = 8");
    assert.deepEqual(await note('abcdefghij\tz'), ['abcdefghij  ', '    z']);
    // A tab on a later row reaches its stop counted along the whole line, not the row: one cell.
    await lua("vim.o.columns = 20; vim.wo.linebreak = false; vim.wo.breakindent = false; vim.wo.showbreak = ''; vim.bo.tabstop = 8");
    assert.deepEqual(await note('A'.repeat(23) + '\tB'), ['A'.repeat(20), 'AAA B']);
    // A wide character that does not fit the last cell leaves '>' there, as Neovim draws it.
    await lua("vim.o.columns = 12");
    assert.deepEqual(await note('a' + '雪'.repeat(7)), ['a' + '雪'.repeat(5) + '>', '雪'.repeat(2)]);
    // "sbr": the shift less 'showbreak', clamped by min, then 'showbreak' before it.
    await lua("vim.o.columns = 20; vim.wo.linebreak = true; vim.wo.breakindent = true; vim.wo.breakindentopt = 'shift:16,min:8,sbr'; vim.wo.showbreak = '> '");
    const prefix = '> ' + ' '.repeat(12);
    assert.deepEqual(await note('aaaa bbbb cccc dddd eeee ffff gggg'), ['aaaa bbbb cccc dddd ', `${prefix}eeee `, `${prefix}ffff `, `${prefix}gggg`]);
    await lua("vim.wo.breakindent = false; vim.wo.showbreak = ''");
    // 'vartabstop' sets the stops when it is set: of note text, and of the code's indent.
    await lua("vim.wo.linebreak = false; vim.bo.tabstop = 8; vim.bo.vartabstop = '4'");
    assert.deepEqual(await note('A\tB'), ['A   B']);
    await lua("vim.bo.vartabstop = '3,5'");
    assert.deepEqual(await note('A\tB\tC\tD'), ['A  B    C    D']);
    await lua("vim.bo.vartabstop = '4'; vim.api.nvim_buf_set_lines(0, 0, 1, true, { '\tx' })");
    assert.deepEqual(await note('why'), ['    why']);
    // And a change of it wraps them again.
    await lua("vim.bo.vartabstop = ''");
    await delay(50);
    assert.deepEqual(await rows(), ['        why']);
    await lua("vim.api.nvim_buf_set_lines(0, 0, 1, true, { 'x' }); vim.wo.linebreak = true");
    // With linebreak, around tabs too, rows break where Neovim breaks the same line of code: here
    // 'delta' stays, its tab running on into the next row.
    await lua("vim.o.columns = 34; vim.wo.linebreak = true; vim.bo.tabstop = 8; vim.api.nvim_buf_set_lines(0, 0, 1, true, { '    x' })");
    const tabbed = await note('1. alpha\tbeta gamma delta\tepsilon zeta eta\ttheta iota kappa');
    assert.deepEqual(tabbed, ['    1. alpha    beta gamma delta  ', '      epsilon zeta eta', 'theta iota kappa']);
    await lua("vim.api.nvim_buf_set_lines(0, 0, 1, true, { 'x' })");
    // A control character is its ^X form, two cells that, like any, may part across rows.
    await lua("vim.o.columns = 12; vim.wo.linebreak = false");
    assert.deepEqual(await note('A'.repeat(11) + '\x01TAIL'), ['A'.repeat(11) + '^', 'ATAIL']);
    await lua("vim.o.columns = 13");
    assert.deepEqual(await note('A'.repeat(11) + '\x01TAIL'), ['A'.repeat(11) + '^A', 'TAIL']);
    // Each paragraph wraps by its own indent, as a line of code does: the code's and its own.
    await lua("vim.o.columns = 30; vim.wo.linebreak = true; vim.wo.breakindent = true; vim.wo.breakindentopt = 'shift:2'; vim.api.nvim_buf_set_lines(0, 0, 1, true, { '    x' })");
    const paragraphs = await note('intro\n    alpha beta gamma delta epsilon zeta eta theta');
    assert.match(paragraphs[1], /^ {8}alpha/);
    assert.ok(paragraphs.length > 3, paragraphs.join('|'));
    for (const row of paragraphs.slice(2)) assert.match(row, /^ {10}\S/, row);
    await lua("vim.wo.breakindent = false; vim.api.nvim_buf_set_lines(0, 0, 1, true, { 'x' })");
    // A gutter that grows narrows the text and wraps them again, though no event says so.
    await lua("vim.o.columns = 30; vim.wo.linebreak = true; vim.wo.number = false; vim.wo.signcolumn = 'auto'");
    const wide = await note('aaaa bbbb cccc dddd eeee ffff gggg hhhh iiii jjjj kkkk');
    // Redrawn, as a UI's screen is after any change: this editor has none.
    await lua('vim.wo.number = true; vim.wo.numberwidth = 4; vim.cmd("redraw")');
    await delay(100);
    const numbered = await rows();
    assert.ok(numbered.length > wide.length, `${wide.length} rows, then ${numbered.length} with numbers`);
    await lua('vim.wo.number = false; vim.cmd("redraw")');
    await delay(100);
    assert.deepEqual(await rows(), wide);
    // A sign appearing, with signcolumn=auto: no option set at all.
    await lua("vim.api.nvim_buf_set_extmark(0, vim.api.nvim_create_namespace('sign-test'), 0, 0, { sign_text = 'E' }); vim.cmd('redraw')");
    await delay(100);
    assert.ok((await rows()).length > wide.length, 'the sign column narrows the text');
    await lua("vim.api.nvim_buf_clear_namespace(0, vim.api.nvim_create_namespace('sign-test'), 0, -1)");
    // The code re-indented after it was placed: indented and wrapped by its new indent.
    await lua("vim.o.columns = 30; vim.wo.linebreak = true; vim.api.nvim_buf_set_lines(0, 0, 1, true, { '    x' })");
    await note('aaaa bbbb cccc dddd');
    await lua("vim.api.nvim_buf_set_text(0, 0, 0, 0, 0, { '        ' })");
    await delay(100);
    assert.match((await rows())[0], /^ {12}aaaa/);
    await lua("vim.bo.shiftwidth = 4; vim.bo.expandtab = true; vim.cmd('1normal! <<')");
    await delay(100);
    assert.match((await rows())[0], /^ {8}aaaa/);
    await lua("vim.api.nvim_buf_set_lines(0, 0, 1, true, { 'x' })");
    // 'ambiwidth' makes such characters as '·' two cells: wrapped again by their new width.
    await lua("vim.o.fillchars = 'vert:|,fold:-,eob:~'; vim.o.listchars = 'tab:> ,trail:-,nbsp:+'; vim.o.ambiwidth = 'single'");
    const single = await note('·'.repeat(40));
    await lua("vim.o.ambiwidth = 'double'");
    await delay(100);
    assert.ok((await rows()).length > single.length, `${single.length} rows, then ${(await rows()).length}`);
    await lua("vim.o.ambiwidth = 'single'");
    // What Neovim draws a character as, and how wide: 'display', 'isprint', setcellwidths().
    await lua("vim.o.columns = 12; vim.wo.linebreak = false; vim.o.display = 'lastline'");
    await note('A'.repeat(11) + '\x01TAIL');
    await lua("vim.o.display = 'lastline,uhex'; vim.cmd('redraw')");
    await delay(100);
    assert.deepEqual(await rows(), ['A'.repeat(11) + '<', '01>TAIL']);
    await lua("vim.o.display = 'lastline'; vim.o.columns = 30");
    const printable = await note('é'.repeat(20));
    await lua("vim.o.isprint = '@,161-255,^233'; vim.cmd('redraw')");
    await delay(100);
    assert.ok((await rows()).length > printable.length, 'é as <e9>, four cells');
    await lua("vim.o.isprint = '@,161-255'");
    const narrow = await note('·'.repeat(40));
    // No event says so: seen once the window is drawn.
    await lua("vim.fn.setcellwidths({ { 0xB7, 0xB7, 2 } }); vim.cmd('redraw')");
    await delay(100);
    assert.ok((await rows()).length > narrow.length, '· two cells wide');
    await lua("vim.fn.setcellwidths({})");
    // Re-indented on disk and reloaded, the line where it was: as when edited.
    await writeFile(path, '    x\n');
    await lua("vim.cmd('edit!')");
    await note('aaaa bbbb');
    await writeFile(path, '            x\n');
    await lua("vim.cmd('edit!')");
    await delay(100);
    assert.match((await rows())[0], /^ {12}aaaa/);
    // Reloaded from an autocommand not nested, with no BufReadPost: as when reloaded.
    await writeFile(path, '    x\n');
    await lua("vim.cmd('edit!')");
    await note('aaaa bbbb');
    await writeFile(path, '            x\n');
    await lua(`vim.api.nvim_create_autocmd('User', { pattern = 'ReloadLayout', once = true, callback = function() vim.cmd('edit!') end })
      vim.cmd('doautocmd User ReloadLayout')`);
    await delay(100);
    assert.match((await rows())[0], /^ {12}aaaa/);
    await writeFile(path, 'x\n');
    await lua("vim.cmd('edit!')");
    // Set where Neovim fires no OptionSet, as by an ftplugin (an autocommand not nested).
    await lua("vim.o.columns = 30; vim.wo.wrap = true; vim.wo.linebreak = true");
    const wrapped = await note('aaaa bbbb cccc dddd eeee ffff gggg hhhh');
    assert.ok(wrapped.length > 1);
    await lua(`vim.api.nvim_create_autocmd('FileType', { pattern = 'layoutaudit', once = true, callback = function() vim.wo.wrap = false end })
      vim.bo.filetype = 'layoutaudit'; vim.cmd('redraw')`);
    await delay(100);
    assert.equal((await rows()).length, 1);
    await lua("vim.wo.wrap = true; vim.bo.filetype = ''");
    // In two windows, wrapped for the narrower: whole in both.
    await lua("vim.o.columns = 40; vim.wo.linebreak = true; vim.cmd('vsplit'); vim.cmd('vertical resize 12')");
    assert.deepEqual(await note('aaaa bbbb cccc dddd'), ['aaaa bbbb ', 'cccc dddd']);
  } finally { await lua('vim.o.columns = 80'); }
});

/** Wait, up to 3 s, until `check` holds. */
async function eventually(check: () => Promise<boolean>) {
  for (const end = Date.now() + 3000; !(await check()); await delay(20)) {
    if (Date.now() > end) assert.fail('not within 3000 ms');
  }
}

test('with the undo history cleared since a reload, an undo leaves marks on their text', async () => {
  const path = await file('head\ntarget here\ntail\n');
  await open(path);
  await text.place({ path, match: 'target', columns: true, text: 'NOTE' });
  await delay(1100); // A later mtime.
  await writeFile(path, 'new\nother\nhead\ntarget here\ntail\n');
  await lua('vim.cmd("edit!")');
  // Cleared as plugins do: an edit with 'undolevels' at -1.
  await lua(`local levels = vim.bo.undolevels
    vim.bo.undolevels = -1
    vim.api.nvim_buf_set_lines(0, 0, 1, true, { 'new' })
    vim.bo.undolevels = levels`);
  await editor.request('nvim_input', ['ggOadded<Esc>']);
  await eventually(async () => (await text.list())[0]?.line === 5);
  await editor.request('nvim_input', ['u']);
  await eventually(async () => (await lua('return vim.api.nvim_buf_line_count(0)')) === 5);
  await delay(100);
  assert.deepEqual((await text.list()).map(mark => [mark.line, mark.col]), [[4, 0]]);
});

test('a deleted buffer, opened again, shows its marks again', async () => {
  for (const content of ['head\ntarget\ntail\n', 'head\nother\ntail\n']) {
    const path = await file('head\ntarget\ntail\n');
    await open(path);
    const [id] = await text.place({ path, line: 2, text: 'NOTE', sign: '!', highlight: 'Visual' });
    await lua('local b = vim.fn.bufnr(...); vim.cmd.enew(); vim.cmd.bdelete({ b, bang = true })', path);
    await writeFile(path, content); // Its text where it was, or nowhere.
    await open(path);
    assert.equal((await shown(path)).length, 1, content);
    await text.update(id, { text: 'EDITED' }); // Watched again: an edit to it is synced.
    await lua('vim.api.nvim_buf_set_lines(0, 0, 0, true, { "new" })');
    await delay(20);
    assert.deepEqual((await text.list()).map(m => [m.id, m.line]), [[id, 3]]);
    const found = await extmarks(path);
    assert.deepEqual(['span', 'sign', 'text'].map((_, i) => found.filter(m => i === 0 ? m[3].hl_group : i === 1 ? m[3].sign_text : m[3].virt_text).length), [1, 1, 1]);
    assert.ok(found.every(m => m[1] === 2));
    await text.clear();
  }
});

test('a wiped buffer takes its marks with it', async () => {
  const path = await file();
  await text.place({ path, line: 1, text: 'x' });
  await lua('vim.cmd.bwipeout({ vim.fn.bufnr(...), bang = true })', path);
  assert.deepEqual(await text.list(), []);
});

test('everything goes when Pi detaches', async () => {
  const path = await file();
  const other = await attach(socket, { onError: () => {} });
  await virtualText(other, 'test').place({ path, line: 1, text: 'gone', highlight: 'Visual' });
  const count = () => lua(`local b = vim.fn.bufnr(...)
    local n = 0
    for name, ns in pairs(vim.api.nvim_get_namespaces()) do
      if name:find('^nvim%-virtual%-text%.${other.channel}%.') then n = n + #vim.api.nvim_buf_get_extmarks(b, ns, 0, -1, {}) end
    end
    return n`, path);
  assert.equal(await count(), 2);
  assert.deepEqual(await other.close(), []);
  assert.equal(await count(), 0);
});
