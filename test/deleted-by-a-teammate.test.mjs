// #224: a teammate split and deleted the file an agent goes on editing, and neither branch is built on the other.
// In the first run with five agents that file was the only conflict left: nothing held the agent at the end of its turn.
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';
import { deleted, helpers, put, restructured, row, setup } from './restructure.mjs';

const ROW = 'src/components/Row.tsx';
const RENAME = { old_string: '<button>Delete</button>', new_string: '<button>Rename</button><button>Delete</button>' };
const renamed = (text) => text.replace(RENAME.old_string, RENAME.new_string);
const edit = (dev, session) => dev.hook('PreToolUse', { tool: 'Edit', file: ROW, toolInput: RENAME, session });
const denied = (answer) => answer.json?.hookSpecificOutput?.permissionDecisionReason ?? '';
const restructure = async (dev) => {
  for (const [path, text] of Object.entries(restructured)) put(dev.clone, path, text);
  for (const path of deleted) rmSync(join(dev.clone, path));
  await dev.hook('PostToolUse', { tool: 'Bash' });
};
/** The stop, the same edit again, and the edit in the old file. */
const insist = async (dev) => {
  const stop = denied(await edit(dev));
  assert.equal(denied(await edit(dev)), '', 'the same edit sent again goes through');
  put(dev.clone, ROW, renamed(row));
  await dev.hook('PostToolUse', { tool: 'Edit', file: ROW, toolInput: RENAME });
  return stop;
};

test('stopped, retried, and about to finish: held once, though told before and he has just worked; following it merges clean', async (t) => {
  const { alice, bob, sees, adopt, land } = await setup(t);
  await restructure(bob);
  await sees(alice, bob, deleted);
  const stop = await insist(alice);
  assert.match(stop, /Build on their restructure instead, now, finished or not: coop adopt --all --from bob.*Only if you cannot build on their version, retry this edit: it goes through, they are notified, and the conflict stays for merge time\./s);
  assert.doesNotMatch(stop, /still needed as it is/);

  const held = (await alice.hook('Stop')).json;
  assert.equal(held?.decision, 'block');
  assert.match(held.reason, /^coop: you are about to finish, and bob deleted or moved src\/components\/Row\.tsx, which you changed\. .*finished or not.*only you can still move your change.*`coop adopt --all --from bob`.*Then move what you changed in src\/components\/Row\.tsx to where that code lives now in their files, and delete the old file/);
  assert.doesNotMatch(held.reason, /Your branch is built on|for a while|\n/);
  assert.equal((await alice.hook('Stop')).json, null, 'a session can always end');

  assert.equal((await adopt(alice, '--all', '--from', 'bob')).code, 0);
  const actions = 'src/components/list/Actions.tsx';
  put(alice.clone, actions, restructured[actions].replace(RENAME.old_string, `<>${RENAME.new_string}</>`));
  rmSync(join(alice.clone, ROW));
  await alice.hook('PostToolUse', { tool: 'Bash' });
  assert.equal((await alice.hook('Stop', { session: 'later' })).json, null, 'the change is moved over');
  assert.ok(!(await land()).includes(ROW));
});

test('no hold when the change is out of the old file, when git follows the move, nor when he builds on this branch', async (t) => {
  const long = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'].map((name) => `export const ${name} = '${name}';\n`).join('\n');
  const { alice, bob, sees, heard, adopt } = await setup(t, { 'src/Long.tsx': long });
  await restructure(bob);
  await sees(alice, bob, deleted);
  await insist(alice);
  put(alice.clone, ROW, row);
  await alice.hook('PostToolUse', { tool: 'Bash' });
  assert.equal((await alice.hook('Stop')).json, null, 'she took it back');

  // Another turn: he only moved it, and git merges her change into the new place.
  rmSync(join(bob.clone, 'src/components/list/Row.tsx'));
  put(bob.clone, 'src/moved/Line.tsx', long.replace('one', 'first'));
  rmSync(join(bob.clone, 'src/Long.tsx'));
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, ['src/moved/Line.tsx', 'src/Long.tsx']);
  put(alice.clone, 'src/Long.tsx', long.replace('six', '6'));
  await alice.hook('PostToolUse', { tool: 'Bash' });
  await heard(alice, /bob deleted src\/Long\.tsx/);
  assert.equal((await alice.hook('Stop')).json, null, 'git follows a rename');
  put(alice.clone, 'src/Long.tsx', long);

  put(alice.clone, 'src/more.ts', 'export const more = 1;\n');
  await alice.hook('PostToolUse', { tool: 'Write', file: 'src/more.ts' });
  await sees(bob, alice, ['src/more.ts']);
  assert.equal((await adopt(bob, '--all', '--from', 'alice')).code, 0);
  await heard(alice, /bob now builds on/);
  put(alice.clone, 'src/lib/documents.ts', helpers.replace('=> id;', '=> id.trim();'));
  await alice.hook('PostToolUse', { tool: 'Bash' });
  const said = await heard(alice, /bob deleted src\/lib\/documents/);
  assert.match(said, /Their branch is built on yours, so yours is merged first: keep your change/);
  assert.equal((await alice.hook('Stop', { session: 'later' })).json, null, 'her version is the one that stays');
});

test('a third one builds on both: that does not take the hold away, and restack names the file for who ignores it', async (t) => {
  const world = await makeWorld({ [ROW]: row, 'src/a.ts': 'export const a = 1;\n' }, ['alice', 'bob', 'carol']);
  const relay = await startRelay(world.dir, 'three');
  const [alice, bob, carol] = ['alice', 'bob', 'carol'].map((name) => developer(name, world.clones[name], relay, 'three', { COOP_SHARE_CODE: 'true' }));
  t.after(async () => {
    await Promise.allSettled([alice, bob, carol].map((dev) => dev.stop()));
    await relay.stop();
    world.cleanup();
  });
  for (const dev of [alice, bob, carol]) await dev.hook('SessionStart');
  const sees = (who, other, path) => waitFor(async () => (await who.who()).peers.some((p) => p.user === other.name && p.lights.some((l) => l.path === path)), { what: `${who.name} to see ${path}` });
  put(alice.clone, 'src/a.ts', 'export const a = 2;\n');
  await alice.hook('PostToolUse', { tool: 'Edit', file: 'src/a.ts' });
  put(bob.clone, 'src/list/cells.tsx', 'export const Actions = () => <button>Delete</button>;\n');
  rmSync(join(bob.clone, ROW));
  await bob.hook('PostToolUse', { tool: 'Bash' });
  for (const who of [alice, carol]) await sees(who, bob, ROW);
  await sees(carol, alice, 'src/a.ts');
  for (const from of ['bob', 'alice']) assert.equal((await carol.coop('adopt', '--all', '--from', from)).code, 0);
  await insist(alice);
  await waitFor(async () => (await alice.who()).peers.find((p) => p.user === 'carol')?.builtOn, { what: 'alice to know that carol builds on her' });
  assert.match((await alice.hook('Stop')).json?.reason ?? '', /bob deleted or moved src\/components\/Row\.tsx.*also when other teammates build on your branch.*`coop adopt --all --from bob`/);
  assert.equal((await alice.hook('Stop')).json, null);

  // She leaves it. His branch lands, and hers waits for nobody.
  await git(bob.clone, 'add', '-A');
  await git(bob.clone, 'commit', '-qm', 'split');
  await git(bob.clone, 'push', '-q', 'origin', 'HEAD:main');
  await git(alice.clone, 'commit', '-qam', 'rename');
  await git(alice.clone, 'fetch', '-q', 'origin');
  const { stderr } = await alice.coop('restack');
  assert.match(stderr, /this branch waits for nobody: carol built on it.*Your branch goes first.*That merge conflicts in src\/components\/Row\.tsx \(deleted on origin\/main: make your change where that code lives now, and delete the old file\)/s);
  assert.equal(JSON.parse((await alice.coop('restack', '--json')).stdout).status, 'waiting');
  assert.ok(existsSync(join(alice.clone, ROW)), 'nothing was changed');
});
