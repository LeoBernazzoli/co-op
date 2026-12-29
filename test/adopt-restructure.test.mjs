// One side moves and deletes the files the other edits. The other builds on that
// restructure: `coop adopt` takes the new files and the deletions, and the merge
// after `coop restack` is clean.
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { writeBatch } from '../packages/daemon/src/file-batch.ts';
import { gateEdit, hitsOn, holdAbove, newSessionState, noteMoreFiles, noteTrial } from '../packages/daemon/src/policy.ts';
import { GONE, landedScore } from '../packages/daemon/src/stack.ts';
import { git } from './helpers.mjs';
import { deleted, helpers, put, restructured, row, setup } from './restructure.mjs';

test('the other side deleted the file: the stop and the note offer its restructure, adopt takes it, restack merges', async (t) => {
  const { alice, bob, sees, heard, adopt, states, land } = await setup(t);
  // alice adds a helper where her task says, before bob has touched anything.
  const mine = helpers + "export const rename = (title: string) => title.trim();\n";
  put(alice.clone, 'src/lib/documents.ts', mine);
  await alice.hook('PostToolUse', { tool: 'Edit', file: 'src/lib/documents.ts' });

  for (const [path, text] of Object.entries(restructured)) put(bob.clone, path, text);
  for (const path of deleted) rmSync(join(bob.clone, path));
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, [...Object.keys(restructured), ...deleted]);

  // The note about the file she changed and he deleted names the way to build on his work.
  const note = await heard(alice, /bob deleted src\/lib\/documents\.ts/);
  assert.match(note, /coop adopt --all --from bob/);
  assert.match(note, /their deletions/);

  // An edit to a file he moved is stopped, with the new place and the same way out.
  const edit = { old_string: '<button>Delete</button>', new_string: '<button>Rename</button><button>Delete</button>' };
  const stop = (await alice.hook('PreToolUse', { tool: 'Edit', file: 'src/components/Row.tsx', toolInput: edit })).json?.hookSpecificOutput;
  assert.equal(stop?.permissionDecision, 'deny');
  assert.match(stop.permissionDecisionReason, /bob \(branch feat\/bob\) deleted this file/);
  assert.match(stop.permissionDecisionReason, /in their unmerged work; their branch has a file of the same name, src\/components\/list\/Row\.tsx: look whether it is the same code\. /);
  assert.match(stop.permissionDecisionReason, /coop adopt --all --from bob/);
  assert.doesNotMatch(stop.permissionDecisionReason, /coop adopt src\/components\/Row\.tsx/, 'not the file that is gone');

  const taken = await adopt(alice, '--all', '--from', 'bob');
  assert.equal(taken.code, 0, JSON.stringify(taken));
  assert.deepEqual(states(taken), {
    'src/Page.tsx': 'taken',
    'src/components/List.tsx': 'deleted',
    'src/components/Row.tsx': 'deleted',
    'src/components/list/Actions.tsx': 'taken',
    'src/components/list/List.tsx': 'taken',
    'src/components/list/Row.tsx': 'taken',
    'src/lib/documents.ts': 'orphan',
    'src/lib/reducer.ts': 'taken',
  });
  assert.ok(!existsSync(join(alice.clone, 'src/components/Row.tsx')), 'a file he deleted and she did not change is gone');
  assert.ok(!existsSync(join(alice.clone, 'src/components/List.tsx')));
  assert.equal(readFileSync(join(alice.clone, 'src/lib/documents.ts'), 'utf8'), mine, 'the one she changed stays as she has it');
  assert.equal(readFileSync(join(alice.clone, 'src/components/list/Row.tsx'), 'utf8'), restructured['src/components/list/Row.tsx']);
  // A file an agent reads as instructions is never removed on a teammate's word.
  assert.equal(readFileSync(join(alice.clone, 'AGENTS.md'), 'utf8'), 'Be kind.\n');
  assert.ok(taken.skipped.some((item) => item.path === 'AGENTS.md'));
  assert.deepEqual((await git(alice.clone, 'diff', '--cached', '--name-only')), '', 'nothing is staged');
  const text = (await alice.coop('adopt', '--all', '--from', 'bob')).stdout;
  assert.match(text, /src\/lib\/documents\.ts: deleted on their side, changed on yours, so still here/);

  // Her change to it is still to be moved: what she took is no news that it merges (#297). At the end of a turn it is tried for certain (#327).
  await alice.hook('Stop');
  for (const wait of [1500, 0]) {
    assert.doesNotMatch((await alice.hook('PostToolUse', { tool: 'Bash' })).stdout, /merges? cleanly/);
    await new Promise((done) => setTimeout(done, wait));
  }

  // Her change, in the new place: the button in his Actions, the helper alone at the path her task names.
  const actions = { old_string: '<button>Delete</button>', new_string: '<><button>Rename</button><button>Delete</button></>' };
  const go = (await alice.hook('PreToolUse', { tool: 'Edit', file: 'src/components/list/Actions.tsx', toolInput: actions })).json?.hookSpecificOutput;
  assert.notEqual(go?.permissionDecision, 'deny', 'an edit inside what was taken is hers to make');
  put(alice.clone, 'src/components/list/Actions.tsx', restructured['src/components/list/Actions.tsx'].replace(actions.old_string, actions.new_string));
  const own = "export const rename = (title: string) => title.trim();\n";
  const keep = (await alice.hook('PreToolUse', { tool: 'Write', file: 'src/lib/documents.ts', toolInput: { content: own } })).json?.hookSpecificOutput;
  assert.notEqual(keep?.permissionDecision, 'deny', 'the file he deleted is hers alone now');
  put(alice.clone, 'src/lib/documents.ts', own);
  const written = (await alice.hook('PostToolUse', { tool: 'Write', file: 'src/lib/documents.ts' })).stdout;
  if (!written.includes('now merges cleanly')) await heard(alice, /src\/lib\/documents\.ts now merges cleanly/);
  const check = JSON.parse((await alice.coop('merge-check', '--json')).stdout);
  assert.deepEqual((check.files ?? []).filter((file) => file.conflicts?.length || file.whole), [], 'nothing of hers conflicts with his version');

  // bob finishes after she took his work: one more line in a file she changed, away from her line.
  put(bob.clone, 'src/components/list/Actions.tsx', restructured['src/components/list/Actions.tsx'] + 'export const count = 1;\n');
  const files = await land();
  assert.deepEqual(files, ['README.md', 'src/Page.tsx', 'src/components/list/Actions.tsx', 'src/components/list/List.tsx', 'src/components/list/Row.tsx', 'src/lib/documents.ts', 'src/lib/reducer.ts']);
  assert.equal(readFileSync(join(alice.clone, 'src/lib/documents.ts'), 'utf8'), own);
  assert.equal(
    readFileSync(join(alice.clone, 'src/components/list/Actions.tsx'), 'utf8'),
    "export const Actions = () => (\n  <><button>Rename</button><button>Delete</button></>\n);\n\nexport const label = 'Actions';\nexport const count = 1;\n",
  );
});

test('a file kept beside a deletion that was taken is all hers, however much of it is as on main, and also when a look at the checkout takes long (#283)', { skip: process.platform === 'win32' && 'the stand-in for git is a shell script' }, async (t) => {
  // While `held` is there, git does not say what changed: a file is then tried before the scan that sees the change.
  const bin = mkdtempSync(join(tmpdir(), 'coop-git-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const held = join(bin, 'held');
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" status "*) while [ -e '${held}' ]; do sleep 0.05; done;; esac\nPATH="\${PATH#*:}" exec git "$@"\n`, { mode: 0o755 });
  const { alice, bob, sees, heard, adopt, states, land } = await setup(t, {}, { PATH: `${bin}:${process.env.PATH}` });
  const rename = 'export const rename = (title: string) => title.trim();\n';
  put(alice.clone, 'src/lib/documents.ts', helpers + rename);
  await alice.hook('PostToolUse', { tool: 'Edit', file: 'src/lib/documents.ts' });
  for (const [path, text] of Object.entries(restructured)) put(bob.clone, path, text);
  for (const path of deleted) rmSync(join(bob.clone, path));
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, [...Object.keys(restructured), ...deleted]);
  await heard(alice, /bob deleted src\/lib\/documents\.ts/);
  assert.equal(states(await adopt(alice, '--all', '--from', 'bob'))['src/lib/documents.ts'], 'orphan');
  // It was never away, so nothing brought it back.
  const own = async () => (await alice.coop('diff')).stdout.split('\n').filter((line) => /^[+-](?![+-])/.test(line));
  assert.deepEqual(await own(), (helpers + rename).trimEnd().split('\n').map((line) => `+${line}`));
  const check = JSON.parse((await alice.coop('merge-check', '--json')).stdout);
  assert.deepEqual((check.files ?? []).filter((file) => file.conflicts?.length || file.whole), []);

  writeFileSync(held, '');
  put(alice.clone, 'src/lib/documents.ts', rename);
  const written = (await alice.hook('PostToolUse', { tool: 'Write', file: 'src/lib/documents.ts' })).stdout;
  rmSync(held);
  if (!written.includes('now merges cleanly')) await heard(alice, /src\/lib\/documents\.ts now merges cleanly/);
  assert.ok((await land()).includes('src/lib/documents.ts'));
});

test('taken in the middle of a restructure: a file deleted afterwards is taken as a deletion too', async (t) => {
  const { alice, bob, sees, heard, adopt, states, land, said } = await setup(t);
  // bob has written the new files and still has the old ones, one of them changed.
  for (const [path, text] of Object.entries(restructured)) put(bob.clone, path, text);
  put(bob.clone, 'src/components/Row.tsx', '// moving to list/\n' + row);
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, [...Object.keys(restructured), 'src/components/Row.tsx']);
  const first = await adopt(alice, '--all', '--from', 'bob');
  assert.equal(first.code, 0, JSON.stringify(first));
  assert.equal(states(first)['src/components/Row.tsx'], 'taken');

  for (const path of deleted) rmSync(join(bob.clone, path));
  await bob.hook('PostToolUse', { tool: 'Bash' });
  const note = await heard(alice, /bob deleted src\/components\/Row\.tsx, which your branch is built on/);
  assert.match(note, / \(their branch has a file of the same name, src\/components\/list\/Row\.tsx: look whether it is the same code\)\. /);
  assert.match(note, /coop adopt src\/components\/Row\.tsx --from bob/);
  await sees(alice, bob, deleted);
  const second = await adopt(alice, '--all', '--from', 'bob');
  assert.equal(second.code, 0, JSON.stringify(second));
  assert.equal(states(second)['src/components/Row.tsx'], 'deleted');
  assert.equal(states(second)['src/lib/documents.ts'], 'deleted');

  assert.ok(!existsSync(join(alice.clone, 'src/components/Row.tsx')));

  // Her task wants a helper at the path he deleted: written again, on top of the deletion.
  const own = "export const rename = (title: string) => title.trim();\n";
  put(alice.clone, 'src/lib/documents.ts', own);
  await alice.hook('PostToolUse', { tool: 'Write', file: 'src/lib/documents.ts' });
  const files = await land();
  assert.ok(files.includes('src/lib/documents.ts') && !files.includes('src/components/Row.tsx') && !files.includes('src/components/List.tsx'));
  assert.equal(readFileSync(join(alice.clone, 'src/lib/documents.ts'), 'utf8'), own);
  assert.doesNotMatch(said.restack, /carried over/, 'a file he deleted himself is not a change of his to carry');
});

test('what is said about a deleted file, with and without a way to build on it', () => {
  const report = { path: 'src/Row.tsx', user: 'bob', conflicts: [], whole: 'deleted-there' };
  assert.match(noteTrial(report, undefined), /bob deleted src\/Row\.tsx, which you are changing: that is a conflict at merge time\. Tell your user/);
  const first = noteTrial(report, undefined, { movedTo: 'src/list/Row.tsx', adopt: 'first' });
  assert.match(first, / \(their branch has a file of the same name, src\/list\/Row\.tsx: look whether it is the same code\): that is a conflict/);
  assert.match(first, /coop adopt --all --from bob takes the files they added or changed, but for those it names as not taken/);
  assert.equal(noteTrial(report, undefined, { adopt: 'again' }), 'coop: bob deleted src/Row.tsx, which you are changing: that is a conflict at merge time. Same way out: coop adopt --all --from bob.');

  const peer = { clientId: 'b', user: 'bob', branch: 'feat/bob', what: '', online: true, code: true, lights: [{ nodeId: 'src/Row.tsx', path: 'src/Row.tsx', kind: 'edit', areas: [], touchedAt: 1000 }], updatedAt: 1000 };
  // A file deleted here, or on top of their branch one that does not merge, is this agent's to settle (#75, #171).
  const mine = noteTrial({ ...report, whole: 'deleted-here' }, undefined, { adopt: 'first' });
  assert.match(mine, /To keep both, run `coop adopt --all --from bob`.*coop show src\/Row\.tsx --from bob --diff/);
  assert.doesNotMatch(mine, /Tell your user/);
  const below = noteTrial({ ...report, whole: 'deleted-here' }, undefined, { after: true });
  assert.match(below, /built on yours, so yours is merged first.*coop msg send bob/);
  assert.doesNotMatch(below, /conflict|coop adopt/);
  const clash = holdAbove(newSessionState(), [], [{ peer, path: 'src/Page.tsx', count: 2 }, { peer, path: 'src/Old.tsx', count: 1, whole: 'deleted-there' }]);
  assert.match(clash, /bob deleted or moved src\/Old\.tsx, which you changed\. your src\/Page\.tsx does not merge with bob's unmerged version \(2 conflicts\)\..*only you can still fix this.*coop merge-check <file>/);
  assert.doesNotMatch(clash, /you deleted|will not build/);
  const hits = hitsOn('src/Row.tsx', [peer], 2000);
  const forecasts = new Map([['b', { before: 0, after: 1, theirs: [], gone: true, movedTo: null }]]);
  const alone = gateEdit(newSessionState(), 'src/Row.tsx', hits, 2000, null, { forecasts, editKey: 'k' });
  assert.match(alone.deny, /deleted this file in their unmerged work\./);
  assert.match(alone.deny, /Ask them where that code lives now/);
  assert.doesNotMatch(alone.deny, /coop adopt/, 'not offered where it cannot be done');
  const session = newSessionState();
  assert.match(gateEdit(session, 'src/Row.tsx', hits, 2000, null, { forecasts, editKey: 'k', adoptable: new Set(['b']) }).deny, /coop adopt --all --from bob/);
  assert.equal(gateEdit(session, 'src/Row.tsx', hits, 2000, null, { forecasts, editKey: 'k', adoptable: new Set(['b']) }).deny, undefined, 'the same edit again goes through');

  // What git makes of the move did not come in time: no conflict is claimed, nor a work to build on (#353).
  const [bob, carol] = ['bob', 'carol'].map((user) => ({ ...peer, clientId: user[0], user }));
  const unsure = { before: 0, after: 1, theirs: [], gone: true, unsure: true, movedTo: 'src/list/Row.tsx' };
  const stop = (forecasts) => gateEdit(newSessionState(), 'src/Row.tsx', hitsOn('src/Row.tsx', [bob, carol], 2000), 2000, null, { forecasts: new Map(forecasts), editKey: 'k', adoptable: new Set(['b', 'c']) }).deny;
  assert.doesNotMatch(stop([['b', unsure], ['c', unsure]]), /conflicts at|does not merge|coop adopt/);
  assert.match(stop([['b', { ...unsure, unsure: false }], ['c', unsure]]), /This edit conflicts at merge time\.\n.*\nAlso changing this file: carol .* They deleted this file too, and it is not known yet/s);
  assert.match(noteMoreFiles('bob', { conflicts: ['a.ts', 'b.ts'], unsure: 1, merged: 0, untried: 0, taken: 0 }), /, 1 of them unless git carries the change over/);
  const changed = gateEdit(newSessionState(), 'src/Row.tsx', hitsOn('src/Row.tsx', [bob], 2000), 2000, null, { forecasts: new Map([['b', { ...unsure, before: 1 }]]), editKey: 'k' });
  assert.match(changed.note, /^coop: about src\/Row\.tsx: bob/);
  assert.match(changed.note, /They deleted or moved this file: coop merge-check src\/Row\.tsx tells/);
  assert.doesNotMatch(changed.note, /trial merge|coop show/);
  const unfit = ['a.ts', 'b.ts'].map((path, i) => ({ peer: bob, path, count: 1, ...(i ? {} : { whole: 'deleted-there', unsure: true }) }));
  assert.match(holdAbove(newSessionState(), [], unfit), /when your branch is merged, 1 of them unless git carries/);
});

test('a deletion counts as landed only when the file is gone from main', () => {
  assert.equal(landedScore('old\n', GONE, null), 1);
  assert.equal(landedScore('old\n', GONE, 'old\n'), 0);
  assert.equal(landedScore('old\n', GONE, 'new\n'), 0);
});

test('a batch that removes a file puts it back when a later write fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coop-batch-'));
  try {
    writeFileSync(join(dir, 'gone.ts'), 'old\n');
    mkdirSync(join(dir, 'blocked'));
    assert.throws(() => writeBatch(dir, [{ file: join(dir, 'gone.ts'), text: null }, { file: join(dir, 'blocked'), text: 'x' }], () => {}), /could not write blocked/);
    assert.equal(readFileSync(join(dir, 'gone.ts'), 'utf8'), 'old\n');
    writeBatch(dir, [{ file: join(dir, 'gone.ts'), text: null }, { file: join(dir, 'never-there.ts'), text: null }, { file: join(dir, 'new.ts'), text: 'new\n' }], () => {});
    assert.ok(!existsSync(join(dir, 'gone.ts')));
    assert.equal(readFileSync(join(dir, 'new.ts'), 'utf8'), 'new\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a batch is written, and taken back, on a disk without hard links', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coop-batch-'));
  const { linkSync } = fs;
  fs.linkSync = () => {
    throw Object.assign(new Error('no links'), { code: 'ENOTSUP' });
  };
  syncBuiltinESMExports();
  try {
    const [old, fresh] = [join(dir, 'old.ts'), join(dir, 'new.ts')];
    writeFileSync(old, 'old\n');
    mkdirSync(join(dir, 'blocked'));
    const both = [{ file: old, text: 'changed\n' }, { file: fresh, text: 'new\n' }];
    assert.throws(() => writeBatch(dir, [...both, { file: join(dir, 'blocked'), text: 'x' }], () => {}), /could not write blocked/);
    assert.equal(readFileSync(old, 'utf8'), 'old\n');
    assert.deepEqual(readdirSync(dir).sort(), ['blocked', 'old.ts']);
    writeBatch(dir, both, () => {});
    assert.deepEqual([old, fresh].map((file) => readFileSync(file, 'utf8')), ['changed\n', 'new\n']);
  } finally {
    fs.linkSync = linkSync;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});
