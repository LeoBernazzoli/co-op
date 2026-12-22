// #3, the toolbar scenario end to end without Claude: one developer adds a
// button to a toolbar, the other regroups the whole markup. No placement of
// either change merges with the other. The one whose edit is stopped builds on
// the other's version at that stop, and the two branches then merge cleanly.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { developer, git, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'test-token';
const TOOLBAR = 'src/Toolbar.tsx';
const PAGE = 'src/Page.tsx';
const TYPES = 'src/types.ts';
const EXPORT = 'src/ExportMenu.tsx';
const SEARCH = 'src/SearchBox.tsx';

const text = (...lines) => lines.map((l) => `${l}\n`).join('');
const FILES = {
  [TYPES]: text('export interface Settings {', '  name: string;', '  dense: boolean;', '}'),
  [TOOLBAR]: text(
    "import { Button } from './Button';",
    '',
    'export function Toolbar({ title, count, onNew }: ToolbarProps) {',
    '  return (',
    '    <div className="toolbar">',
    '      <h1>{title}</h1>',
    '      <span>{count}</span>',
    '      <Button label="New" onClick={onNew} />',
    '    </div>',
    '  );',
    '}',
  ),
  [PAGE]: text("import { Toolbar } from './Toolbar';", '', 'export function Page() {', '  return <Toolbar title="Documents" count={3} onNew={() => {}} />;', '}'),
};
// dev-a: an Export menu next to "New", and a setting.
const A_EXPORT = text('export function ExportMenu({ onExport }: { onExport: () => void }) {', '  return <button onClick={onExport}>Export</button>;', '}');
const A_TOOLBAR = FILES[TOOLBAR].replace("import { Button } from './Button';\n", "import { Button } from './Button';\nimport { ExportMenu } from './ExportMenu';\n")
  .replace('{ title, count, onNew }', '{ title, count, onNew, onExport }')
  .replace('      <Button label="New"', '      <ExportMenu onExport={onExport} />\n      <Button label="New"');
const A_PAGE = FILES[PAGE].replace('onNew={() => {}} />', 'onNew={() => {}} onExport={() => {}} />');
// dev-b: a search box, and the whole markup regrouped, which re-indents every line of it.
const B_SEARCH = text('export function SearchBox({ query }: { query: string }) {', '  return <input value={query} readOnly />;', '}');
const bToolbar = (withExport) =>
  text(
    "import { Button } from './Button';",
    ...(withExport ? ["import { ExportMenu } from './ExportMenu';"] : []),
    "import { SearchBox } from './SearchBox';",
    '',
    `export function Toolbar({ title, count, query, onNew${withExport ? ', onExport' : ''} }: ToolbarProps) {`,
    '  return (',
    '    <div className="toolbar">',
    '      <div className="toolbar__group toolbar__group--start">',
    '        <h1>{title}</h1>',
    '        <span>{count}</span>',
    '      </div>',
    '      <div className="toolbar__group toolbar__group--middle">',
    '        <SearchBox query={query} />',
    '      </div>',
    '      <div className="toolbar__group toolbar__group--end">',
    ...(withExport ? ['        <ExportMenu onExport={onExport} />'] : []),
    '        <Button label="New" onClick={onNew} />',
    '      </div>',
    '    </div>',
    '  );',
    '}',
  );

let world;
let relay;
let a;
let b;
let seed;

before(async () => {
  world = await makeWorld(FILES, ['dev-a', 'dev-b']);
  seed = join(world.dir, 'seed');
  relay = await startRelay(world.dir, TOKEN);
  a = developer('dev-a', world.clones['dev-a'], relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  b = developer('dev-b', world.clones['dev-b'], relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  for (const dev of [a, b]) await dev.hook('SessionStart');
  await waitFor(async () => (await a.who()).peers.length === 1 && (await b.who()).peers.length === 1, { what: 'both on the board' });
});

after(async () => {
  for (const dev of [a, b]) await dev?.stop();
  await relay?.stop();
  world?.cleanup();
});

const denied = (result) => (result.json?.hookSpecificOutput?.permissionDecision === 'deny' ? result.json.hookSpecificOutput.permissionDecisionReason : '');
const context = (result) => result.json?.hookSpecificOutput?.additionalContext ?? '';
const source = (dev, file) => readFileSync(join(dev.clone, file), 'utf8');
const editing = (dev, file, from, to) => dev.hook('PreToolUse', { tool: 'Edit', file, toolInput: { old_string: from, new_string: to } });
const writing = (dev, file, content) => dev.hook('PreToolUse', { tool: 'Write', file, toolInput: { content } });
async function wrote(dev, file, content) {
  writeFileSync(join(dev.clone, file), content);
  return dev.hook('PostToolUse', { tool: 'Write', file, toolInput: { content } });
}
async function applied(dev, file, from, to) {
  const current = source(dev, file);
  assert.ok(current.includes(from), `${file} of ${dev.name} has the text to replace`);
  writeFileSync(join(dev.clone, file), current.replace(from, () => to));
  return dev.hook('PostToolUse', { tool: 'Edit', file, toolInput: { old_string: from, new_string: to } });
}
const sees = (dev, name, file) =>
  waitFor(async () => (await dev.who()).peers.find((p) => p.user === name)?.lights.some((l) => l.kind === 'edit' && l.path === file), { what: `${dev.name} to see ${name}'s ${file}` });
const commitAll = async (dev, message) => {
  await git(dev.clone, 'add', '-A');
  await git(dev.clone, 'commit', '--quiet', '-m', message);
};
async function land(dev) {
  await git(dev.clone, 'push', '--quiet', '--force', 'origin', `HEAD:feat/${dev.name}`);
  await git(seed, 'fetch', '--quiet', 'origin');
  await git(seed, 'checkout', '--quiet', 'main');
  const merged = await run('git', ['-c', 'user.name=Seed', '-c', 'user.email=seed@example.invalid', 'merge', '--no-ff', '--no-edit', '--quiet', `origin/feat/${dev.name}`], { cwd: seed });
  if (merged.code === 0) await git(seed, 'push', '--quiet', 'origin', 'main');
  else await git(seed, 'merge', '--abort');
  return merged.code === 0;
}

test('two settings added at the same place: the stop asks for another placement, and says nothing about building on anyone', async () => {
  await applied(a, TYPES, '  dense: boolean;\n', '  dense: boolean;\n  exportFormat: string;\n');
  await sees(b, 'dev-a', TYPES);
  const from = '  dense: boolean;\n';
  const stopped = denied(await editing(b, TYPES, from, '  dense: boolean;\n  rememberFilters: boolean;\n'));
  assert.match(stopped, /^coop: stop before editing src\/types\.ts\./);
  assert.match(stopped, /Rewrite the edit so that it leaves their lines alone/);
  assert.doesNotMatch(stopped, /coop adopt|coop diff|Both of you rewrite/);
  // One unchanged line apart, it merges and goes through.
  const moved = ['  name: string;\n', '  name: string;\n  rememberFilters: boolean;\n'];
  assert.equal(denied(await editing(b, TYPES, ...moved)), '');
  await applied(b, TYPES, ...moved);
});

test('the regrouping is stopped on the toolbar the other already changed, and told to build on their version there and then', async () => {
  await wrote(a, EXPORT, A_EXPORT);
  await wrote(a, TOOLBAR, A_TOOLBAR);
  await wrote(a, PAGE, A_PAGE);
  for (const file of [EXPORT, TOOLBAR, PAGE]) await sees(b, 'dev-a', file);
  await wrote(b, SEARCH, B_SEARCH);

  // As an agent does: the read fetches dev-a's version, so the trial at the write has time on a slow machine too (#97).
  await b.hook('PreToolUse', { tool: 'Read', file: TOOLBAR });
  await b.coop('merge-check', TOOLBAR);
  const stopped = denied(await writing(b, TOOLBAR, bToolbar(false)));
  assert.match(stopped, /^coop: stop before editing src\/Toolbar\.tsx\. A trial merge says this edit, as written, would not merge/);
  assert.match(stopped, /Both of you rewrite the same lines here, so no placement of this edit merges[^\n]*\n {4}coop adopt --all --from dev-a\n/);
  assert.match(stopped, /You are the one to do it/);
  assert.match(stopped, /`coop diff` shows it without their work/);
  assert.equal(source(b, TOOLBAR), FILES[TOOLBAR], 'nothing was written');
});

test('one command takes everything of theirs, merged with what was changed here; the regrouping is then written inside their lines', async () => {
  const taken = await b.coop('adopt', '--all', '--from', 'dev-a');
  assert.equal(taken.code, 0, taken.stderr);
  assert.match(taken.stdout, /^coop: your branch now builds on dev-a's unmerged version of 4 files/m);
  assert.match(taken.stdout, /^ {2}src\/types\.ts +their version, merged with your changes$/m);
  assert.equal(source(b, TOOLBAR), A_TOOLBAR);
  assert.equal(source(b, PAGE), A_PAGE);
  assert.match(source(b, TYPES), /rememberFilters: boolean;\n {2}dense: boolean;\n {2}exportFormat: string;\n/);

  // The same regrouping, with their import, parameter and element in it: tried against what was taken, it goes through.
  const again = await writing(b, TOOLBAR, bToolbar(true));
  assert.equal(denied(again), '');
  await wrote(b, TOOLBAR, bToolbar(true));
  await applied(b, PAGE, 'count={3}', 'count={3} query=""');
  await sees(a, 'dev-b', TOOLBAR);
  for (const dev of [a, b]) {
    const check = await dev.coop('merge-check', TOOLBAR);
    assert.match(check.stdout, /src\/Toolbar\.tsx with dev-[ab]'s unmerged version: merges cleanly/, `${dev.name}: ${check.stdout}${check.stderr}`);
  }
  // The one whose lines were written first hears that they are built on, never that the file stopped merging.
  const told = await waitFor(async () => context(await a.hook('PostToolUse', { tool: 'Bash' })) || null, { what: 'dev-a to be told' });
  assert.match(told, /dev-b now builds on your unmerged version of/);
  assert.doesNotMatch(told, /would not merge/);
});

test("coop diff shows the regrouping alone: what dev-b's user reviews, without dev-a's feature", async () => {
  const own = (await b.coop('diff')).stdout;
  assert.match(own, /^coop: what feat\/dev-b changes, without dev-a's unmerged work it is built on \(4 files of theirs: coop stack\):$/m);
  assert.match(own, /^\+import \{ SearchBox \} from '\.\/SearchBox';$/m);
  assert.match(own, /^\+ {6}<div className="toolbar__group toolbar__group--end">$/m);
  assert.match(own, /^\+ {2}rememberFilters: boolean;$/m);
  // dev-a's lines are context or re-indented, never additions of dev-b's; dev-a's new file is not there at all.
  assert.doesNotMatch(own, /^\+import \{ ExportMenu \}|^\+ {2}exportFormat|^[+-].*function ExportMenu/m);
  assert.match(own, /New files of yours, which git does not track yet and a diff does not show:\n {2}src\/SearchBox\.tsx\n$/);
  assert.doesNotMatch(own, /^ {2}src\/ExportMenu\.tsx$/m);
  // Nobody built on anybody on the other side: the same command is the plain diff against main.
  assert.match((await a.coop('diff')).stdout, /^coop: what feat\/dev-a changes against main:\ndiff --git a\/src\/Page\.tsx/);
});

test('the two branches merge: theirs first, then this one after coop restack, where a plain merge of the two conflicts', async () => {
  await commitAll(a, 'export menu');
  await commitAll(b, 'search and groups');
  assert.ok(await land(a));
  assert.equal(await land(b), false, 'a plain merge sees the same lines rewritten twice');

  await git(b.clone, 'fetch', '--quiet', 'origin');
  const restacked = await b.coop('restack');
  assert.equal(restacked.code, 0, restacked.stderr);
  assert.ok(await land(b), 'after the restack it merges as it is');
  await git(seed, 'pull', '--quiet', 'origin', 'main');
  assert.equal(readFileSync(join(seed, TOOLBAR), 'utf8'), bToolbar(true));
  assert.match(readFileSync(join(seed, PAGE), 'utf8'), /count=\{3\} query="" onNew=\{\(\) => \{\}\} onExport=\{\(\) => \{\}\} \/>/);
  assert.match(readFileSync(join(seed, TYPES), 'utf8'), /rememberFilters: boolean;\n {2}dense: boolean;\n {2}exportFormat: string;\n/);
  assert.equal(readFileSync(join(seed, EXPORT), 'utf8'), A_EXPORT);
});

test('a file both create (#52): the second Write is told to build on theirs, not to move its lines', async () => {
  const hook = 'src/useDismiss.ts';
  await wrote(a, hook, text('export function useDismiss(onDismiss: () => void) {', "  addEventListener('keydown', onDismiss);", '}'));
  await sees(b, 'dev-a', hook);
  const stopped = denied(await writing(b, hook, text('export const useDismiss = (close: () => void) => {', "  addEventListener('click', close);", '};')));
  assert.match(stopped, /^coop: stop before editing src\/useDismiss\.ts\./);
  assert.match(stopped, /coop adopt --all --from dev-a/);
  assert.doesNotMatch(stopped, /Rewrite the edit so that it leaves their lines alone/);
});
