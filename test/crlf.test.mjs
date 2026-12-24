// A checkout with CRLF line ends, as git on Windows makes by default (core.autocrlf),
// working next to one with LF: trial merges compare the code, not the line ends.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';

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
