// Decisions, end to end without Claude: the team's memory, attached to the code graph.
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'test-token';
const BUTTON = 'src/Button.tsx';
const TOOLBAR = 'src/Toolbar.tsx';
const README = 'README.md';
const CLOCK = 'src/clock.ts';

const FILES = {
  [README]: '# Notes app\n',
  [BUTTON]: 'export function Button({ label, onClick }: { label: string; onClick: () => void }) {\n  return <button onClick={onClick}>{label}</button>;\n}\n',
  [TOOLBAR]: [
    "import { Button } from './Button';",
    '',
    'export function Toolbar({ onNew }: { onNew: () => void }) {',
    '  return <Button label="New" onClick={onNew} />;',
    '}',
    '',
    'export function exportAll(items: string[]): string {',
    "  return items.join(', ');",
    '}',
    '',
  ].join('\n'),
  [CLOCK]: 'function pad(n: number) {\n  return String(n);\n}\n\nexport function clock(h: number) {\n  return pad(h);\n}\n\nexport function zone() {\n  return 0;\n}\n',
};

let world;
let relay;
let alice;
let bob;

before(async () => {
  world = await makeWorld(FILES, ['alice', 'bob']);
  relay = await startRelay(world.dir, TOKEN);
  alice = developer('alice', world.clones.alice, relay, TOKEN);
  bob = developer('bob', world.clones.bob, relay, TOKEN);
  for (const dev of [alice, bob]) await dev.hook('SessionStart');
  await waitFor(async () => (await bob.who()).peers.length === 1, { what: 'bob to see alice' });
  for (const dev of [alice, bob]) assert.equal((await dev.coop('graph', BUTTON)).code, 0);
});

after(async () => {
  for (const dev of [alice, bob]) await dev?.stop();
  await relay?.stop();
  world?.cleanup();
});

const context = (result) => result.json?.hookSpecificOutput?.additionalContext ?? '';
const read = (dev, session, file) => dev.hook('PreToolUse', { session, tool: 'Read', file });
const editing = (dev, session, file, old_string) => dev.hook('PreToolUse', { session, tool: 'Edit', file, toolInput: { old_string, new_string: 'x' } });
/** Wait until `dev`'s checkout lists a decision matching `pattern` for `query`. */
const listed = (dev, query, pattern) =>
  waitFor(async () => {
    const out = (await dev.coop('decisions', ...(query ? [query] : []))).stdout;
    return pattern.test(out) ? out : null;
  }, { what: `${dev.name} to list ${pattern}` });

test('a decision is attached to a declaration found by its name, and everyone can list it', async () => {
  const recorded = await alice.coop('decide', 'Toolbar', 'Keep', 'the toolbar stateless;', 'state lives in the store.');
  assert.equal(recorded.code, 0, recorded.stderr);
  assert.match(recorded.stdout, /recorded for src\/Toolbar\.tsx#Toolbar/);

  const list = await listed(bob, '', /stateless/);
  assert.match(list, /^src\/Toolbar\.tsx#Toolbar$/m);
  assert.match(list, /^ {2}"Keep the toolbar stateless; state lives in the store\." \(alice, moments ago\) \[[0-9a-f]{8}\]$/m);
  assert.match((await bob.coop('status')).stdout, /decided: 1 decision\(s\)/);
});

test('it reaches the next agent that reads that file: once, attributed, and not as an order', async () => {
  const first = await read(bob, 'bob-1', TOOLBAR);
  assert.match(context(first), /coop: decision about `Toolbar` in src\/Toolbar\.tsx \(by alice, moments ago\): "Keep the toolbar stateless; state lives in the store\."/);
  assert.match(context(first), /If your change goes against one, do not stop to ask: finish your user's task in a way that merges/);
  assert.equal((await read(bob, 'bob-1', TOOLBAR)).stdout, '');
  assert.equal((await editing(bob, 'bob-1', TOOLBAR, 'label="New"')).stdout, '', 'nor again when the same session edits it');
});

test('an edit is told about the declaration it touches, not about the rest of the file', async () => {
  assert.equal((await editing(bob, 'bob-2', TOOLBAR, 'items.join')).stdout, '', 'exportAll has no decision');
  assert.match(context(await editing(bob, 'bob-2', TOOLBAR, 'label="New"')), /decision about `Toolbar` in src\/Toolbar\.tsx/);
});

test('the session that recorded it already knows; a later session in the same checkout is told', async () => {
  assert.equal((await read(alice, 'alice-session', TOOLBAR)).stdout, '');
  assert.match(context(await read(alice, 'alice-tomorrow', TOOLBAR)), /decision about `Toolbar`/);
});

test('a decision one step away in the graph is told too, with how it relates', async () => {
  assert.equal((await alice.coop('decide', `${BUTTON}#Button`, 'onClick stays synchronous: the toolbar relies on it.')).code, 0);
  await listed(bob, 'Button', /synchronous/);

  const dependsOnIt = context(await editing(bob, 'bob-3', TOOLBAR, 'label="New"'));
  assert.match(dependsOnIt, /decision about `Toolbar` in src\/Toolbar\.tsx \(by alice/);
  assert.match(dependsOnIt, /decision about `Button` in src\/Button\.tsx, which `Toolbar` uses \(by alice, moments ago\): "onClick stays synchronous/);
  assert.equal(dependsOnIt.split('\n').filter((line) => line.startsWith('A decision records')).length, 1, 'the framing is said once, not per decision');

  const isDependedOn = context(await editing(bob, 'bob-3b', BUTTON, 'return <button'));
  assert.match(isDependedOn, /decision about `Button` in src\/Button\.tsx \(by alice/);
  assert.match(isDependedOn, /decision about `Toolbar` in src\/Toolbar\.tsx, which uses `Button` \(by alice/);
});

test('one step away in the same file counts too, and what is further off does not', async () => {
  assert.equal((await alice.coop('decide', `${CLOCK}#pad`, 'Always two digits.')).code, 0);
  await listed(bob, CLOCK, /two digits/);
  assert.equal((await editing(bob, 'bob-3c', CLOCK, 'return 0;')).stdout, '', 'zone does not use pad');
  assert.match(context(await editing(bob, 'bob-3c', CLOCK, 'return pad(h);')), /decision about `pad` in src\/clock\.ts, which `clock` uses \(by alice/);
  assert.equal((await editing(bob, 'bob-3c', CLOCK, 'return String(n);')).stdout, '', 'once per session');
});

test('who records one about code that a teammate decided about is shown that decision, when no session here was', async () => {
  const first = await alice.coop('decide', `${CLOCK}#zone`, 'Minutes from UTC.');
  assert.doesNotMatch(first.stdout, /before yours/, 'nothing was decided about it');
  await listed(bob, 'zone', /UTC/);
  await bob.hook('SessionStart', { session: 'bob-beside' });
  const second = await bob.coop('decide', `${CLOCK}#zone`, 'Hours from UTC.');
  assert.match(second.stdout, /recorded for src\/clock\.ts#zone\.[^\n]*\ncoop: decision about `zone` in src\/clock\.ts \(by alice, moments ago\): "Minutes from UTC\."\ncoop: that was recorded before yours, and no session here had been shown it\./);
  assert.doesNotMatch((await bob.coop('decide', `${CLOCK}#zone`, 'Never negative.')).stdout, /before yours/, 'told by now, and the other one is its own');
  assert.match(context(await read(bob, 'bob-beside', TOOLBAR)), /decision about `Toolbar`/, 'what another session here heard is still news to this one');
});

test('files the graph cannot read still carry decisions, per file', async () => {
  const recorded = await alice.coop('decide', README, 'Documentation is written in English.');
  assert.match(recorded.stdout, /recorded for README\.md/);
  await listed(bob, README, /English/);
  assert.match(context(await read(bob, 'bob-4', README)), /coop: decision about README\.md \(by alice, [^,;)]+ ago\): "Documentation is written in English\."/);
});

test('memory is not attached to a typo', async () => {
  const unknown = await alice.coop('decide', 'NoSuchThing', 'x');
  assert.notEqual(unknown.code, 0);
  assert.match(unknown.stderr, /no file or declaration called "NoSuchThing"/);
  const missing = await alice.coop('decide', `${TOOLBAR}#Missing`, 'x');
  assert.match(missing.stderr, /src\/Toolbar\.tsx declares nothing called "Missing"/);
  assert.match((await alice.coop('decide', 'Toolbar')).stderr, /usage: coop decide/);
});

test('a decision too long to be kept whole is refused, not cut', async () => {
  const long = `${'x'.repeat(637)} NEVER call it before init().`;
  const refused = await alice.coop('decide', 'Toolbar', long);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, new RegExp(`decision not recorded: the text is ${long.length} characters, the most is 600: shorten it`));
});

test('the graph view shows what was decided about a node', async () => {
  const out = (await bob.coop('graph', 'Button')).stdout;
  assert.match(out, /decided: +"onClick stays synchronous: the toolbar relies on it\." \(alice, [^,;)]+ ago\)/);
});

test('a reader is told how much the code moved since the decision', async () => {
  const path = join(bob.clone, BUTTON);
  writeFileSync(path, readFileSync(path, 'utf8').replace('{label}', '{label.trim()}'));
  await git(bob.clone, 'commit', '--quiet', '-am', 'trim the label');
  assert.match(await listed(bob, 'Button', /commit/), /\(alice, [^,;)]+ ago; 1 commit to the file since\)/);
  assert.match(context(await read(bob, 'bob-5', BUTTON)), /\(by alice, [^,;)]+ ago, 1 commit to that file since\)/);
  assert.doesNotMatch((await alice.coop('decisions', 'Button')).stdout, /commit/, "alice's checkout has not moved");
});

test('a decision whose declaration is gone is listed as such and no longer pushed', async () => {
  assert.equal((await alice.coop('decide', 'exportAll', 'Joins with a comma: the output is pasted into spreadsheets.')).code, 0);
  await listed(bob, 'exportAll', /spreadsheets/);

  const path = join(bob.clone, TOOLBAR);
  writeFileSync(path, readFileSync(path, 'utf8').replace(/\nexport function exportAll[\s\S]*$/, ''));
  await bob.hook('PostToolUse', { tool: 'Edit', file: TOOLBAR });
  assert.match(await listed(bob, TOOLBAR, /no longer exists/), /spreadsheets\." \(alice, [^,;)]+ ago; the declaration no longer exists here\)/);
  const told = context(await read(bob, 'bob-6', TOOLBAR));
  assert.match(told, /Keep the toolbar stateless/);
  assert.doesNotMatch(told, /spreadsheets/);
});

test('decisions that no longer count hide none of the others, also when the commit they were recorded on never came here', async () => {
  const LIMITS = 'src/limits.ts';
  const text = (names) => names.map((name) => `export function ${name}(): number {\n  return 1;\n}\n`).join('\n');
  const old = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'];
  for (const dev of [alice, bob]) {
    writeFileSync(join(dev.clone, LIMITS), text(['holds', ...(dev === alice ? old : [])]));
    await git(dev.clone, 'add', LIMITS);
    await git(dev.clone, 'commit', '--quiet', '-m', `limits of ${dev.name}`);
    await dev.hook('PostToolUse', { tool: 'Write', file: LIMITS });
  }
  await waitFor(async () => (await alice.coop('decisions', `${LIMITS}#a6`)).code === 0, { what: 'her file to be read' });
  for (const name of ['holds', ...old]) {
    const recorded = await alice.coop('decide', `${LIMITS}#${name}`, `About ${name}.`);
    assert.equal(recorded.code, 0, recorded.stderr);
  }
  await listed(bob, '', /About a6/);
  const told = context(await read(bob, 'bob-old', LIMITS));
  assert.match(told, /About holds/);
  assert.doesNotMatch(told, /About a\d/, 'not declared here');

  // As after a squash: her commit is on no branch here, and the file goes on changing.
  for (let i = 0; i < 30; i++) {
    writeFileSync(join(bob.clone, LIMITS), `${text(['holds'])}// ${i}\n`);
    await git(bob.clone, 'commit', '--quiet', '-am', `limits ${i}`);
  }
  // 31 when his first one was made in the second of her decision.
  await listed(bob, LIMITS, /About holds\." \(alice, [^)]*; 3[01] commits to the file since\)/);
  assert.doesNotMatch(context(await read(bob, 'bob-older', LIMITS)), /About holds/);
});

test('a decision whose file is gone is listed as such, and one about the whole file is still told to who makes it again (#874)', async () => {
  for (const file of [BUTTON, README]) {
    rmSync(join(bob.clone, file));
    assert.match((await bob.coop('decisions', file)).stdout, /\(alice, [^,;)]+ ago; the file is not in this checkout[;)]/);
    assert.doesNotMatch((await alice.coop('decisions', file)).stdout, /not in this checkout/);
  }
  assert.match(context(await bob.hook('PreToolUse', { session: 'bob-7', tool: 'Write', file: README, toolInput: { content: 'x\n' } })), /written in English/);
  await git(bob.clone, 'checkout', '--quiet', '--', BUTTON, README);
  assert.doesNotMatch((await bob.coop('decisions')).stdout, /not in this checkout/);
});

test('decisions outlive the daemon that recorded them', async () => {
  await alice.stop();
  await alice.hook('SessionStart');
  const list = await listed(alice, '', /stateless/);
  assert.match(list, /synchronous/);
  assert.match(list, /English/);
});

test('anyone on the team can withdraw a decision that no longer holds', async () => {
  const id = /synchronous[^\n]*\[([0-9a-f]{8})\]/.exec((await bob.coop('decisions', 'Button')).stdout)?.[1];
  assert.ok(id, 'the listing shows an id');
  const forgotten = await bob.coop('decisions', 'forget', id);
  assert.equal(forgotten.code, 0, forgotten.stderr);
  assert.match(forgotten.stdout, /withdrawn the decision about src\/Button\.tsx#Button/);
  await waitFor(async () => /No decisions recorded about src\/Button\.tsx#Button/.test((await alice.coop('decisions', 'Button')).stdout), { what: 'alice to forget it too' });
  assert.match((await bob.coop('decisions', 'forget', 'ffffffff')).stderr, /no decision with that id/);
});

test('decisions are few and lasting: the hourly limit is enforced', async () => {
  let refused = null;
  for (let i = 0; i < 34 && !refused; i++) {
    const result = await bob.coop('decide', README, `rule ${i}`);
    if (result.code !== 0) refused = result;
  }
  assert.ok(refused, 'the relay must refuse a checkout that records too many decisions');
  assert.match(refused.stderr, /limit reached: 30 decisions per hour/);
});

test('the list of all decisions ends after the 20 newest with how many are left, and that of one file is whole', async () => {
  const all = JSON.parse((await alice.coop('decisions', '--json')).stdout).decisions;
  const README_ONES = all.filter((d) => d.node === README).length;
  assert.ok(README_ONES > 20 && all.length > README_ONES, 'enough of them, and some older');
  const list = (await alice.coop('decisions')).stdout.trim().split('\n');
  assert.equal(list.filter((line) => line.startsWith('  ')).length, 20);
  assert.ok(list.some((line) => line.includes(`"${all[0].text}"`)), 'the newest is there');
  assert.equal(list.at(-1), `... and ${all.length - 20} older. All about one file or declaration: coop decisions <file|file#Symbol>`);
  const one = (await alice.coop('decisions', README)).stdout;
  assert.equal(one.match(/^ {2}"/gm).length, README_ONES);
  assert.doesNotMatch(one, /older/);
});

test('decisions are found by the file they were recorded for, also where only a teammate has it', async () => {
  const mine = 'src/only-alice.ts';
  writeFileSync(join(alice.clone, mine), 'export const only = 1;\n');
  await waitFor(async () => (await alice.coop('decisions', `${mine}#only`)).code === 0, { what: 'her file to be read' });
  assert.equal((await alice.coop('decide', `${mine}#only`, 'One of a kind.')).code, 0);
  for (const query of [mine, `${mine}#only`]) assert.match(await listed(bob, query, /kind/), /One of a kind\." \(alice, moments ago; the file is not in this checkout\)/);
  assert.match((await bob.coop('decisions', 'src/nobody.ts')).stderr, /no file or declaration called/);
});

test('#831: a decision can name a declaration on the first command after a stop', async () => {
  for (const query of [`${TOOLBAR}#Toolbar`, 'Toolbar']) {
    await alice.stop();
    const recorded = await alice.coop('decide', query, 'Keep the keyboard shortcuts.');
    assert.equal(recorded.code, 0, recorded.stderr);
    assert.match(recorded.stdout, /recorded for src\/Toolbar\.tsx#Toolbar/);
  }

  await alice.stop();
  const found = await alice.coop('decisions', 'Toolbar', '--json');
  assert.equal(found.code, 0, found.stderr);
  const report = JSON.parse(found.stdout);
  assert.equal(report.node, `${TOOLBAR}#Toolbar`);
  assert.ok(report.decisions.some((d) => d.text === 'Keep the keyboard shortcuts.'));

  await alice.stop();
  const missing = await alice.coop('decide', `${TOOLBAR}#Missing`, 'x');
  assert.equal(missing.code, 1, missing.stderr);
  assert.match(missing.stderr, /src\/Toolbar\.tsx declares nothing called "Missing"/);
});

test('#831: a bare declaration still needs the graph', async () => {
  const off = developer('alice', alice.clone, relay, TOKEN, { COOP_GRAPH: 'off' });
  for (const args of [['decide', 'Toolbar', 'x'], ['decisions', 'Toolbar']]) {
    await off.stop();
    const result = await off.coop(...args);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /no file or declaration called "Toolbar"/);
  }
  await off.stop();
  const file = await off.coop('decide', README, 'Leave the examples in the guide.');
  assert.equal(file.code, 0, file.stderr);
  assert.match(file.stdout, /recorded for README\.md/);
});
