// What a trial merge and coop adopt do with files that git treats in its own way (#214):
// text in another encoding, and what .gitattributes says of merging a file.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';

const LATIN = 'app/es.properties';
const latin = (a, d) => Buffer.from(`# Men\xfa\na=${a}\nb=2\nc=3\nd=${d}\n`, 'latin1');
const LOG = 'CHANGELOG.md';
const SNAP = 'ui.snap';
const NOTES = 'docs/notes.md';
const numbered = (changed = {}) => Array.from({ length: 12 }, (_, i) => `${changed[i + 1] ?? `line ${i + 1}`}\n`).join('');

let world;
let relay;
let alice;
let bob;

const put = (dev, file, content) => writeFileSync(join(dev.clone, file), content);
const get = (dev, file) => readFileSync(join(dev.clone, file), 'utf8');
const check = async (file) => (await alice.coop('merge-check', file)).stdout;
const append = (file, line) => alice.hook('PreToolUse', { session: `append-${file}`, tool: 'Edit', file, toolInput: { old_string: 'line 12\n', new_string: `line 12\n${line}\n` } });

before(async () => {
  world = await makeWorld({ [LATIN]: latin(1, 4), [LOG]: numbered(), [SNAP]: numbered(), [NOTES]: numbered(), '.gitattributes': `${LOG} merge=union\n*.snap -merge\n` }, ['alice', 'bob']);
  relay = await startRelay(world.dir, 't');
  [alice, bob] = ['alice', 'bob'].map((name) => developer(name, world.clones[name], relay, 't', { COOP_SHARE_CODE: 'true' }));
  put(bob, LATIN, latin(1, 40));
  put(bob, LOG, `${numbered()}bob's\n`);
  put(bob, SNAP, numbered({ 10: 'bob' }));
  put(bob, NOTES, `${numbered()}bob's\n`);
  for (const dev of [alice, bob]) await dev.hook('SessionStart');
  await waitFor(async () => (await alice.who()).peers[0]?.lights.length === 4, { what: "bob's changes" });
});

after(async () => {
  for (const dev of [alice, bob]) await dev?.stop();
  await relay?.stop();
  world?.cleanup();
});

test('a file in another encoding is said not to be compared, and never written', async () => {
  put(alice, LATIN, latin(10, 4));
  assert.match(await check(LATIN), /not tried \(your app\/es\.properties is a binary file\)/);
  const adopted = await alice.coop('adopt', LATIN, '--from', 'bob');
  assert.notEqual(adopted.code, 0);
  assert.match(adopted.stdout + adopted.stderr, /is a binary file/);
  assert.deepEqual(readFileSync(join(alice.clone, LATIN)), latin(10, 4));
});

test('merge=union: two additions in one place are no conflict, and coop adopt keeps both', async () => {
  assert.equal((await append(LOG, "alice's")).json?.hookSpecificOutput?.permissionDecision, undefined);
  put(alice, LOG, `${numbered()}alice's\n`);
  assert.match(await check(LOG), /merges cleanly/);
  const adopted = await alice.coop('adopt', LOG, '--from', 'bob');
  assert.equal(adopted.code, 0, adopted.stderr);
  assert.equal(get(alice, LOG), `${numbered()}alice's\nbob's\n`);
});

test('-merge: any two changes are a conflict', async () => {
  const edit = await alice.hook('PreToolUse', { session: 'snap', tool: 'Edit', file: SNAP, toolInput: { old_string: 'line 2\n', new_string: 'alice\n' } });
  assert.equal(edit.json?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(edit.json.hookSpecificOutput.permissionDecisionReason, /no placement of this edit merges/);
  put(alice, SNAP, numbered({ 2: 'alice' }));
  assert.match(await check(SNAP), /1 conflict\n +1\. your lines 1-12\n/);
});

test('-merge: coop adopt takes a file only they changed, and mixes no two versions of one that both did (#295)', async () => {
  const refused = async (reason) => {
    const mine = get(alice, SNAP);
    const adopted = await alice.coop('adopt', SNAP, '--from', 'bob');
    assert.equal(adopted.code, 1, adopted.stdout);
    assert.match(adopted.stderr, /nothing was taken: your version of ui\.snap does not merge cleanly with bob's\n +ui\.snap: 1 conflict\n/);
    assert.match(adopted.stderr, reason);
    assert.equal(get(alice, SNAP), mine);
  };
  put(alice, SNAP, numbered({ 2: 'alice' }));
  await refused(/Make your version merge first/);

  put(alice, SNAP, numbered());
  const adopted = await alice.coop('adopt', SNAP, '--from', 'bob');
  assert.equal(adopted.code, 0, adopted.stderr);
  assert.equal(get(alice, SNAP), numbered({ 10: 'bob' }));

  // Built on, and changed on both sides since.
  put(alice, SNAP, numbered({ 2: 'alice', 10: 'bob' }));
  put(bob, SNAP, numbered({ 6: 'bob', 10: 'bob' }));
  await waitFor(async () => /1 conflict/.test((await bob.who()) && (await check(SNAP))), { what: "bob's next change" });
  await refused(/Make your version merge first/);
  assert.match((await alice.hook('Stop', { session: 'end' })).json?.reason ?? '', /your ui\.snap does not merge with bob's unmerged version \(1 conflict\)/);
});

test('a .gitattributes that changes counts from the next trial', async () => {
  put(alice, NOTES, `${numbered()}alice's\n`);
  assert.match(await check(NOTES), /1 conflict/);
  put(alice, 'docs/.gitattributes', '*.md merge=union\n');
  assert.match(await check(NOTES), /merges cleanly/);
});
