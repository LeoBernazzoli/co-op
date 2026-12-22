// One side moves and deletes the files the other edits. The other builds on that
// restructure: `coop adopt` takes the new files and the deletions, and the merge
// after `coop restack` is clean.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { writeBatch } from '../packages/daemon/src/file-batch.ts';
import { gateEdit, hitsOn, holdAbove, newSessionState, noteTrial } from '../packages/daemon/src/policy.ts';
import { GONE, landedScore } from '../packages/daemon/src/stack.ts';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';

const helpers = "export const create = (title: string) => ({ title });\nexport const remove = (id: string) => id;\n";
const row = "export const Row = ({ title }: { title: string }) => <tr>\n  <td>{title}</td>\n  <td><button>Delete</button></td>\n</tr>;\n";
const list = "import { Row } from './Row';\nexport const List = ({ titles }: { titles: string[] }) => <table>\n  {titles.map((title) => <Row title={title} />)}\n</table>;\n";
const page = "import { List } from './components/List';\nimport { create } from './lib/documents';\nexport const Page = () => <List titles={[create('a').title]} />;\n";
const world0 = { 'src/lib/documents.ts': helpers, 'src/components/Row.tsx': row, 'src/components/List.tsx': list, 'src/Page.tsx': page, 'AGENTS.md': 'Be kind.\n', 'README.md': 'app\n' };

// bob's restructure: the helpers go to a reducer, the list to a folder of its own.
const restructured = {
  'src/lib/reducer.ts': helpers.replace('create', 'createDocument'),
  'src/components/list/Row.tsx': row.replace('<button>Delete</button>', '<Actions />').replace('export', "import { Actions } from './Actions';\nexport"),
  'src/components/list/Actions.tsx': "export const Actions = () => (\n  <button>Delete</button>\n);\n\nexport const label = 'Actions';\n",
  'src/components/list/List.tsx': list,
  'src/Page.tsx': page.replace('./components/List', './components/list/List').replace("{ create } from './lib/documents'", "{ createDocument as create } from './lib/reducer'"),
};
const deleted = ['src/lib/documents.ts', 'src/components/Row.tsx', 'src/components/List.tsx', 'AGENTS.md'];

const put = (clone, path, text) => {
  mkdirSync(dirname(join(clone, path)), { recursive: true });
  writeFileSync(join(clone, path), text);
};

async function setup(t, more = {}) {
  const world = await makeWorld({ ...world0, ...more }, ['alice', 'bob']);
  const token = 'restructure';
  const relay = await startRelay(world.dir, token);
  const alice = developer('alice', world.clones.alice, relay, token, { COOP_SHARE_CODE: 'true' });
  const bob = developer('bob', world.clones.bob, relay, token, { COOP_SHARE_CODE: 'true' });
  t.after(async () => {
    await Promise.allSettled([alice.stop(), bob.stop()]);
    await relay.stop();
    world.cleanup();
  });
  await Promise.all([alice.hook('SessionStart'), bob.hook('SessionStart')]);
  const sees = (who, other, paths) =>
    waitFor(async () => (await who.who()).peers.some((p) => p.user === other.name && paths.every((path) => p.lights.some((l) => l.kind === 'edit' && l.path === path))), { what: `${other.name}'s changes on the board` });
  /** Everything said to an agent at its next tool calls, until `pattern` shows up. */
  const heard = async (dev, pattern) => {
    let said = '';
    await waitFor(
      async () => {
        said += (await dev.hook('PostToolUse', { tool: 'Bash' })).json?.hookSpecificOutput?.additionalContext ?? '';
        return pattern.test(said);
      },
      { what: `${dev.name} to hear ${pattern}` },
    );
    return said;
  };
  const adopt = async (dev, ...args) => {
    const result = await dev.coop('adopt', ...args, '--json');
    return { code: result.code, ...JSON.parse(result.stdout) };
  };
  const states = (result) => Object.fromEntries(result.files.map((file) => [file.path, file.state]));
  /** What the last restack printed. */
  const said = { restack: '' };
  /** bob's branch lands on main; alice restacks; her branch then merges into main the plain way. */
  const land = async () => {
    await git(bob.clone, 'add', '-A');
    await git(bob.clone, 'commit', '-qm', 'restructure');
    await git(bob.clone, 'push', '-q', 'origin', 'HEAD:main');
    await git(alice.clone, 'add', '-A');
    await git(alice.clone, 'commit', '-qm', 'feature on top of the restructure');
    await git(alice.clone, 'fetch', '-q', 'origin');
    const restack = await alice.coop('restack');
    assert.match(restack.stdout, /^coop: merged origin\/main into your branch/, restack.stdout + restack.stderr);
    said.restack = restack.stdout;
    assert.equal(await git(alice.clone, 'status', '--porcelain'), '');
    // What a pull request of her branch would do: a plain merge into main, without a conflict.
    await git(alice.clone, 'checkout', '-q', '--detach', 'origin/main');
    await git(alice.clone, 'merge', '-q', '--no-ff', '-m', 'merge alice', 'feat/alice');
    return (await git(alice.clone, 'ls-files')).split('\n').filter(Boolean).sort();
  };
  return { alice, bob, sees, heard, adopt, states, land, said };
}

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
  assert.match(stop.permissionDecisionReason, /their branch has src\/components\/list\/Row\.tsx/);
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

  // Her change, in the new place: the button in his Actions, the helper alone at the path her task names.
  const actions = { old_string: '<button>Delete</button>', new_string: '<><button>Rename</button><button>Delete</button></>' };
  const go = (await alice.hook('PreToolUse', { tool: 'Edit', file: 'src/components/list/Actions.tsx', toolInput: actions })).json?.hookSpecificOutput;
  assert.notEqual(go?.permissionDecision, 'deny', 'an edit inside what was taken is hers to make');
  put(alice.clone, 'src/components/list/Actions.tsx', restructured['src/components/list/Actions.tsx'].replace(actions.old_string, actions.new_string));
  const own = "export const rename = (title: string) => title.trim();\n";
  const keep = (await alice.hook('PreToolUse', { tool: 'Write', file: 'src/lib/documents.ts', toolInput: { content: own } })).json?.hookSpecificOutput;
  assert.notEqual(keep?.permissionDecision, 'deny', 'the file he deleted is hers alone now');
  put(alice.clone, 'src/lib/documents.ts', own);
  await alice.hook('PostToolUse', { tool: 'Write', file: 'src/lib/documents.ts' });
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
  assert.match(note, /Their branch has src\/components\/list\/Row\.tsx/);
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

test('built on part of a teammate\'s branch, she deleted files he changed: held until it fits, and following the text restacks cleanly (#75)', async (t) => {
  const { alice, bob, sees, adopt, states, land, said } = await setup(t);
  // bob adds a helper; alice, who is moving that code, builds on his version of the file.
  const his = helpers + 'export const rename = (title: string) => title.trim();\n';
  put(bob.clone, 'src/lib/documents.ts', his);
  await bob.hook('PostToolUse', { tool: 'Edit', file: 'src/lib/documents.ts' });
  await sees(alice, bob, ['src/lib/documents.ts']);
  assert.equal((await adopt(alice, 'src/lib/documents.ts', '--from', 'bob')).code, 0);
  // Her restructure: his helpers move with the rest, and the old files go.
  for (const [path, text] of Object.entries(restructured)) put(alice.clone, path, text);
  put(alice.clone, 'src/lib/reducer.ts', his.replace('create', 'createDocument'));
  for (const path of deleted.filter((path) => path !== 'AGENTS.md')) rmSync(join(alice.clone, path));
  await alice.hook('PostToolUse', { tool: 'Bash' });
  assert.equal((await alice.hook('Stop')).json, null, 'what she took is all he changed, and she moved it: everything fits');

  // He goes on in the files she deleted: one she had taken, one she had not.
  const button = (text) => text.replace('<button>Delete</button>', '<button>Rename</button><button>Delete</button>');
  const before = (await alice.who()).peers.find((p) => p.user === 'bob').lights.find((l) => l.path === 'src/lib/documents.ts').touchedAt;
  put(bob.clone, 'src/components/Row.tsx', button(row));
  put(bob.clone, 'src/lib/documents.ts', his + 'export const copy = (title: string) => title + " (copy)";\n');
  await bob.hook('PostToolUse', { tool: 'Bash' });
  // Stop reads his versions again only when his lights have moved.
  await waitFor(async () => {
    const lights = (await alice.who()).peers.find((p) => p.user === 'bob').lights;
    return lights.some((l) => l.path === 'src/components/Row.tsx') && lights.find((l) => l.path === 'src/lib/documents.ts').touchedAt !== before;
  });
  const held = (await alice.hook('Stop')).json;
  assert.equal(held?.decision, 'block');
  assert.match(held.reason, /you deleted or moved src\/components\/Row\.tsx, src\/lib\/documents\.ts, which bob changed\./);
  assert.match(held.reason, /only you can still fix this.*do not leave it for after their merge.*belong in your version too, also where they change what users see.*`coop adopt --all --from bob`.*coop show <file> --from bob --diff/s);
  assert.doesNotMatch(held.reason, /Tell your user|arrived since/);
  assert.equal((await alice.hook('Stop')).json, null, 'held once');

  // She follows the text: the command, then his changes where that code lives now.
  const taken = await adopt(alice, '--all', '--from', 'bob');
  assert.equal(taken.code, 0, JSON.stringify(taken));
  assert.deepEqual(states(taken), { 'src/components/Row.tsx': 'gone', 'src/lib/documents.ts': 'gone' });
  assert.ok(!existsSync(join(alice.clone, 'src/components/Row.tsx')) && !existsSync(join(alice.clone, 'src/lib/documents.ts')), 'what she deleted stays deleted');
  assert.equal(readFileSync(join(alice.clone, 'src/components/list/Row.tsx'), 'utf8'), restructured['src/components/list/Row.tsx'], 'her own files are untouched');
  assert.match((await alice.coop('adopt', '--all', '--from', 'bob')).stdout, /changed on their side, deleted or moved on yours.*coop show src\/components\/Row\.tsx --from bob --diff.*Say in your final answer which files these are and where you put their changes/s);
  put(alice.clone, 'src/components/list/Actions.tsx', button(restructured['src/components/list/Actions.tsx']));
  put(alice.clone, 'src/lib/reducer.ts', readFileSync(join(alice.clone, 'src/lib/reducer.ts'), 'utf8') + 'export const copy = (title: string) => title + " (copy)";\n');
  await alice.hook('PostToolUse', { tool: 'Bash' });
  assert.equal((await alice.hook('Stop', { session: 'alice-later' })).json, null, 'it fits now');

  const files = await land();
  assert.deepEqual(files, ['AGENTS.md', 'README.md', 'src/Page.tsx', 'src/components/list/Actions.tsx', 'src/components/list/List.tsx', 'src/components/list/Row.tsx', 'src/lib/reducer.ts']);
  assert.match(readFileSync(join(alice.clone, 'src/components/list/Actions.tsx'), 'utf8'), /Rename/);
  assert.match(readFileSync(join(alice.clone, 'src/lib/reducer.ts'), 'utf8'), /rename.*copy/s);
  // A clean merge of a deletion says nothing about his changes: restack names the files, and how to see what he changed.
  const shown = /src\/components\/Row\.tsx, src\/lib\/documents\.ts: changed by bob, deleted or moved on your branch\..*only if they were carried over by hand.*What they changed: (git diff \w+ origin\/main -- src\/components\/Row\.tsx src\/lib\/documents\.ts)\..*tell your user/s.exec(said.restack);
  assert.ok(shown, said.restack);
  const theirs = await git(alice.clone, ...shown[1].split(' ').slice(1));
  assert.match(theirs, /\+.*<button>Rename<\/button>/);
  assert.match(theirs, /\+export const copy/);
});

test('built on a teammate\'s branch, she makes a prop required that his new file does not give: held, and following the text restacks cleanly (#85)', async (t) => {
  const { alice, bob, sees, adopt, land, said } = await setup(t);
  const his = row.replace('<td>{title}</td>', '<td className="title">{title}</td>');
  put(bob.clone, 'src/components/Row.tsx', his);
  await bob.hook('PostToolUse', { tool: 'Edit', file: 'src/components/Row.tsx' });
  // A file he created, which she takes too: what she changes in it is measured from his version.
  const card = "export const Card = ({ title }: { title: string }) => <b>{title}</b>;\n";
  put(bob.clone, 'src/components/Card.tsx', card);
  await bob.hook('PostToolUse', { tool: 'Write', file: 'src/components/Card.tsx' });
  await sees(alice, bob, ['src/components/Row.tsx', 'src/components/Card.tsx']);
  assert.equal((await adopt(alice, '--all', '--from', 'bob')).code, 0);
  // On his version, a prop that is optional: his new file, written for his Row, still builds.
  const optional = his.replace('{ title }: { title: string }', '{ title, onDelete }: { title: string; onDelete?: () => void }').replace('<button>', '<button onClick={onDelete}>');
  put(alice.clone, 'src/components/Row.tsx', optional);
  await alice.hook('PostToolUse', { tool: 'Edit', file: 'src/components/Row.tsx' });
  const use = "import { Card } from './Card';\nimport { Row } from './Row';\nexport const sample = <Row title=\"a\" />;\nexport const card = <Card title=\"a\">text</Card>;\n";
  put(bob.clone, 'src/components/Row.sample.tsx', use);
  put(bob.clone, 'src/lib/more.ts', "import { create } from './documents';\nexport const more = create('b');\n");
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, ['src/components/Row.sample.tsx', 'src/lib/more.ts']);
  assert.equal((await alice.hook('Stop')).json, null, 'an optional prop, and a file of his that uses nothing she changed: no hold');

  // Required: git merges his new file as it is, and the merge does not build.
  put(alice.clone, 'src/components/Row.tsx', optional.replace('onDelete?:', 'onDelete:'));
  put(alice.clone, 'src/components/List.tsx', list.replace('<Row title={title} />', '<Row title={title} onDelete={() => {}} />'));
  put(alice.clone, 'src/components/Card.tsx', card.replace('{ title }: { title: string }', '{ title, tone, children }: { title: string; tone: string; children: string }'));
  // The same for a parameter of a function his other new file calls.
  put(alice.clone, 'src/lib/documents.ts', helpers.replace('(title: string) => ({ title })', '(title: string, owner: string) => ({ title, owner })'));
  put(alice.clone, 'src/Page.tsx', page.replace("create('a')", "create('a', 'me')"));
  await alice.hook('PostToolUse', { tool: 'Bash' });
  const held = (await alice.hook('Stop')).json;
  assert.equal(held?.decision, 'block');
  assert.match(held.reason, /bob's unmerged src\/components\/Row\.sample\.tsx uses `Row` without `onDelete`, which your src\/components\/Row\.tsx now requires\./);
  assert.match(held.reason, /Row\.sample\.tsx uses `Card` without `tone`, which your src\/components\/Card\.tsx now requires\./, 'not `children`, which stands between the tags');
  assert.match(held.reason, /bob's unmerged src\/lib\/more\.ts uses `create` without `owner`, which your src\/lib\/documents\.ts now requires\./);
  assert.match(held.reason, /the result will not build.*only you can still fix this.*`coop adopt --all --from bob`.*change their files to fit yours, build and test/s);
  assert.doesNotMatch(held.reason, /no longer has|That is a conflict/);
  assert.equal((await alice.hook('Stop')).json, null, 'held once');

  // She follows the text: his files in her tree, his use given what her Row requires.
  assert.equal((await adopt(alice, '--all', '--from', 'bob')).code, 0);
  assert.equal(readFileSync(join(alice.clone, 'src/components/Row.sample.tsx'), 'utf8'), use);
  put(alice.clone, 'src/components/Row.sample.tsx', use.replace('/>', 'onDelete={() => {}} />').replace('<Card', '<Card tone="calm"'));
  put(alice.clone, 'src/lib/more.ts', readFileSync(join(alice.clone, 'src/lib/more.ts'), 'utf8').replace("create('b')", "create('b', 'me')"));
  await alice.hook('PostToolUse', { tool: 'Bash' });
  assert.equal((await alice.hook('Stop', { session: 'alice-later' })).json, null, 'it fits now');
  await land();
  assert.doesNotMatch(said.restack, /do not fit/, 'nothing to say about a merge that fits');
  assert.match(readFileSync(join(alice.clone, 'src/components/Row.sample.tsx'), 'utf8'), /onDelete/);
  assert.match(readFileSync(join(alice.clone, 'src/components/Row.tsx'), 'utf8'), /onDelete: \(\) => void.*className="title"/s);
});

test('after her last turn he uses her function and component the old way: restack merges and names what does not fit (#87)', async (t) => {
  const { alice, bob, sees, adopt, land, said } = await setup(t, { 'src/lib/text.ts': 'export const clean = (text: string) => text.trim();\n' });
  const his = row.replace('<td>{title}</td>', '<td className="title">{title}</td>');
  put(bob.clone, 'src/components/Row.tsx', his);
  await bob.hook('PostToolUse', { tool: 'Edit', file: 'src/components/Row.tsx' });
  await sees(alice, bob, ['src/components/Row.tsx']);
  assert.equal((await adopt(alice, '--all', '--from', 'bob')).code, 0);
  put(alice.clone, 'src/components/Row.tsx', his.replace('{ title }: { title: string }', '{ title, onDelete }: { title: string; onDelete: () => void }'));
  put(alice.clone, 'src/components/List.tsx', list.replace('<Row title={title} />', '<Row title={title} onDelete={() => {}} />'));
  put(alice.clone, 'src/lib/documents.ts', helpers.replace('create', 'createDocument'));
  put(alice.clone, 'src/Page.tsx', page.replace('{ create }', '{ createDocument as create }'));
  // Her new file uses a helper that he removes from a file she did not change.
  put(alice.clone, 'src/lib/shout.ts', "import { clean } from './text';\nexport const shout = (text: string) => clean(text) + '!';\n");
  await alice.hook('PostToolUse', { tool: 'Bash' });
  assert.equal((await alice.hook('Stop')).json, null, 'everything he has fits');
  // Restack is often run later, by a daemon it has to start.
  await alice.stop();

  put(bob.clone, 'src/components/Row.sample.tsx', "import { Row } from './Row';\nexport const sample = <Row title=\"a\" />;\n");
  put(bob.clone, 'src/lib/more.ts', "import { create } from './documents';\nexport const more = create('b');\n");
  // This one fits: a name she kept.
  put(bob.clone, 'src/lib/fits.ts', "import { remove } from './documents';\nexport const gone = remove('b');\n");
  put(bob.clone, 'src/lib/text.ts', 'export const tidy = (text: string) => text.trim();\n');
  await land();
  assert.match(said.restack, /The merge is made, but these do not fit together/);
  assert.match(said.restack, /  src\/components\/Row\.sample\.tsx from origin\/main uses `Row` without `onDelete`, which your src\/components\/Row\.tsx now requires\n/);
  assert.match(said.restack, /  src\/lib\/more\.ts from origin\/main uses `create`, which your src\/lib\/documents\.ts no longer has\n/);
  assert.match(said.restack, /  your src\/lib\/shout\.ts uses `clean`, which src\/lib\/text\.ts on origin\/main no longer has\n/);
  assert.doesNotMatch(said.restack, /fits\.ts|List\.tsx|Page\.tsx/);
});

test('after her last turn he imports files she moved, and she one he deleted: restack names each import that leads nowhere (#93)', async (t) => {
  const { alice, bob, sees, adopt, land, said } = await setup(t, {
    'tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }\n',
    ...Object.fromEntries(['old', 'folder', 'jsx', 'his', 'kept'].map((name) => [`src/lib/${name}.ts`, `export const ${name} = 1;\nexport default ${name};\n`])),
    'app/__init__.py': 'SIZE = 1\n',
    ...Object.fromEntries(['old', 'pack', 'inlined', 'redis', 'his'].map((name) => [`app/${name}.py`, `def ${name}():\n    return 1\n`])),
  });
  const his = row.replace('<td>{title}</td>', '<td className="title">{title}</td>');
  put(bob.clone, 'src/components/Row.tsx', his);
  await bob.hook('PostToolUse', { tool: 'Edit', file: 'src/components/Row.tsx' });
  await sees(alice, bob, ['src/components/Row.tsx']);
  assert.equal((await adopt(alice, '--all', '--from', 'bob')).code, 0);
  const move = (from, to) => {
    put(alice.clone, to, readFileSync(join(alice.clone, from), 'utf8'));
    rmSync(join(alice.clone, from));
  };
  move('src/lib/old.ts', 'src/moved/old.ts');
  move('app/old.py', 'app/core/old.py');
  // Another file answers the same import.
  move('src/lib/folder.ts', 'src/lib/folder/index.ts');
  move('src/lib/jsx.ts', 'src/lib/jsx.tsx');
  move('app/pack.py', 'app/pack/__init__.py');
  move('app/redis.py', 'app/cache.py');
  rmSync(join(alice.clone, 'app/inlined.py'));
  put(alice.clone, 'app/__init__.py', 'SIZE = 1\n\n\ndef inlined():\n    return 1\n');
  put(alice.clone, 'src/lib/hers.ts', "import { his } from './his';\nimport { kept } from './kept';\nexport const hers = his + kept;\n");
  put(alice.clone, 'app/hers.py', 'from .his import his\n');
  await alice.stop();

  const imports = {
    'named.ts': "import { old } from './old';\nexport const named = old;\n",
    'default.js': "import old from './old';\nexport const twice = [old, require('./old')];\n",
    'alias.ts': "export * from '@/lib/old';\n",
    'effect.ts': "import './old.js';\n",
    'lazy.ts': "export const lazy = () => import('./old');\n",
    'fits.ts': "// import { old } from './old';\nimport { folder } from './folder';\nimport { jsx } from './jsx';\nimport React from 'react';\nimport { never } from './never';\nexport const fits = [folder, jsx, React, never];\n",
  };
  for (const [name, text] of Object.entries(imports)) put(bob.clone, `src/lib/${name}`, text);
  put(bob.clone, 'app/named.py', 'from app.old import old\n');
  put(bob.clone, 'app/module.py', 'def late():\n    from . import old\n    return old\n');
  put(bob.clone, 'app/fits.py', 'import os\nimport redis\nfrom . import SIZE, inlined, pack\nfrom app.pack import pack as same\n');
  rmSync(join(bob.clone, 'src/lib/his.ts'));
  rmSync(join(bob.clone, 'app/his.py'));
  await land();
  const named = said.restack.split('\n').filter((line) => line.endsWith('which is not there any more')).sort();
  assert.deepEqual(named, [
    '  app/module.py from origin/main imports your app/old.py, which is not there any more',
    '  app/named.py from origin/main imports your app/old.py, which is not there any more',
    ...['alias.ts', 'default.js', 'effect.ts', 'lazy.ts', 'named.ts'].map((name) => `  src/lib/${name} from origin/main imports your src/lib/old.ts, which is not there any more`),
    '  your app/hers.py imports app/his.py on origin/main, which is not there any more',
    '  your src/lib/hers.ts imports src/lib/his.ts on origin/main, which is not there any more',
  ], said.restack);
  assert.doesNotMatch(said.restack, / uses |fits\./);
});

test('what is said about a deleted file, with and without a way to build on it', () => {
  const report = { path: 'src/Row.tsx', user: 'bob', conflicts: [], whole: 'deleted-there' };
  assert.match(noteTrial(report, undefined), /bob deleted src\/Row\.tsx, which you are changing: that is a conflict at merge time\. Tell your user/);
  const first = noteTrial(report, undefined, { movedTo: 'src/list/Row.tsx', adopt: 'first' });
  assert.match(first, /\(their branch has src\/list\/Row\.tsx\)/);
  assert.match(first, /coop adopt --all --from bob takes every file they added or changed/);
  assert.equal(noteTrial(report, undefined, { adopt: 'again' }), 'coop: bob deleted src/Row.tsx, which you are changing: that is a conflict at merge time. Same way out: coop adopt --all --from bob.');

  const peer = { clientId: 'b', user: 'bob', branch: 'feat/bob', what: '', online: true, code: true, lights: [{ nodeId: 'src/Row.tsx', path: 'src/Row.tsx', kind: 'edit', areas: [], touchedAt: 1000 }], updatedAt: 1000 };
  // On top of their branch, a file deleted here or one that does not merge is this agent's to settle (#75).
  const mine = noteTrial({ ...report, whole: 'deleted-here' }, undefined, { above: true });
  assert.match(mine, /Your branch is built on theirs.*`coop adopt --all --from bob`.*coop show src\/Row\.tsx --from bob --diff/);
  assert.doesNotMatch(mine, /Tell your user/);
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
