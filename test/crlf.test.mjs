// A checkout with CRLF line ends, as git on Windows makes by default (core.autocrlf),
// working next to one with LF: trial merges compare the code, not the line ends.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { developer, git, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'crlf-token';
const TOOLBAR = 'src/Toolbar.tsx';
const FILES = {
  [TOOLBAR]: [
    'export function Toolbar() {',
    '  return (',
    '    <div>',
    '      <Button label="New" />',
    '      <Button label="Open" />',
    '      <Button label="Save" />',
    '    </div>',
    '  );',
    '}',
    '',
  ].join('\n'),
};

let world;
let relay;
let alice;
let bob;

before(async () => {
  world = await makeWorld(FILES, ['alice', 'bob']);
  // Alice's checkout as git on Windows leaves it: the same commit, every line ending in CRLF.
  await git(world.clones.alice, 'config', 'core.autocrlf', 'true');
  await git(world.clones.alice, 'rm', '-q', '-r', '--cached', '.');
  await git(world.clones.alice, 'reset', '-q', '--hard');
  assert.match(readFileSync(join(world.clones.alice, TOOLBAR), 'utf8'), /<\/div>\r\n/);
  assert.equal(await git(world.clones.alice, 'status', '--porcelain'), '', 'git sees no change in it');

  relay = await startRelay(world.dir, TOKEN);
  alice = developer('alice', world.clones.alice, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  bob = developer('bob', world.clones.bob, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  for (const dev of [alice, bob]) await dev.hook('SessionStart');
  await waitFor(async () => (await alice.who()).peers.length === 1, { what: 'alice to see bob' });
});

after(async () => {
  for (const dev of [alice, bob]) await dev?.stop();
  await relay?.stop();
  world?.cleanup();
});

const context = (result) => result.json?.hookSpecificOutput?.additionalContext ?? '';
const denied = (result) => (result.json?.hookSpecificOutput?.permissionDecision === 'deny' ? result.json.hookSpecificOutput.permissionDecisionReason : '');
const edit = (dev, session, from, to) => dev.hook('PreToolUse', { session, tool: 'Edit', file: TOOLBAR, toolInput: { old_string: from, new_string: to } });
async function applied(dev, session, from, to) {
  const file = join(dev.clone, TOOLBAR);
  const text = readFileSync(file, 'utf8');
  assert.ok(text.includes(from));
  writeFileSync(file, text.replace(from, to));
  return dev.hook('PostToolUse', { session, tool: 'Edit', file: TOOLBAR, toolInput: { old_string: from, new_string: to } });
}

test('an edit one unchanged line away from a teammate on the other line ends merges, both ways', async () => {
  await applied(bob, 'bob-1', 'label="Save"', 'label="Save as"');
  await waitFor(async () => (await alice.who()).peers[0]?.lights.length === 1, { what: "bob's light" });

  const asked = await edit(alice, 'alice-1', 'label="New"', 'label="Create"');
  assert.equal(denied(asked), '', 'not stopped: only the line ends differ outside the two edits');
  assert.match(context(asked), /A trial merge says this edit, as written, merges with their version\./);
  await applied(alice, 'alice-1', 'label="New"', 'label="Create"');
  assert.match(readFileSync(join(alice.clone, TOOLBAR), 'utf8'), /label="Create" \/>\r\n/, 'her file keeps its line ends');
  await waitFor(async () => (await bob.who()).peers[0]?.lights.length === 1, { what: "alice's light" });

  for (const [dev, other] of [[alice, 'bob'], [bob, 'alice']]) {
    const check = await dev.coop('merge-check');
    assert.equal(check.stdout.trim(), `${TOOLBAR} with ${other}'s unmerged version: merges cleanly`, `${dev.name}'s side`);
  }
});

test('a real conflict between them is still one', async () => {
  const asked = await edit(alice, 'alice-2', 'label="Save"', 'label="Save all"');
  assert.match(denied(asked), /A trial merge says this edit, as written, would not merge with a teammate's unmerged version of the file/);
});

test('an edit of several lines written with LF is found in her CRLF file, before it is made (#45)', async () => {
  const clean = await edit(alice, 'alice-3', '  return (\n    <div>\n', '  return (\n    <div className="bar">\n');
  assert.equal(denied(clean), '');
  assert.match(context(clean), /A trial merge says this edit, as written, merges with their version\./);

  const clash = await edit(alice, 'alice-4', '<Button label="Open" />\n      <Button label="Save" />', '<Button label="Open" />\n      <Button label="Save all" />');
  assert.match(denied(clash), /would not merge with a teammate's unmerged version of the file \(in `?Toolbar`?\)/, 'the stop names the declaration');
});

test('coop adopt from her CRLF checkout writes LF here, in a file git has and in a new one (#214)', async () => {
  const added = 'src/refund.ts';
  writeFileSync(join(alice.clone, added), 'export const refund = 1;\r\nexport const voucher = 2;\r\n');
  await alice.who();
  await waitFor(async () => (await bob.who()).peers[0]?.lights.length === 2, { what: "alice's new file" });
  await git(bob.clone, 'checkout', '--', TOOLBAR);
  const adopted = await bob.coop('adopt', '--all', '--from', 'alice');
  assert.equal(adopted.code, 0, adopted.stderr);
  assert.equal(readFileSync(join(bob.clone, TOOLBAR), 'utf8'), FILES[TOOLBAR].replace('label="New"', 'label="Create"'));
  assert.equal(readFileSync(join(bob.clone, added), 'utf8'), 'export const refund = 1;\nexport const voucher = 2;\n');
});

test('a file that a teammate deleted goes from a CRLF checkout too, where nobody changed it', async (t) => {
  const w = await makeWorld({ 'src/old.ts': 'export const old = 1;\nexport const older = 2;\n', 'src/kept.ts': 'export const kept = 1;\n' }, ['carol', 'dave']);
  await git(w.clones.carol, 'config', 'core.autocrlf', 'true');
  await git(w.clones.carol, 'rm', '-q', '-r', '--cached', '.');
  await git(w.clones.carol, 'reset', '-q', '--hard');
  assert.match(readFileSync(join(w.clones.carol, 'src/old.ts'), 'utf8'), /\r\n/);
  const other = await startRelay(w.dir, TOKEN);
  const [carol, dave] = ['carol', 'dave'].map((name) => developer(name, w.clones[name], other, TOKEN, { COOP_SHARE_CODE: 'true' }));
  t.after(async () => {
    for (const dev of [carol, dave]) await dev.stop();
    await other.stop();
    w.cleanup();
  });
  for (const dev of [carol, dave]) await dev.hook('SessionStart');
  await git(dave.clone, 'rm', '-q', 'src/old.ts');
  await dave.who();
  await waitFor(async () => (await carol.who()).peers[0]?.lights.length === 1, { what: "dave's deletion" });
  const adopted = await carol.coop('adopt', '--all', '--from', 'dave');
  assert.equal(adopted.code, 0, adopted.stderr);
  assert.doesNotMatch(adopted.stdout, /yours has changes/);
  assert.equal(existsSync(join(carol.clone, 'src/old.ts')), false);
});

test('where git has CRLF, a file written with LF conflicts as it does for git, and both hear why (#1056)', async (t) => {
  const rows = Array.from({ length: 12 }, (_, i) => `row ${i}`);
  const text = (end, at, row) => rows.with(at, row).map((line) => line + end).join('');
  const was = text('\r\n', 0, 'row 0');
  // Of each file: what she has, what he writes, whether git merges that, and whose line ends are all that is in the way.
  const cases = {
    'his own.csv': [text('\r\n', 2, 'hers'), text('\n', 9, 'his'), false, 'yours'],
    'hers.csv': [text('\n', 2, 'hers'), text('\r\n', 9, 'his'), false, 'theirs'],
    'both.csv': [text('\n', 2, 'hers'), text('\n', 9, 'his'), false],
    'lines.csv': [text('\r\n', 2, 'hers'), text('\n', 2, 'his'), false],
    'kept.csv': [text('\r\n', 2, 'hers'), text('\r\n', 9, 'his'), true],
    'only.csv': [was, text('\n', 9, 'his'), true],
  };
  const paths = Object.keys(cases);
  const w = await makeWorld(Object.fromEntries(paths.map((path) => [path, was])), ['carol', 'dave']);
  const other = await startRelay(w.dir, TOKEN);
  const [carol, dave] = ['carol', 'dave'].map((name) => developer(name, w.clones[name], other, TOKEN, { COOP_SHARE_CODE: 'true', COOP_TRIAL_WAIT_MS: '20000', COOP_CODE_TIMEOUT_MS: '20000' }));
  t.after(async () => {
    for (const dev of [carol, dave]) await dev.stop();
    await other.stop();
    w.cleanup();
  });
  for (const path of paths) writeFileSync(join(carol.clone, path), cases[path][0]);
  for (const dev of [carol, dave]) await dev.hook('SessionStart');
  await waitFor(async () => (await dave.who()).peers[0]?.lights.length === paths.length - 1, { what: "carol's changes" });
  const shown = (path) => (path.includes(' ') ? `"${path}"` : path);
  const why = (path, name, whose) => `${shown(path)} does not merge with ${name}'s unmerged version, and only its line ends are why: git has CRLF there, and ${whose} has LF`;
  for (const [path, [, content, merges, whose]] of Object.entries(cases)) {
    const call = { session: path, tool: 'Write', file: path, toolInput: { content } };
    const stop = denied(await dave.hook('PreToolUse', call));
    assert.equal(stop === '', merges, `${path}: ${stop}`);
    assert.equal(stop.includes('line ends'), whose !== undefined, `${path}: ${stop}`);
    if (whose) assert.ok(stop.startsWith(`coop: stop before editing ${shown(path)}. With this edit ${why(path, 'carol', whose)}`), stop);
    writeFileSync(join(dave.clone, path), content);
    await dave.hook('PostToolUse', call);
  }
  const check = (await dave.coop('merge-check')).stdout;
  for (const [path, [, , merges, whose]] of Object.entries(cases)) {
    if (path !== 'only.csv') assert.match(check, new RegExp(`^${shown(path)} with carol's unmerged version: ${merges ? 'merges cleanly' : '\\d conflict'}`, 'm'));
    if (whose) assert.ok(check.includes(`coop: ${why(path, 'carol', whose)}`), check);
  }
  // Her agent hears of the file that she turned, too.
  let heard = '';
  await waitFor(async () => (heard += context(await carol.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'ls' } }))).includes(`coop: ${why('hers.csv', 'dave', 'yours')}`), { what: 'carol to hear why' });

  for (const dev of [carol, dave]) await git(dev.clone, 'commit', '-qam', 'work');
  await git(dave.clone, 'fetch', '-q', carol.clone, 'HEAD:refs/heads/hers');
  const merged = (await run('git', ['merge-tree', '--write-tree', '--name-only', '--no-messages', 'hers', 'HEAD'], { cwd: dave.clone })).stdout.trim().split('\n').slice(1);
  assert.deepEqual(merged, paths.filter((path) => !cases[path][2]).sort(), 'git says the same');
});

test('a file whose line ends a command turned is told once to both, and not again at the end of the turn', async (t) => {
  const rows = (end, at, row) => Array.from({ length: 12 }, (_, i) => `${i === at ? row : `row ${i}`}${end}`).join('');
  const w = await makeWorld({ 'a.csv': rows('\r\n') }, ['carol', 'dave']);
  const other = await startRelay(w.dir, TOKEN);
  const [carol, dave] = ['carol', 'dave'].map((name) => developer(name, w.clones[name], other, TOKEN, { COOP_SHARE_CODE: 'true' }));
  t.after(async () => {
    for (const dev of [carol, dave]) await dev.stop();
    await other.stop();
    w.cleanup();
  });
  writeFileSync(join(carol.clone, 'a.csv'), rows('\r\n', 2, 'hers'));
  writeFileSync(join(dave.clone, 'a.csv'), rows('\n', 9, 'his'));
  for (const dev of [carol, dave]) await dev.hook('SessionStart');
  // One of the two client ids is the higher: that one would be told to leave it for now, and again at the end.
  for (const dev of [carol, dave]) {
    await waitFor(async () => context(await dev.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'ls' } })).includes('only its line ends are why'), { what: `${dev.name} to hear of it` });
  }
  for (const dev of [carol, dave]) assert.equal((await dev.hook('Stop')).stdout, '', dev.name);
});
