// What Claude Code makes of an edit that its call does not say: a cell of a notebook, quotes that the file has curled, a line replaced by nothing.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { translate } from '../packages/daemon/src/translate.ts';
import { developer, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const code = (id, ...source) => ({ cell_type: 'code', execution_count: 1, ...(id ? { id } : {}), metadata: {}, outputs: [{ name: 'stdout', output_type: 'stream', text: ['1\n'] }], source });
const notebook = (...cells) => `${JSON.stringify({ cells, metadata: {}, nbformat: 4, nbformat_minor: 5 }, null, 1)}\n`;
const ran = { execution_count: null, outputs: [] };

test('an edit of Claude Code is taken for what comes of it', (t) => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'coop-edits-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = (name, text, tool, input, more = {}) => {
    writeFileSync(join(dir, name), text);
    return translate({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, ...more }, dir);
  };
  const edit = (text, old_string, new_string, more) => {
    const made = calls('a.md', text, 'Edit', { file_path: join(dir, 'a.md'), old_string, new_string }, more)?.[0].tool_input;
    return made && [made.old_string, made.new_string];
  };
  assert.deepEqual(edit('a “b” it’s\n', 'a "b" it\'s', '"c" ("d") it\'s \'e\''), ['a “b” it’s', '“c” (“d”) it’s ‘e’']);
  assert.deepEqual(edit('a “b” c\n', 'a "b"', 'it\'s "b"'), ['a “b”', 'it\'s “b”'], 'only the quotes that the old text has');
  assert.deepEqual(edit('a “b”\na "b"\n', 'a "b"', '"c"'), ['a "b"', '"c"'], 'as it came where the file has it so');
  for (const [text, old, all] of [['a\nb\nc\n', 'b', 'b\n'], ['a\r\nb\r\nc\r\n', 'b', 'b\n'], ['a\nb\n', 'b\n', 'b\n'], ['a\nb', 'b', 'b'], ['a b c\n', 'b', 'b']]) {
    assert.deepEqual(edit(text, old, ''), [all, ''], JSON.stringify(text));
  }
  assert.equal(edit('a\nb\n', 'a', '', { agent: 'copilot' }), undefined, 'another agent has rules of its own');
  assert.equal(edit('a\nb\n', 'a', '', { hook_event_name: 'PostToolUse' }), undefined, 'the file is as the edit left it');

  const cell = (text, input) => {
    const made = calls('n.ipynb', text, 'NotebookEdit', { notebook_path: join(dir, 'n.ipynb'), ...input });
    assert.ok(!made || (made.length === 1 && made[0].tool_name === 'Write' && made[0].tool_input.file_path === join(dir, 'n.ipynb')));
    return made?.[0].tool_input.content;
  };
  const [a, b] = [code('a', 'x = 1\n', 'x'), { cell_type: 'markdown', id: 'b', metadata: {}, source: ['# B'] }];
  const was = notebook(a, b);
  assert.equal(cell(was, { cell_id: 'a', new_source: 'x = 2\nx' }), notebook({ ...a, ...ran, source: 'x = 2\nx' }, b));
  assert.equal(cell(was, { cell_id: 'b', new_source: '# C', edit_mode: 'replace' }), notebook(a, { ...b, source: '# C' }));
  assert.equal(cell(was, { cell_id: 'a', new_source: '', edit_mode: 'delete' }), notebook(b));
  const added = { cell_type: 'markdown', id: 'new', source: 'hi', metadata: {} };
  assert.equal(cell(was, { cell_id: 'a', new_source: 'hi', edit_mode: 'insert', cell_type: 'markdown' }), notebook(a, added, b));
  assert.equal(cell(was, { new_source: 'hi', edit_mode: 'insert', cell_type: 'code' }), notebook({ ...added, cell_type: 'code', ...ran }, a, b), 'first of all');
  const old = notebook(code('', 'x'), code('', 'y')).replace(/\n/g, '\r\n').slice(0, -2);
  assert.equal(cell(old, { cell_id: 'cell-1', new_source: 'z' }), notebook(code('', 'x'), { ...code('', ''), ...ran, source: 'z' }).replace(/\n/g, '\r\n').slice(0, -2), 'by its place, with the line ends of the file');
  assert.equal(cell(was, { cell_id: 'c', new_source: 'z' }), undefined);
  assert.equal(cell('{}', { cell_id: 'a', new_source: 'z' }), undefined);
});

test('such an edit is stopped when git would not merge it, and only then', async (t) => {
  const text = (at, line) => ['‘one’ two', 'three', 'it’s “four”', 'five', 'six', 'seven'].toSpliced(at, 1, ...line).join('\n');
  const cells = (at, ...sources) => notebook(...['a', 'b', 'c', 'd'].map((id, i) => (i === at ? { ...code(id), ...ran, source: sources[0] } : code(id, `${id} = 1`))));
  const files = { 'n.ipynb': cells(-1), 'quotes.md': text(6, []), 'line.md': text(6, []) };
  const world = await makeWorld(files, ['alice', 'bob']);
  const relay = await startRelay(world.dir, 'tok');
  const [alice, bob] = ['alice', 'bob'].map((name) => developer(name, world.clones[name], relay, 'tok', { COOP_SHARE_CODE: 'true', COOP_CODE_TIMEOUT_MS: '20000', COOP_TRIAL_WAIT_MS: '20000' }));
  t.after(async () => {
    for (const dev of [alice, bob]) await dev.stop();
    await relay.stop();
    world.cleanup();
  });
  const his = { 'n.ipynb': cells(0, 'a = 2'), 'quotes.md': text(0, ['‘one’ 2']), 'line.md': text(3, []) };
  for (const [path, content] of Object.entries(his)) writeFileSync(join(bob.clone, path), content);
  for (const dev of [alice, bob]) await dev.hook('SessionStart');
  await waitFor(async () => (await alice.who()).peers.find((peer) => peer.user === 'bob')?.lights.length === 3, { what: 'his changes on her board' });

  const cell = (cell_id, new_source) => ['NotebookEdit', { notebook_path: join(alice.clone, 'n.ipynb'), cell_id, new_source }];
  const edit = (old_string, new_string) => ['Edit', { old_string, new_string }];
  for (const [path, [tool, toolInput], after, merges] of [
    ['n.ipynb', cell('c', 'c = 3'), cells(2, 'c = 3'), true],
    ['n.ipynb', cell('a', 'a = 3'), cells(0, 'a = 3'), false],
    ['quotes.md', edit('it\'s "four"', 'it\'s "4"'), text(2, ['it’s “4”']), true],
    ['quotes.md', edit("'one' two", "'one' 3"), text(0, ['‘one’ 3']), false],
    ['line.md', edit('five', ''), text(3, []), true],
    ['line.md', edit('six', ''), text(4, []), false],
  ]) {
    const what = `${path}: ${JSON.stringify(toolInput)}`;
    const sides = [after, files[path], his[path]].map((side, i) => (writeFileSync(join(world.dir, `side${i}`), side), join(world.dir, `side${i}`)));
    assert.equal((await run('git', ['merge-file', '-p', ...sides])).code === 0, merges, `git, of ${what}`);
    const { json } = await alice.hook('PreToolUse', { session: what, tool, ...(tool === 'Edit' ? { file: path } : {}), toolInput });
    assert.equal(json?.hookSpecificOutput?.permissionDecision, merges ? undefined : 'deny', what);
    if (!merges) assert.match(json.hookSpecificOutput.permissionDecisionReason, /would not merge|does not merge|conflicts? /);
    assert.equal(readFileSync(join(alice.clone, path), 'utf8'), files[path], 'nothing was written');
  }
});
