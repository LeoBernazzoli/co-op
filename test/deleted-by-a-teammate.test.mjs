// #224: a teammate split and deleted the file an agent goes on editing, and neither branch is built on the other.
// In the first run with five agents that file was the only conflict left: nothing held the agent at the end of its turn.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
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
  assert.doesNotMatch((await alice.hook('PostToolUse', { tool: 'Edit', file: 'src/Long.tsx' })).stdout, /deleted/, 'git follows a rename');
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

test('an edit of a file he only moved is not stopped when git carries it over; one that conflicts there, or that cannot be told in time, is (#297)', async (t) => {
  const lines = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'].map((name) => `export const ${name} = '${name}';\n`).join('\n');
  const text = `import { a } from './a';\n\n${lines}`;
  const split = lines.replaceAll('export const', 'const');
  const { alice, bob, sees } = await setup(t, { 'src/Moved.tsx': text, 'src/Late.tsx': text.replaceAll('one', 'uno'), 'src/Split.tsx': split });
  const moved = text.replace('./a', '../a').replace("'two'", "'2'");
  put(bob.clone, 'src/list/Moved.tsx', moved);
  put(bob.clone, 'src/list/Late.tsx', text.replace('./a', '../a').replaceAll('one', 'uno'));
  put(bob.clone, 'src/list/Split.tsx', split.slice(0, split.length / 3));
  const gone = ['src/Moved.tsx', 'src/Late.tsx', 'src/Split.tsx'];
  for (const path of gone) rmSync(join(bob.clone, path));
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, [...gone, 'src/list/Moved.tsx', 'src/list/Late.tsx', 'src/list/Split.tsx']);
  const change = (file, from, to) => alice.hook('PreToolUse', { tool: 'Edit', file, toolInput: { old_string: `'${from}'`, new_string: `'${to}'` } });

  const carried = (await change('src/Moved.tsx', 'six', '6')).json?.hookSpecificOutput;
  assert.equal(carried?.permissionDecision, undefined, carried?.permissionDecisionReason);
  assert.match(carried.additionalContext, /A trial merge says this edit, as written, merges with their version/);
  const mine = text.replace("'six'", "'6'");
  put(alice.clone, 'src/Moved.tsx', mine);
  assert.doesNotMatch((await alice.hook('PostToolUse', { tool: 'Edit', file: 'src/Moved.tsx' })).stdout, /deleted|conflict/);
  assert.deepEqual(JSON.parse((await alice.coop('merge-check', '--json')).stdout).files, [{ path: 'src/Moved.tsx', user: 'bob', conflicts: [] }]);
  assert.equal((await alice.hook('Stop')).json, null);
  const inMerge = async () => JSON.parse((await alice.coop('merge-check', '--json')).stdout).files.map((file) => file.whole);
  for (const [attribute, whole] of [['src/list/*.tsx -merge', 'deleted-there'], ['src/list/*.tsx binary', 'deleted-there'], ['src/Moved.tsx -merge', undefined]]) {
    put(alice.clone, '.gitattributes', `${attribute}\n`);
    assert.deepEqual(await inMerge(), [whole], `${attribute}: git goes by the new path`);
  }
  rmSync(join(alice.clone, '.gitattributes'));

  assert.match(denied(await change('src/Moved.tsx', 'two', 'II')), /deleted this file/, 'he changed that line where it is now');
  assert.match(denied(await change('src/Split.tsx', 'six', '6')), /deleted this file/, 'most of it is not there');
  await alice.hook('PreToolUse', { tool: 'Read', file: 'src/Late.tsx' });
  await alice.coop('show', 'src/Late.tsx', '--from', 'bob');
  put(bob.clone, 'src/list/Another.tsx', 'export const another = 1;\n');
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, ['src/list/Another.tsx']);
  const { pid } = JSON.parse(readFileSync(join(bob.clone, '.git', 'coop', 'daemon.json'), 'utf8'));
  if (process.platform !== 'win32') {
    process.kill(pid, 'SIGSTOP');
    try {
      assert.match(denied(await change('src/Late.tsx', 'six', '6')), /deleted this file/, 'where it went is not known in time');
    } finally {
      process.kill(pid, 'SIGCONT');
    }
  }

  for (const [dev, message] of [[bob, 'move'], [alice, 'six']]) {
    await git(dev.clone, 'add', '-A');
    await git(dev.clone, 'commit', '-qm', message);
  }
  await git(alice.clone, 'fetch', '-q', bob.clone, 'HEAD');
  await git(alice.clone, 'merge', '-q', '--no-edit', 'FETCH_HEAD');
  assert.equal(readFileSync(join(alice.clone, 'src/list/Moved.tsx'), 'utf8'), moved.replace("'six'", "'6'"), 'as git does');
});

test('who moves a file that a teammate is changing is told of no conflict once git carries the change over, nor are two who moved one to the same place (#297)', async (t) => {
  const text = (name) => ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'].map((line) => `export const ${name}_${line} = '${line}';\n`).join('\n');
  const { alice, bob, sees, heard } = await setup(t, { 'src/Moved.tsx': text('moved'), 'src/Same.tsx': text('same') });
  put(alice.clone, 'src/Moved.tsx', text('moved').replace("'six'", "'6'"));
  put(alice.clone, 'src/list/Same.tsx', text('same').replace("'six'", "'6'"));
  rmSync(join(alice.clone, 'src/Same.tsx'));
  await alice.hook('PostToolUse', { tool: 'Bash' });
  await sees(bob, alice, ['src/Moved.tsx', 'src/Same.tsx', 'src/list/Same.tsx']);

  // Deleted first, and written elsewhere, under another name, by the next command.
  rmSync(join(bob.clone, 'src/Moved.tsx'));
  await heard(bob, /you deleted src\/Moved\.tsx, which alice is changing: that is a conflict at merge time/);
  put(bob.clone, 'src/far/Other.tsx', text('moved').replace("'two'", "'2'"));
  await heard(bob, /src\/Moved\.tsx now merges cleanly with alice's/);
  put(bob.clone, 'src/list/Same.tsx', text('same').replace("'two'", "'2'"));
  rmSync(join(bob.clone, 'src/Same.tsx'));
  assert.doesNotMatch((await bob.hook('PostToolUse', { tool: 'Bash' })).stdout, /conflict/);
  await sees(alice, bob, ['src/far/Other.tsx', 'src/list/Same.tsx']);
  for (const dev of [alice, bob]) {
    const { files } = JSON.parse((await dev.coop('merge-check', '--json')).stdout);
    assert.deepEqual(files.map(({ path, whole, conflicts }) => [path, whole, conflicts]).sort(), [['src/Moved.tsx', undefined, []], ['src/Same.tsx', undefined, []], ['src/list/Same.tsx', undefined, []]]);
    assert.doesNotMatch((await dev.hook('Stop')).stdout, /conflict/);
  }
});

test('of a restructure with more files than are asked for, one that keeps its name is followed all the same, and no import is told (#297)', async (t) => {
  const files = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`src/part${i}.ts`, `export const one${i} = 'one';\n// ${'x'.repeat(200)}\nexport const two${i} = 'two';\n`]));
  const { alice, bob, sees } = await setup(t, files);
  for (const [path, text] of Object.entries(files)) {
    put(bob.clone, path.replace('src/', 'src/parts/'), text);
    rmSync(join(bob.clone, path));
  }
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, Object.keys(files).flatMap((path) => [path, path.replace('src/', 'src/parts/')]));
  for (const i of [0, 59]) {
    const answer = await alice.hook('PreToolUse', { tool: 'Edit', file: `src/part${i}.ts`, toolInput: { old_string: "'two'", new_string: "'2'" } });
    assert.equal(denied(answer), '', `src/part${i}.ts`);
    assert.match(answer.json.hookSpecificOutput.additionalContext, /merges with their version/);
  }
  const { stdout } = await alice.hook('PreToolUse', { tool: 'Write', file: 'src/new.ts', toolInput: { content: "import { one3 } from './part3';\nexport const three = one3;\n" } });
  assert.doesNotMatch(stdout, /no longer has/);
});

for (const took of ['src/lib/documents.ts', 'src/Long.tsx']) {
  test(`built on his ${took}, and he moves src/Long.tsx: ${took === 'src/Long.tsx' ? 'a stop, for restack looks for it by its name' : 'no stop and no hold, for restack follows it'} (#297)`, async (t) => {
    const long = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'].map((name) => `export const ${name} = '${name}';\n`).join('\n');
    const { alice, bob, sees, adopt, land } = await setup(t, { 'src/Long.tsx': long });
    put(bob.clone, 'src/lib/documents.ts', helpers.replace('=> id;', '=> id.trim();'));
    const his = long.replace("'one'", "'1'");
    put(bob.clone, 'src/Long.tsx', his);
    await bob.hook('PostToolUse', { tool: 'Bash' });
    await sees(alice, bob, ['src/lib/documents.ts', 'src/Long.tsx']);
    assert.equal((await adopt(alice, took, '--from', 'bob')).code, 0);
    put(bob.clone, 'src/list/Long.tsx', his);
    rmSync(join(bob.clone, 'src/Long.tsx'));
    await bob.hook('PostToolUse', { tool: 'Bash' });
    await sees(alice, bob, ['src/list/Long.tsx']);
    const stop = denied(await alice.hook('PreToolUse', { tool: 'Edit', file: 'src/Long.tsx', toolInput: { old_string: "'six'", new_string: "'6'" } }));
    if (took === 'src/Long.tsx') return assert.match(stop, /deleted this file/);
    assert.equal(stop, '');
    put(alice.clone, 'src/Long.tsx', long.replace("'six'", "'6'"));
    await alice.hook('PostToolUse', { tool: 'Edit', file: 'src/Long.tsx' });
    assert.equal((await alice.hook('Stop')).json, null);
    assert.ok(!(await land()).includes('src/Long.tsx'));
    assert.equal(readFileSync(join(alice.clone, 'src/list/Long.tsx'), 'utf8'), his.replace("'six'", "'6'"));
  });
}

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
