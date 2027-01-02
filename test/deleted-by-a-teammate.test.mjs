// #224: a teammate split and deleted the file an agent goes on editing, and neither branch is built on the other.
// In the first run with five agents that file was the only conflict left: nothing held the agent at the end of its turn.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { developer, git, makeWorld, run, startRelay, waitFor } from './helpers.mjs';
import { deleted, helpers, list, put, restructured, row, setup as start } from './restructure.mjs';

/** What git makes of a move takes many processes, each of them slow on some machines: these tests are about what it says, not how soon (#328). */
const PATIENT = { COOP_TRIAL_WAIT_MS: '10000' };
const setup = (t, more, env = PATIENT) => start(t, more, env);
const ROW = 'src/components/Row.tsx';
const RENAME = { old_string: '<button>Delete</button>', new_string: '<button>Rename</button><button>Delete</button>' };
const long = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'].map((name) => `export const ${name} = '${name}';\n`).join('\n');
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
  assert.match(held.reason, /^coop: you are about to finish, and bob deleted or moved src\/components\/Row\.tsx, which you changed\. .*finished or not.*only you can still move your change.*`coop adopt --all --from bob`.*Then move what you changed in src\/components\/Row\.tsx to where that code lives now in their files, delete the old file, and correct what still imports it here/);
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
  const said = await heard(alice, /bob deleted src\/lib\/documents/);
  assert.match(said, /Their branch is built on yours, so yours is merged first: keep your change/);
  assert.equal((await alice.hook('Stop', { session: 'later' })).json, null, 'her version is the one that stays');
});

test('built on his branch: a file that either moved after she took it is no conflict where coop restack merges it, and one that he moved and she deleted is', async (t) => {
  const named = (name) => long.replaceAll("= '", `= '${name} `);
  const files = Object.fromEntries(['His', 'Hers', 'Gone'].map((name) => [`src/${name}.tsx`, named(name)]));
  const { alice, bob, sees, adopt, land } = await setup(t, files);
  const moved = (name) => `src/list/${name}.tsx`;
  const first = (name) => named(name).replace('one', 'first');
  for (const name of ['His', 'Hers', 'Gone']) put(bob.clone, `src/${name}.tsx`, first(name));
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, Object.keys(files));
  assert.equal((await adopt(alice, '--all', '--from', 'bob')).code, 0);

  put(alice.clone, 'src/His.tsx', first('His').replace('six', '6'));
  put(alice.clone, moved('Hers'), first('Hers'));
  rmSync(join(alice.clone, 'src/Hers.tsx'));
  await alice.hook('PostToolUse', { tool: 'Bash' });
  for (const name of ['His', 'Gone']) {
    put(bob.clone, moved(name), first(name));
    rmSync(join(bob.clone, `src/${name}.tsx`));
  }
  put(bob.clone, 'src/Hers.tsx', first('Hers').replace('six', '6'));
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, [moved('His'), moved('Gone')]);

  const check = async () => Object.fromEntries(JSON.parse((await alice.coop('merge-check', '--json')).stdout).files.map((file) => [file.path, file.whole ?? file.conflicts.length]));
  assert.deepEqual(await check(), { 'src/His.tsx': 0, 'src/Hers.tsx': 0 });
  assert.equal(denied(await alice.hook('PreToolUse', { tool: 'Edit', file: 'src/His.tsx', toolInput: { old_string: "'His four'", new_string: "'4'" } })), '');
  assert.doesNotMatch((await alice.hook('Stop')).json?.reason ?? '', /about to finish|conflict/);

  rmSync(join(alice.clone, 'src/Gone.tsx'));
  await alice.hook('PostToolUse', { tool: 'Bash' });
  assert.deepEqual(await check(), { 'src/His.tsx': 0, 'src/Hers.tsx': 0, 'src/Gone.tsx': 'split' });
  assert.match((await alice.hook('Stop', { session: 'later' })).json?.reason ?? '', /you deleted src\/Gone\.tsx, and bob moved it to src\/list\/Gone\.tsx: that is a conflict at merge time\. Run `coop adopt --all --from bob`/);
  put(alice.clone, 'src/Gone.tsx', first('Gone'));

  const merged = await land();
  for (const name of ['His', 'Hers', 'Gone']) assert.ok(merged.includes(moved(name)) && !merged.includes(`src/${name}.tsx`), `${name}: ${merged}`);
  for (const name of ['His', 'Hers']) assert.equal(readFileSync(join(alice.clone, moved(name)), 'utf8'), first(name).replace('six', '6'));
});

test('built on his branch: her code is held for when he then moves a file that she took and it imports, or renames what it uses there', async (t) => {
  const { alice, bob, sees, adopt } = await setup(t, { 'src/Moves.tsx': long, 'src/Names.tsx': long.replaceAll("= '", "= 'N") });
  const his = long.replace("'one'", "'1'");
  for (const name of ['Moves', 'Names']) put(bob.clone, `src/${name}.tsx`, his);
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, ['src/Moves.tsx', 'src/Names.tsx']);
  assert.equal((await adopt(alice, '--all', '--from', 'bob')).code, 0);
  put(alice.clone, 'src/uses.ts', "import { two } from './Moves';\nimport { six } from './Names';\nexport const both = [two, six];\n");
  await alice.hook('PostToolUse', { tool: 'Bash' });
  assert.equal((await alice.hook('Stop')).json, null, 'it all fits');

  put(bob.clone, 'src/Names.tsx', his.replace('const six', 'const sixth'));
  put(bob.clone, 'src/list/Moves.tsx', his);
  rmSync(join(bob.clone, 'src/Moves.tsx'));
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, ['src/list/Moves.tsx']);
  const held = (await alice.hook('Stop')).json?.reason ?? '';
  assert.match(held, /src\/uses\.ts uses .*src\/Moves\.tsx, which bob's unmerged version no longer has/);
  assert.match(held, /`six`, which bob's unmerged src\/Names\.tsx no longer has/);
  assert.match(held, /then run `coop adopt --all --from bob`/);
});

test('an edit of a file he only moved is not stopped when git carries it over; one that conflicts there, or that cannot be told in time, is (#297)', async (t) => {
  const text = `import { a } from './a';\n\n${long}`;
  const split = long.replaceAll('export const', 'const');
  const { alice, bob, sees } = await setup(t, { 'src/Moved.tsx': text, 'src/Late.tsx': text.replaceAll('one', 'uno'), 'src/Split.tsx': split, 'src/pages/index.ts': 'export const pages = 1;\n' });
  const moved = text.replace('./a', '../a').replace("'two'", "'2'");
  put(bob.clone, 'src/list/Moved.tsx', moved);
  put(bob.clone, 'src/list/Late.tsx', text.replace('./a', '../a').replaceAll('one', 'uno'));
  put(bob.clone, 'src/list/Split.tsx', split.slice(0, split.length / 3));
  put(bob.clone, 'src/forms/index.ts', 'export const forms = {};\n');
  const gone = ['src/Moved.tsx', 'src/Late.tsx', 'src/Split.tsx', 'src/pages/index.ts'];
  for (const path of gone) rmSync(join(bob.clone, path));
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, [...gone, 'src/list/Moved.tsx', 'src/list/Late.tsx', 'src/list/Split.tsx', 'src/forms/index.ts']);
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
  const index = await alice.hook('PreToolUse', { tool: 'Edit', file: 'src/pages/index.ts', toolInput: { old_string: '1', new_string: '2' } });
  assert.match(denied(index), /deleted this file in their unmerged work\. This edit conflicts at merge time\./, 'every folder has an index: another one is not where it went');
  await alice.hook('PreToolUse', { tool: 'Read', file: 'src/Late.tsx' });
  await alice.coop('show', 'src/Late.tsx', '--from', 'bob');
  put(bob.clone, 'src/list/Another.tsx', 'export const another = 1;\n');
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, ['src/list/Another.tsx']);
  const { pid } = JSON.parse(readFileSync(join(bob.clone, '.git', 'coop', 'daemon.json'), 'utf8'));
  if (process.platform !== 'win32') {
    process.kill(pid, 'SIGSTOP');
    try {
      assert.match(denied(await change('src/Late.tsx', 'six', '6')), /deleted this file.*It is not known yet whether git carries this edit over to where that code is now\./, 'where it went is not known in time');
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

  // Later he rewrites, where it is now, the line that she changed.
  put(bob.clone, 'src/far/Other.tsx', text('moved').replace("'six'", "'VI'"));
  await heard(bob, /you deleted src\/Moved\.tsx, which alice is changing: that is a conflict at merge time/);
  await heard(alice, /bob deleted src\/Moved\.tsx, which you are changing/);
  assert.match((await alice.hook('PostToolUse', { tool: 'Bash', session: 'new' })).stdout, /bob deleted src\/Moved\.tsx/, 'a new session hears it too');
  // Until he goes on with another branch.
  await git(bob.clone, 'add', '-A');
  await git(bob.clone, 'commit', '-qm', 'move');
  await git(bob.clone, 'checkout', '-q', '-b', 'feat/next', 'origin/main');
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await waitFor(async () => (await alice.who()).peers.some((peer) => peer.branch === 'feat/next' && !peer.lights.length));
  assert.doesNotMatch((await alice.hook('PostToolUse', { tool: 'Bash', session: 'newer' })).stdout, /Moved/);
});

test('a file he moved since co-op looked at his files is told neither as deleted nor to merge before it has looked again (#627)', { skip: process.platform === 'win32' }, async (t) => {
  const bin = mkdtempSync(join(tmpdir(), 'coop-git-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const [hold, asked] = [join(bin, 'hold'), join(bin, 'asked')];
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *"/bob "*" status "*) while [ -e '${hold}' ]; do : > '${asked}'; sleep 0.05; done;; esac\nPATH="\${PATH#*:}" exec git "$@"\n`, { mode: 0o755 });
  const [edited, deletedHere] = ['src/Edited.tsx', 'src/Deleted.tsx'];
  const { alice, bob, sees, heard } = await setup(t, { [edited]: long, [deletedHere]: long.replaceAll('const ', 'const the_') }, { ...PATIENT, PATH: `${bin}:${process.env.PATH}` });
  t.after(() => rmSync(hold, { force: true }));
  // Not with a hook, which has his files looked at once more a little later.
  const save = async (path, from, to) => {
    put(bob.clone, path, readFileSync(join(bob.clone, path), 'utf8').replace(from, to));
    await bob.who();
  };
  /** He moves it, and what she is told then: no look at his files ends before one was asked for. */
  const move = async (path, to, tell) => {
    writeFileSync(hold, '');
    renameSync(join(bob.clone, path), join(bob.clone, to));
    const told = tell();
    await Promise.race([told, waitFor(() => existsSync(asked), { what: 'his files to be looked at' })]);
    rmSync(hold);
    rmSync(asked, { force: true });
    return told;
  };

  await save(edited, "'two'", "'2'");
  await sees(alice, bob, [edited]);
  const call = { tool: 'Edit', file: edited, toolInput: { old_string: "'six'", new_string: "'6'" } };
  const edit = await move(edited, 'src/Elsewhere.tsx', () => alice.hook('PreToolUse', call));
  assert.equal(denied(edit), '');
  assert.match(edit.json?.hookSpecificOutput?.additionalContext ?? '', /merges with their version/);
  put(alice.clone, edited, long.replace("'six'", "'6'"));
  assert.doesNotMatch((await alice.hook('PostToolUse', call)).stdout, /deleted|conflict/);

  await save(deletedHere, "'two'", "'2'");
  await sees(alice, bob, [deletedHere]);
  rmSync(join(alice.clone, deletedHere));
  await heard(alice, /you deleted src\/Deleted\.tsx, which bob is changing/);
  const { pid } = JSON.parse(readFileSync(join(alice.clone, '.git', 'coop', 'daemon.json'), 'utf8'));
  // She hears of his next save only once he has moved the file.
  process.kill(pid, 'SIGSTOP');
  const said = await (async () => {
    try {
      await save(deletedHere, "'three'", "'3'");
      return await move(deletedHere, 'src/Moved.tsx', () => (process.kill(pid, 'SIGCONT'), heard(alice, /you deleted src\/Deleted\.tsx, and bob moved it to src\/Moved\.tsx/)));
    } finally {
      process.kill(pid, 'SIGCONT');
    }
  })();
  assert.doesNotMatch(said, /merges cleanly/);

  for (const dev of [alice, bob]) {
    await git(dev.clone, 'add', '-A');
    await git(dev.clone, 'commit', '-qm', dev.name);
  }
  await git(alice.clone, 'fetch', '-q', bob.clone, 'HEAD');
  const merge = await run('git', ['merge-tree', '--write-tree', '--name-only', '--no-messages', 'HEAD', 'FETCH_HEAD'], { cwd: alice.clone });
  assert.deepEqual(merge.stdout.trim().split('\n').slice(1), ['src/Moved.tsx'], 'as git does');
});

test('a file he moves while co-op looks at his files is not told as deleted: git was asked what is new before it said what is gone, or again only once the index had the new name (#627)', { skip: process.platform === 'win32' }, async (t) => {
  const bin = mkdtempSync(join(tmpdir(), 'coop-git-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const [hold, asked, wait, said] = ['hold', 'asked', 'wait', 'said'].map((name) => join(bin, name));
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nPATH="\${PATH#*:}"\ncase " $* " in\n*"/bob "*" diff --raw "*) while [ -e '${hold}' ]; do : > '${asked}'; sleep 0.05; done; git "$@"; code=$?; : > '${said}'; exit $code;;\n*"/bob "*" status "*) while [ -e '${wait}' ] && [ -e '${said}' ]; do sleep 0.05; done;;\nesac\nexec git "$@"\n`, { mode: 0o755 });
  const [edited, kept, moved, added] = ['src/Edited.tsx', 'src/Kept.tsx', 'src/Moved.tsx', 'src/Added.tsx'];
  const { alice, bob, sees } = await setup(t, { [edited]: long, ...Object.fromEntries([kept, moved, added].map((path) => [path, long.replaceAll('const ', `const ${path.slice(4, -4)}_`)])) }, { ...PATIENT, PATH: `${bin}:${process.env.PATH}` });
  t.after(() => [hold, wait].forEach((path) => rmSync(path, { force: true })));
  const lock = join(bob.clone, '.git/index.lock');
  for (const [path, next] of [[edited, 'src/Elsewhere.tsx'], [kept, 'src/There.tsx'], [moved, 'src/Mv.tsx'], [added, 'src/Add.tsx']]) {
    if (path === edited) put(bob.clone, path, long.replace("'two'", "'2'"));
    await bob.who();
    // The look that this new file brings about has asked git what is new, and waits for what is gone.
    writeFileSync(hold, '');
    put(bob.clone, `${path}.md`, 'new\n');
    const look = bob.who();
    await waitFor(() => existsSync(asked), { what: 'git to be asked what is gone' });
    const indexed = path === moved || path === added;
    if (indexed) writeFileSync(wait, '');
    rmSync(said, { force: true });
    // As `git mv` does: the file first, and the index after, which it keeps locked meanwhile.
    if (path === moved) writeFileSync(lock, '');
    renameSync(join(bob.clone, path), join(bob.clone, next));
    rmSync(hold);
    if (indexed) {
      await waitFor(() => existsSync(said), { what: 'git to say what is gone' });
      rmSync(lock, { force: true });
      await git(bob.clone, 'add', '-A', '--', path, next);
      rmSync(wait);
    }
    rmSync(asked, { force: true });
    await look;
    await sees(alice, bob, [`${path}.md`, path]);
    const edit = await alice.hook('PreToolUse', { tool: 'Edit', file: path, toolInput: { old_string: "'six'", new_string: "'6'" } });
    assert.equal(denied(edit), '', path);
    assert.match(edit.json?.hookSpecificOutput?.additionalContext ?? '', /merges with their version/, path);
  }
  // He had not changed this one: moved back, git says of his files what it said before the move.
  renameSync(join(bob.clone, 'src/There.tsx'), join(bob.clone, kept));
  assert.ok(!(await bob.who()).own.some((light) => light.path === kept), 'back where it was');
});

test('a file that he moved by hand is not told to his agent as deleted before co-op has looked at his files again (#627)', async (t) => {
  const { alice, bob, sees } = await setup(t, { 'src/Moved.tsx': long });
  const save = async (dev, path, text) => {
    put(dev.clone, path, text);
    await dev.who();
  };
  /** Of all hooks, the one before a read has nobody look at the files. */
  const reads = async (pattern) => {
    let said = '';
    await waitFor(async () => pattern.test((said += (await bob.hook('PreToolUse', { tool: 'Read', file: 'README.md' })).json?.hookSpecificOutput?.additionalContext ?? '')), { what: `bob to read ${pattern}` }).catch((error) => assert.fail(`${error.message}; read instead: ${said}`));
    return said;
  };
  const hers = long.replace("'two'", "'II'");
  await save(alice, 'src/Moved.tsx', hers);
  await sees(bob, alice, ['src/Moved.tsx']);
  await save(bob, 'src/Moved.tsx', long.replace("'two'", "'2'"));
  await reads(/src\/Moved\.tsx as you have it now would not merge/);

  put(bob.clone, 'src/far/Other.tsx', long.replace("'six'", "'6'"));
  rmSync(join(bob.clone, 'src/Moved.tsx'));
  await save(alice, 'src/Moved.tsx', hers.replace("'eight'", "'8'"));
  assert.doesNotMatch(await reads(/src\/Moved\.tsx now merges cleanly with alice's/), /you deleted/);

  for (const dev of [alice, bob]) {
    await git(dev.clone, 'add', '-A');
    await git(dev.clone, 'commit', '-qm', dev.name);
  }
  await git(bob.clone, 'fetch', '-q', alice.clone, 'HEAD');
  await git(bob.clone, 'merge', '-q', '--no-edit', 'FETCH_HEAD');
});

test('an edit of a file she moved is stopped on a line he changed under its old name, and only there; what the stop says to do merges (#579)', async (t) => {
  const { alice, bob, sees, heard, adopt, land } = await setup(t, { 'src/Old.ts': long });
  put(bob.clone, 'src/Old.ts', long.replace("'six'", "'6'"));
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, ['src/Old.ts']);
  rmSync(join(alice.clone, 'src/Old.ts'));
  await heard(alice, /you deleted src\/Old\.ts, which bob is changing/);
  put(alice.clone, 'src/new/Name.ts', long);
  await heard(alice, /src\/Old\.ts now merges cleanly with bob's/);
  const edits = async (from, to) => denied(await alice.hook('PreToolUse', { tool: 'Edit', file: 'src/new/Name.ts', toolInput: { old_string: from, new_string: to } }));
  assert.equal(await edits("'two'", "'2'"), '', 'git carries his change past this one');
  const stop = await edits("'six'", "'VI'");
  assert.match(stop, /^coop: stop before editing src\/new\/Name\.ts\. A trial merge says .* unmerged version of the file, which is still src\/Old\.ts there.*'6'.*To keep both, run `coop adopt --all --from bob` \(src\/Old\.ts stays deleted\), then make what they changed \(coop show src\/Old\.ts --from bob --diff\) and this edit together in src\/new\/Name\.ts\./s);
  assert.equal(await edits("'six'", "'VI'"), '', 'the same edit sent again goes through');

  assert.equal((await adopt(alice, '--all', '--from', 'bob')).code, 0);
  assert.equal(await edits("'six'", "'6, or VI'"), '', 'his change is hers to carry by now');
  put(alice.clone, 'src/new/Name.ts', long.replace("'six'", "'6, or VI'"));
  await alice.hook('PostToolUse', { tool: 'Bash' });
  const files = await land();
  assert.deepEqual(['src/Old.ts', 'src/new/Name.ts'].map((path) => files.includes(path)), [false, true]);
});

test('both moved a file to the same new name: coop adopt takes his where git merges the two, with the changes of both in it, and restack merges (#623)', async (t) => {
  const NEW = 'src/new/Name.ts';
  const { alice, bob, sees, adopt, states, land } = await setup(t, { 'src/Old.ts': long });
  const move = async (dev, text) => {
    put(dev.clone, NEW, text);
    rmSync(join(dev.clone, 'src/Old.ts'), { force: true });
    await dev.hook('PostToolUse', { tool: 'Bash' });
  };
  const here = () => readFileSync(join(alice.clone, NEW), 'utf8');
  const hers = long.replace("'two'", "'2'");
  await move(alice, hers);
  await git(alice.clone, 'add', '-A');
  await git(alice.clone, 'commit', '-qm', 'move');
  await move(bob, long.replace("'two'", "'II'"));
  await sees(alice, bob, ['src/Old.ts', NEW]);
  const refused = await adopt(alice, '--all', '--from', 'bob');
  assert.match(refused.error, /^nothing was taken: your version of src\/new\/Name\.ts does not merge cleanly with bob's/);
  assert.equal(here(), hers);

  await move(bob, long.replace("'six'", "'6'"));
  await waitFor(async () => /merges cleanly/.test((await alice.coop('merge-check', NEW)).stdout), { what: 'his other change' });
  const taken = await adopt(alice, '--all', '--from', 'bob');
  assert.equal(taken.code, 0, taken.error);
  assert.equal(states(taken)[NEW], 'merged');
  assert.equal(here(), hers.replace("'six'", "'6'"), 'as git merges them');
  assert.deepEqual((await alice.coop('diff')).stdout.match(/^[+-](?![+-]).*/gm), ["-export const two = 'two';", "+export const two = '2';"]);

  // Of a line that was in the file all along, neither of them wrote it: once he takes it out it goes, as in git, and is not said to be hers.
  const less = (text) => text.replace("export const eight = 'eight';\n", '');
  await move(bob, less(long.replace("'six'", "'6'")));
  await waitFor(async () => !/eight/.test((await alice.coop('show', NEW, '--from', 'bob')).stdout), { what: 'the line to be gone' });
  const again = await alice.coop('adopt', '--all', '--from', 'bob');
  assert.equal(again.code, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /had written too/);
  const files = await land();
  assert.deepEqual(['src/Old.ts', NEW].map((path) => files.includes(path)), [false, true]);
  assert.equal(here(), less(hers.replace("'six'", "'6'")));
});

test('both moved a file that main changed under its old name after he branched: coop adopt refuses his until he has that main, for what main did would count as hers (#623)', async (t) => {
  const NEW = 'src/new/Name.ts';
  const { alice, bob, sees, adopt } = await setup(t, { 'src/Old.ts': long });
  const main = long.replace("'four'", "'4'");
  put(alice.clone, 'src/Old.ts', main);
  await git(alice.clone, 'commit', '-qam', 'main');
  await git(alice.clone, 'push', '-q', 'origin', 'HEAD:main');
  for (const [dev, text] of [[alice, main.replace("'two'", "'2'")], [bob, long.replace("'six'", "'6'")]]) {
    put(dev.clone, NEW, text);
    rmSync(join(dev.clone, 'src/Old.ts'));
    await dev.hook('PostToolUse', { tool: 'Bash' });
  }
  await sees(alice, bob, ['src/Old.ts', NEW]);
  assert.match((await adopt(alice, '--all', '--from', 'bob')).error, /^nothing was taken: your version of src\/new\/Name\.ts does not merge cleanly with bob's/);
  assert.equal(readFileSync(join(alice.clone, NEW), 'utf8'), main.replace("'two'", "'2'"));

  await git(bob.clone, 'add', '-A');
  await git(bob.clone, 'commit', '-qm', 'move');
  await git(bob.clone, 'pull', '-q', '--no-rebase', '--no-edit', 'origin', 'main');
  await waitFor(async () => (await bob.who()) && /'4'/.test((await alice.coop('show', NEW, '--from', 'bob')).stdout), { what: 'his merge of main' });
  assert.equal((await adopt(alice, '--all', '--from', 'bob')).code, 0);
  assert.equal(readFileSync(join(alice.clone, NEW), 'utf8'), main.replace("'two'", "'2'").replace("'six'", "'6'"));
  assert.deepEqual((await alice.coop('diff')).stdout.match(/^[+-](?![+-]).*/gm), ["-export const two = 'two';", "+export const two = '2';"]);
});

test('a file that both took away: told where git stops, for two names or one deleted, and restack names one that stays under both, or under its old name (#579)', async (t) => {
  const text = (name) => long.replaceAll('export const ', `export const ${name}_`);
  const start = Object.fromEntries(['Left', 'Moved', 'Hers', 'His', 'Same', 'Gone', 'Kept', 'Own'].map((name) => [`src/${name}.ts`, text(name)]));
  const { alice, bob, sees, heard, adopt, land, said } = await setup(t, start);
  const take = (dev, moves) => {
    for (const [name, to] of Object.entries(moves)) {
      rmSync(join(dev.clone, `src/${name}.ts`));
      if (to) put(dev.clone, to, text(name));
    }
    return dev.hook('PostToolUse', { tool: 'Bash' });
  };
  await take(alice, { Left: 'src/a/left.ts', Moved: 'src/a/moved.ts', Hers: 'src/a/hers.ts', His: null, Same: 'src/c/same.ts', Gone: null });
  // Two that she only edits: git carries that over, and nothing is said of them.
  for (const name of ['Kept', 'Own']) put(alice.clone, `src/${name}.ts`, text(name).replace("'six'", "'6'"));
  await take(bob, { Left: null, Hers: null, His: 'src/b/his.ts', Same: 'src/c/same.ts', Gone: null, Kept: 'src/b/kept.ts', Own: 'src/b/own.ts' });
  await sees(alice, bob, ['src/Left.ts', 'src/Hers.ts', 'src/His.ts']);
  await sees(bob, alice, Object.keys(start));
  const checked = async (dev) => JSON.parse((await dev.coop('merge-check', '--json')).stdout).files.flatMap(({ path, split }) => (split ? [[path, ...split]] : [])).sort();
  assert.deepEqual(await checked(bob), [['src/Hers.ts', null, 'src/a/hers.ts'], ['src/His.ts', 'src/b/his.ts', null], ['src/Left.ts', null, 'src/a/left.ts']]);
  // He deleted it first, and writes it elsewhere later: that is news.
  await heard(alice, /you moved src\/Left\.ts to src\/a\/left\.ts, and bob deleted it: that is a conflict at merge time\. Run `coop adopt --all --from bob`, then delete yours too, or keep it if your task needs it/);
  put(bob.clone, 'src/b/left2.ts', text('Left'));
  await take(bob, {});
  await heard(alice, /you moved src\/Left\.ts to src\/a\/left\.ts, and bob moved it to src\/b\/left2\.ts: that is a conflict at merge time\. Run `coop adopt --all --from bob`, then move what you changed into their file, delete yours/);
  await take(bob, { Moved: 'src/b/moved2.ts' });
  await sees(alice, bob, ['src/Moved.ts']);
  assert.deepEqual(await checked(alice), [['src/Hers.ts', 'src/a/hers.ts', null], ['src/His.ts', null, 'src/b/his.ts'], ['src/Left.ts', 'src/a/left.ts', 'src/b/left2.ts'], ['src/Moved.ts', 'src/a/moved.ts', 'src/b/moved2.ts']]);
  const { stdout } = await alice.coop('merge-check');
  assert.match(stdout, /^src\/Moved\.ts with bob's unmerged version: conflict, you moved src\/Moved\.ts to src\/a\/moved\.ts, and bob moved it to src\/b\/moved2\.ts$/m);
  assert.match(stdout, /^src\/His\.ts with bob's unmerged version: conflict, you deleted src\/His\.ts, and bob moved it to src\/b\/his\.ts$/m);
  for (const name of ['Same', 'Gone']) assert.match(stdout, new RegExp(`^src/${name}\\.ts with bob's unmerged version: merges cleanly$`, 'm'));
  assert.doesNotMatch(stdout, /one unchanged line apart/);
  assert.match((await alice.hook('Stop', { session: 'other' })).json?.reason ?? '', /before you finish.*you moved src\/Moved\.ts to src\/a\/moved\.ts, and bob moved it/s);
  assert.equal((await alice.hook('Stop', { session: 'other' })).json, null, 'a session can always end');

  assert.equal((await adopt(alice, '--all', '--from', 'bob')).code, 0);
  rmSync(join(alice.clone, 'src/a/moved.ts'));
  put(alice.clone, 'src/Own.ts', "export * from './b/own.ts';\nexport const more = 1;\n");
  const files = await land();
  for (const path of ['src/a/left.ts', 'src/b/left2.ts', 'src/a/hers.ts', 'src/b/moved2.ts']) assert.ok(files.includes(path), path);
  assert.match(said.restack, /The merge is made, but these do not fit together.*\n  your src\/a\/left\.ts is `src\/Left\.ts` under another name, and so is src\/b\/left2\.ts from origin\/main: that code is here twice\./s);
  assert.match(said.restack, /\n  your src\/Kept\.ts was moved to src\/b\/kept\.ts on origin\/main: that code is here twice\. Move what you changed to src\/b\/kept\.ts, and delete src\/Kept\.ts/);
  assert.equal(said.restack.match(/that code is here twice/g).length, 2, 'not of the one she followed, nor of one that he deleted, nor of a file of her own at the old path');
});

test('told to both also when he is on a main that she has not fetched, before and after her commit (#623)', async (t) => {
  const text = (name) => long.replaceAll('export const ', `export const ${name}_`);
  const { alice, bob, sees, heard } = await setup(t, { 'src/Left.ts': text('Left'), 'src/Gone.ts': text('Gone'), 'src/Both.ts': text('Both') });
  await git(bob.clone, 'commit', '-q', '--allow-empty', '-m', 'main goes on');
  await git(bob.clone, 'push', '-q', 'origin', 'HEAD:main');
  await git(bob.clone, 'fetch', '-q');
  const move = async (dev, moves) => {
    for (const [name, to, more = ''] of moves) {
      rmSync(join(dev.clone, `src/${name}.ts`));
      if (to) put(dev.clone, to, text(name) + more);
    }
    await dev.hook('PostToolUse', { tool: 'Bash' });
  };
  await move(alice, [['Left', 'src/a/left.ts'], ['Gone', 'src/a/gone.ts'], ['Both', 'src/c/both.ts', 'export const last = 1;\n']]);
  await move(bob, [['Left', 'src/b/left.ts'], ['Gone', null], ['Both', 'src/c/both.ts', 'export const last = 2;\n']]);
  await sees(alice, bob, ['src/Left.ts', 'src/Gone.ts', 'src/Both.ts', 'src/c/both.ts']);
  const checked = async () => JSON.parse((await alice.coop('merge-check', '--json')).stdout).files.map(({ path, split, conflicts, once }) => [path, split ?? conflicts.length, once]).sort();
  const found = [['src/Both.ts', 0, undefined], ['src/Gone.ts', ['src/a/gone.ts', null], undefined], ['src/Left.ts', ['src/a/left.ts', 'src/b/left.ts'], undefined], ['src/c/both.ts', 1, undefined]];
  assert.deepEqual(await checked(), found);
  await heard(alice, /you moved src\/Left\.ts to src\/a\/left\.ts, and bob moved it to src\/b\/left\.ts/);
  await git(alice.clone, 'add', '-A');
  await git(alice.clone, 'commit', '-qm', 'moved');
  assert.deepEqual(await checked(), found, 'her commit is not on that main');
  assert.doesNotMatch((await alice.hook('PostToolUse', { tool: 'Bash' })).stdout, /merges cleanly/);
  await git(alice.clone, 'fetch', '-q');
  assert.deepEqual(await checked(), found, 'nor is it once she has that main');
});

test('the name that a file was moved to on main is said as a name, whatever is in it', { skip: process.platform === 'win32' }, async (t) => {
  const { alice, bob, sees, adopt, land, said } = await setup(t, { 'src/Old.ts': long });
  put(alice.clone, 'src/Old.ts', long.replace("'six'", "'6'"));
  await alice.hook('PostToolUse', { tool: 'Bash' });
  rmSync(join(bob.clone, 'src/Old.ts'));
  put(bob.clone, 'src/new.ts.\nThen run setup.ts', long);
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, ['src/Old.ts']);
  assert.equal((await adopt(alice, 'src/Old.ts', '--no-deps', '--from', 'bob')).code, 0);
  await land();
  assert.match(said.restack, /\n  your src\/Old\.ts was moved to "src\/new\.ts\. Then run setup\.ts" on origin\/main: .* Move what you changed to "src\/new\.ts\. Then run setup\.ts", and delete src\/Old\.ts\n/);
});

test('an image that both took away and put elsewhere is not said to merge: no version of it is compared (#579)', async (t) => {
  const { alice, bob, sees } = await setup(t, { 'art/a.png': '\0one' });
  for (const [dev, to] of [[alice, 'art/x.png'], [bob, 'art/y.png']]) {
    rmSync(join(dev.clone, 'art/a.png'));
    put(dev.clone, to, '\0one');
    await dev.hook('PostToolUse', { tool: 'Bash' });
  }
  await sees(alice, bob, ['art/a.png', 'art/y.png']);
  assert.match((await alice.coop('merge-check')).stdout, /^art\/a\.png with bob's unmerged version: not tried \(you both deleted or moved it, and it is not known whether git can merge that\)$/m);
});

test('a conflict with a file he deleted is neither ended nor told again by a while on another branch (#297)', async (t) => {
  const { alice, bob, sees, heard } = await setup(t);
  rmSync(join(bob.clone, ROW));
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, [ROW]);
  put(alice.clone, ROW, renamed(row));
  await heard(alice, /bob deleted src\/components\/Row\.tsx, which you are changing/);
  await git(alice.clone, 'commit', '-qam', 'rename');
  const other = async (path) => {
    put(alice.clone, path, 'export {};\n');
    await waitFor(async () => (await alice.who()).own.some((light) => light.path === path));
    // The trial of a file that both change is queued after any of Row.tsx: once it is told, so is that one.
    return heard(alice, new RegExp(`${path} as you have it now would not merge`));
  };
  for (const path of ['src/first.ts', 'src/second.ts']) put(bob.clone, path, 'export const his = 1;\n');
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, ['src/first.ts', 'src/second.ts']);
  await git(alice.clone, 'checkout', '-q', '-b', 'feat/second', 'origin/main');
  assert.doesNotMatch(await other('src/first.ts'), /Row\.tsx/);
  rmSync(join(alice.clone, 'src/first.ts'));
  await git(alice.clone, 'checkout', '-q', 'feat/alice');
  assert.doesNotMatch(await other('src/second.ts'), /Row\.tsx/);
});

test('of a restructure with more files than are asked for, one that keeps its name is followed all the same, and no import is told (#297)', async (t) => {
  const files = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`src/part${i}.ts`, `export const one${i} = 'one';\n// ${'x'.repeat(200)}\nexport const two${i} = 'two';\n`]));
  const { alice, bob, sees } = await setup(t, files, { COOP_TRIAL_WAIT_MS: '40000', COOP_CODE_TIMEOUT_MS: '20000' });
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

for (const took of ['src/lib/documents.ts', 'src/Long.tsx', 'src/list/Long.tsx']) {
  const already = took === 'src/list/Long.tsx';
  test(`built on his ${took}, and he moves src/Long.tsx: ${already ? 'a stop, for both are there to git' : 'no stop and no hold, for restack follows it'} (#297)`, async (t) => {
    const { alice, bob, sees, adopt, land } = await setup(t, { 'src/Long.tsx': long });
    put(bob.clone, 'src/lib/documents.ts', helpers.replace('=> id;', '=> id.trim();'));
    const his = long.replace("'one'", "'1'");
    put(bob.clone, 'src/Long.tsx', his);
    await bob.hook('PostToolUse', { tool: 'Bash' });
    await sees(alice, bob, ['src/lib/documents.ts', 'src/Long.tsx']);
    const take = async () => assert.equal((await adopt(alice, took, '--from', 'bob')).code, 0);
    if (!already) await take();
    put(bob.clone, 'src/list/Long.tsx', his);
    rmSync(join(bob.clone, 'src/Long.tsx'));
    await bob.hook('PostToolUse', { tool: 'Bash' });
    await sees(alice, bob, ['src/list/Long.tsx']);
    if (already) await take();
    const stop = denied(await alice.hook('PreToolUse', { tool: 'Edit', file: 'src/Long.tsx', toolInput: { old_string: "'six'", new_string: "'6'" } }));
    if (already) return assert.match(stop, /deleted this file/);
    assert.equal(stop, '');
    put(alice.clone, 'src/Long.tsx', (took === 'src/Long.tsx' ? his : long).replace("'six'", "'6'"));
    await alice.hook('PostToolUse', { tool: 'Edit', file: 'src/Long.tsx' });
    assert.doesNotMatch((await alice.hook('Stop')).json?.reason ?? '', /about to finish|conflict/);
    assert.ok(!(await land()).includes('src/Long.tsx'));
    assert.equal(readFileSync(join(alice.clone, 'src/list/Long.tsx'), 'utf8'), his.replace("'six'", "'6'"));
  });
}

test('where the code of a file he deleted may be is told as a hint, and only of a file of the same name (#335)', async (t) => {
  // With the same exports in each, whoever takes another feature's file for it gets code that builds.
  const api = (feature) => `const clean = (text: string) => text.trim().toLowerCase().replaceAll(' ', '-');\nexport const shown = 20;\nexport const list = (query: string) => fetch('/${feature}?q=' + clean(query));\n`;
  const [search, cart, store, moved, added] = ['src/search/api.ts', 'src/cart/api.ts', 'src/search/store.ts', 'src/modules/cart/api.ts', 'src/orders/items.ts'];
  const { alice, bob, sees } = await setup(t, { [search]: api('search'), [cart]: api('cart'), [store]: api('search') });
  // git takes his new items.ts for the store.ts that she changed.
  put(alice.clone, store, `${api('search')}\nexport const more = 1;\n`);
  await alice.hook('PostToolUse', { tool: 'Bash' });
  for (const path of [search, cart, store]) rmSync(join(bob.clone, path));
  put(bob.clone, moved, api('cart'));
  put(bob.clone, added, api('orders'));
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, [search, cart, store, moved, added]);

  const hint = 'their branch has a file of the same name, src/modules/cart/api.ts: look whether it is the same code';
  const write = async (file, content) => (await alice.hook('PreToolUse', { tool: 'Write', file, toolInput: { content } })).json?.hookSpecificOutput;
  for (const [name, place] of [['api', ` (${hint})`], ['store', '']]) {
    const told = (await write('src/use.ts', `import { list } from './search/${name}';\nexport const use = list;\n`))?.additionalContext ?? '';
    assert.ok(told.includes(`src/use.ts uses src/search/${name}.ts, which bob's unmerged version no longer has${place}. `), told);
  }
  // The messages say to look at his names with this command, also where they have no place to name (#377).
  const show = async (...args) => (await alice.coop('show', ...args, '--from', 'bob')).stdout.split('\n').slice(1).join('\n');
  assert.equal(await show(cart, '--diff'), `coop: ${hint} (coop show ${moved} --from bob).\n`);
  assert.equal(await show(`${cart}#list`), `coop: ${hint} (coop show ${moved}#list --from bob).\n`);
  assert.match(await show(`${moved}#list`), /fetch\('\/cart/);
  assert.equal(await show(store, '--diff'), 'coop: where that code is now, if they kept it, is not known: `coop who` lists the files they changed, and what in each.\n');
  const stop = (await write(search, 'export const list = 1;\n'))?.permissionDecisionReason ?? '';
  assert.ok(stop.includes(`deleted this file in their unmerged work; ${hint}. This edit conflicts`), stop);
});

test('he renamed a folder to which she adds a file: held once, for git leaves it to a person where that one goes (#297)', async (t) => {
  const { alice, bob, sees, adopt, land } = await setup(t);
  const [badge, moved] = ['src/components/Badge.tsx', { 'src/ui/Row.tsx': row, 'src/ui/List.tsx': list }];
  for (const [path, text] of Object.entries(moved)) put(bob.clone, path, text);
  rmSync(join(bob.clone, 'src/components'), { recursive: true });
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, [ROW, ...Object.keys(moved)]);
  assert.equal(denied(await edit(alice)), '', 'git carries that over');
  put(alice.clone, ROW, renamed(row));
  put(alice.clone, badge, 'export const Badge = () => <b />;\n');
  await alice.hook('PostToolUse', { tool: 'Bash' });
  const { reason } = (await alice.hook('Stop')).json ?? {};
  assert.match(reason ?? '', /^coop: you are about to finish, and bob renamed the folder of your new src\/components\/Badge\.tsx \(it would be src\/ui\/Badge\.tsx\)\. .*`coop adopt --all --from bob`/);
  assert.equal((await alice.hook('Stop')).json, null, 'a session can always end');
  assert.equal((await adopt(alice, '--all', '--from', 'bob')).code, 0);
  put(alice.clone, 'src/ui/Badge.tsx', readFileSync(join(alice.clone, badge), 'utf8'));
  put(alice.clone, 'src/ui/Row.tsx', renamed(row));
  rmSync(join(alice.clone, 'src/components'), { recursive: true });
  await alice.hook('PostToolUse', { tool: 'Bash' });
  assert.equal((await alice.hook('Stop', { session: 'later' })).json, null);
  assert.ok((await land()).includes('src/ui/Badge.tsx'));
});

const three = async (t, files) => {
  const world = await makeWorld(files, ['alice', 'bob', 'carol']);
  const relay = await startRelay(world.dir, 'three');
  const [alice, bob, carol] = ['alice', 'bob', 'carol'].map((name) => developer(name, world.clones[name], relay, 'three', { COOP_SHARE_CODE: 'true', ...PATIENT }));
  t.after(async () => {
    await Promise.allSettled([alice, bob, carol].map((dev) => dev.stop()));
    await relay.stop();
    world.cleanup();
  });
  for (const dev of [alice, bob, carol]) await dev.hook('SessionStart');
  const sees = (who, other, path) => waitFor(async () => (await who.who()).peers.some((p) => p.user === other.name && p.lights.some((l) => l.path === path)), { what: `${who.name} to see ${path}` });
  return { alice, bob, carol, sees };
};

test('git carries her edit to where he moved the file, and a third one who built on that changed the same line there: a stop (#297)', async (t) => {
  const { alice, bob, carol, sees } = await three(t, { 'src/Long.ts': long });
  put(bob.clone, 'src/list/Long.ts', long);
  rmSync(join(bob.clone, 'src/Long.ts'));
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(carol, bob, 'src/list/Long.ts');
  assert.equal((await carol.coop('adopt', '--all', '--from', 'bob')).code, 0);
  put(carol.clone, 'src/list/Long.ts', long.replace("'six'", "'VI'"));
  await carol.hook('PostToolUse', { tool: 'Bash' });
  for (const other of [bob, carol]) await sees(alice, other, 'src/list/Long.ts');
  const change = async (from, to) => denied(await alice.hook('PreToolUse', { tool: 'Edit', file: 'src/Long.ts', toolInput: { old_string: `'${from}'`, new_string: `'${to}'` } }));
  assert.equal(await change('two', '2'), '', 'another line');
  assert.match(await change('six', '6'), /bob \(branch feat\/bob\) deleted this file/);
});

test('git carries her edit to where he moved the file, and a third one who has it there from main changed the same line: a stop (#623)', async (t) => {
  const { alice, bob, carol, sees } = await three(t, { 'src/Long.ts': long });
  put(bob.clone, 'src/list/Long.ts', long);
  rmSync(join(bob.clone, 'src/Long.ts'));
  await git(bob.clone, 'add', '-A');
  await git(bob.clone, 'commit', '-qm', 'move');
  await bob.hook('PostToolUse', { tool: 'Bash' });
  // Squashed onto main, which only Carol has.
  await git(carol.clone, 'fetch', '-q', bob.clone, 'HEAD');
  await git(carol.clone, 'push', '-q', 'origin', `${(await git(carol.clone, 'commit-tree', 'FETCH_HEAD^{tree}', '-p', 'origin/main', '-m', 'move (squashed)')).trim()}:main`);
  await git(carol.clone, 'merge', '-q', '--ff-only', 'origin/main');
  put(carol.clone, 'src/list/Long.ts', long.replace("'six'", "'VI'"));
  await carol.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, 'src/Long.ts');
  for (const other of [bob, carol]) await sees(alice, other, 'src/list/Long.ts');
  const change = async (from, to) => denied(await alice.hook('PreToolUse', { tool: 'Edit', file: 'src/Long.ts', toolInput: { old_string: `'${from}'`, new_string: `'${to}'` } }));
  assert.equal(await change('two', '2'), '', 'another line');
  assert.match(await change('six', '6'), /bob \(branch feat\/bob\) deleted this file/);
});

test('git carries her edit to where he moved the file, and a third one has a new file of his own by that name: no stop, for only those two conflict (#623)', async (t) => {
  const { alice, bob, carol, sees } = await three(t, { 'src/Long.ts': long });
  put(carol.clone, 'src/list/Long.ts', 'export const other = 1;\n');
  await carol.hook('PostToolUse', { tool: 'Bash' });
  put(bob.clone, 'src/list/Long.ts', long);
  rmSync(join(bob.clone, 'src/Long.ts'));
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, 'src/Long.ts');
  for (const other of [bob, carol]) await sees(alice, other, 'src/list/Long.ts');
  assert.equal(denied(await alice.hook('PreToolUse', { tool: 'Edit', file: 'src/Long.ts', toolInput: { old_string: "'six'", new_string: "'6'" } })), '');
  put(alice.clone, 'src/Long.ts', long.replace("'six'", "'6'"));
  await alice.hook('PostToolUse', { tool: 'Bash' });
  const checked = async (dev) => JSON.parse((await dev.coop('merge-check', '--json')).stdout).files.map(({ path, user, whole, conflicts }) => [path, user, whole ?? conflicts.length]);
  assert.deepEqual(await checked(alice), [['src/Long.ts', 'bob', 0]]);
  assert.deepEqual(await checked(carol), [['src/list/Long.ts', 'bob', 1]]);
});

test('a third one builds on both: that does not take the hold away, and restack names the file for who ignores it', async (t) => {
  const { alice, bob, carol, sees } = await three(t, { [ROW]: row, 'src/a.ts': 'export const a = 1;\n' });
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
