// Unit tests for building on a teammate's unmerged work: what counts as "part
// of main by now", which files a file needs, and what travels about it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gateEdit, hitsOn, newSessionState } from '../packages/daemon/src/policy.ts';
import { LANDED, importSpecifiers, landedScore, resolveAmong, siblingsOf, snapshotHash } from '../packages/daemon/src/stack.ts';
import { LIMITS, sanitizeCodeRequest, sanitizePresenceUpdate } from '../packages/protocol/src/index.ts';

const text = (...lines) => lines.map((l) => `${l}\n`).join('');

const FORK = text(
  "import { Button } from './Button';",
  '',
  'export function Toolbar({ title, count, onNew }: ToolbarProps) {',
  '  return (',
  '    <div className="toolbar">',
  '      <h1>{title}</h1>',
  '      <Button label="New" onClick={onNew} />',
  '    </div>',
  '  );',
  '}',
);
const SNAPSHOT = text(
  "import { Button } from './Button';",
  "import { FilterMenu } from './FilterMenu';",
  '',
  'export function Toolbar({',
  '  title,',
  '  count,',
  '  filters,',
  '  onNew,',
  '}: ToolbarProps) {',
  '  return (',
  '    <div className="toolbar">',
  '      <div className="group">',
  '        <h1>{title}</h1>',
  '        <FilterMenu filters={filters} />',
  '      </div>',
  '      <Button label="New" onClick={onNew} />',
  '    </div>',
  '  );',
  '}',
);

test('a version that was taken is part of a commit when what it changed is there, whatever was added since', () => {
  // Their branch was merged as it was when the version was taken.
  assert.equal(landedScore(FORK, SNAPSHOT, SNAPSHOT), 1);
  // They went on after it was taken: one line changed, one added.
  const later = SNAPSHOT.replace('<div className="toolbar">', '<div className="toolbar" role="toolbar">').replace('  onNew,\n', '  onNew,\n  onSort,\n');
  assert.ok(landedScore(FORK, SNAPSHOT, later) >= 0.9, 'still theirs');
  // Someone built on it and that branch was merged: the version is inside it.
  const built = SNAPSHOT.replace('  onNew,\n', '  onNew,\n  onExport,\n');
  assert.equal(landedScore(FORK, SNAPSHOT, built), 1);
});

test('a version that was taken is not part of a commit that has none of it', () => {
  assert.equal(landedScore(FORK, SNAPSHOT, FORK), 0, 'main did not move in this file');
  assert.equal(landedScore(FORK, SNAPSHOT, FORK.replace('label="New"', 'label="Create"')), 0, 'someone else changed the file');
  assert.equal(landedScore(FORK, SNAPSHOT, null), 0, 'the file is not there at all');
  // Half of it is there: not enough to be merged against.
  const half = FORK.replace("import { Button } from './Button';\n", "import { Button } from './Button';\nimport { FilterMenu } from './FilterMenu';\n").replace('      <h1>{title}</h1>\n', '        <h1>{title}</h1>\n        <FilterMenu filters={filters} />\n');
  const share = landedScore(FORK, SNAPSHOT, half);
  assert.ok(share > 0 && share < LANDED, `a part (${share}) is below the line`);
});

test('a reorder needs evidence even when main changed elsewhere in the same file', () => {
  const fork = text('prepare()', 'validate()', 'finish()');
  const reordered = text('validate()', 'prepare()', 'finish()');
  assert.equal(landedScore(fork, reordered, fork), 0);
  assert.equal(landedScore(fork, reordered, fork + 'logResult()\n'), 0);
  assert.equal(landedScore(fork, reordered, reordered), 1);
});

test('indentation and short lines can change code without changing the counted lines', () => {
  const fork = text('if ready:', '    prepare()', 'run()');
  const indented = text('if ready:', '    prepare()', '    run()');
  assert.equal(landedScore(fork, indented, fork), 0);
  assert.equal(landedScore(fork, indented, fork.replace('ready', 'enabled')), 0);
  assert.equal(landedScore(fork, indented, indented), 1);
  assert.equal(landedScore(null, 'x\n', 'y\n'), 0);
  assert.equal(landedScore(null, 'x\n', 'x\n'), 1);
});

test('a file of theirs that was not on main is there when its lines are', () => {
  const menu = text('export function FilterMenu() {', '  return <menu />;', '}');
  assert.equal(landedScore(null, menu, menu), 1);
  assert.equal(landedScore(null, menu, null), 0);
  assert.equal(landedScore(null, menu, text('export function Other() {', '  return null;', '}')), 0);
  // What was taken only removed lines: it is there when they are gone.
  const shorter = FORK.replace('      <h1>{title}</h1>\n', '');
  assert.equal(landedScore(FORK, shorter, shorter), 1);
  assert.equal(landedScore(FORK, shorter, FORK), 0);
});

test('the same text always has the same name, and nothing else does', () => {
  assert.equal(snapshotHash(SNAPSHOT), snapshotHash(`${SNAPSHOT}`));
  assert.notEqual(snapshotHash(SNAPSHOT), snapshotHash(`${SNAPSHOT}\n`));
  assert.match(snapshotHash(''), /^[0-9a-f]{32}$/);
});

test('what a file imports is read off its text, style sheets and lazy imports included', () => {
  const source = text(
    "import { Button } from './Button';",
    "import type { Props } from '../types';",
    'import "./toolbar.css";',
    "export { helper } from '@/lib/helper';",
    "const Lazy = lazy(() => import('./Lazy'));",
    "const fs = require('node:fs');",
    "const label = 'from here';",
  );
  assert.deepEqual(importSpecifiers(source).sort(), ['../types', './Button', './Lazy', './toolbar.css', '@/lib/helper', 'node:fs']);
  assert.deepEqual(importSpecifiers("@import './base.css';\n@import url('theme.css');\n").sort(), ['./base.css', 'theme.css']);
});

test('an import leads to a file they changed, or to nothing', () => {
  const theirs = new Set(['src/components/FilterMenu.tsx', 'src/types.ts', 'src/hooks/index.ts', 'src/components/toolbar.css', 'src/lib/helper.ts', 'package.json']);
  const aliases = { baseUrl: null, paths: [{ prefix: '@/', suffix: '', targets: ['src/*'] }] };
  const from = 'src/components/Toolbar.tsx';
  assert.equal(resolveAmong(from, './FilterMenu', theirs, aliases), 'src/components/FilterMenu.tsx');
  assert.equal(resolveAmong(from, './FilterMenu.js', theirs, aliases), 'src/components/FilterMenu.tsx', 'a compiled name leads to its source');
  assert.equal(resolveAmong(from, '../types', theirs, aliases), 'src/types.ts');
  assert.equal(resolveAmong(from, '../hooks', theirs, aliases), 'src/hooks/index.ts');
  assert.equal(resolveAmong(from, './toolbar.css', theirs, aliases), 'src/components/toolbar.css');
  assert.equal(resolveAmong(from, '@/lib/helper', theirs, aliases), 'src/lib/helper.ts');
  assert.equal(resolveAmong(from, './Button', theirs, aliases), null, 'a file they did not change');
  assert.equal(resolveAmong(from, 'react', theirs, aliases), null, 'a package');
  assert.equal(resolveAmong(from, '../../../outside', theirs, aliases), null, 'never out of the repository');
});

test('files that go with a file by name are offered, not taken', () => {
  const theirs = ['src/Toolbar.tsx', 'src/Toolbar.test.tsx', 'src/Toolbar.css', 'src/__tests__/Toolbar.spec.tsx', 'src/ToolbarButton.tsx', 'lib/Toolbar.ts'];
  assert.deepEqual(siblingsOf('src/Toolbar.tsx', theirs).sort(), ['src/Toolbar.css', 'src/Toolbar.test.tsx', 'src/__tests__/Toolbar.spec.tsx']);
});

test('what a branch is built on travels with its presence, clamped', () => {
  const hash = snapshotHash('x');
  const clean = sanitizePresenceUpdate({
    branch: 'feat/a',
    what: '',
    lights: [],
    version: 1,
    builtOn: { clientId: 'client-bob-0001', user: 'bob\u0007', files: [{ path: 'src/a.ts', hash }, { path: 'src/b.ts', hash: 'not a hash' }, { path: '', hash }, 'junk'] },
  });
  assert.deepEqual(clean.builtOn, { clientId: 'client-bob-0001', user: 'bob', files: [{ path: 'src/a.ts', hash }] });
  const many = Array.from({ length: LIMITS.maxAdopted + 20 }, (_, i) => ({ path: `src/f${i}.ts`, hash }));
  assert.equal(sanitizePresenceUpdate({ lights: [], builtOn: { clientId: 'client-bob-0001', user: 'bob', files: many } }).builtOn.files.length, LIMITS.maxAdopted);
  // Nothing usable in it: it is as if it was not said.
  assert.equal('builtOn' in sanitizePresenceUpdate({ lights: [], builtOn: { clientId: 'x', user: 'bob', files: [{ path: 'a', hash }] } }), false);
  assert.equal('builtOn' in sanitizePresenceUpdate({ lights: [], builtOn: { clientId: 'client-bob-0001', user: 'bob', files: [] } }), false);
  assert.equal('builtOn' in sanitizePresenceUpdate({ lights: [] }), false);
  assert.equal(sanitizeCodeRequest({ id: 'request-0001', path: 'src/a.ts', want: 'adopt' }).want, 'adopt');
  assert.equal(sanitizeCodeRequest({ id: 'request-0001', path: 'src/a.ts', want: 'anything' }).want, 'text');
});

test('a stop names the way out only when building on their version is possible', () => {
  const NOW = 1_800_000_000_000;
  const bob = { clientId: 'client-bob', user: 'bob', branch: 'feat/b', what: '', online: true, code: true, updatedAt: NOW, version: 1, lights: [{ nodeId: 'a.ts', path: 'a.ts', kind: 'edit', areas: [], symbols: ['Toolbar'], touchedAt: NOW - 60_000 }] };
  const hits = hitsOn('a.ts', [bob], NOW);
  const forecasts = new Map([['client-bob', { before: 0, after: 1, theirs: ['  filters,'] }]]);
  const without = gateEdit(newSessionState(), 'a.ts', hits, NOW, ['Toolbar'], { forecasts, editKey: 'k' });
  assert.match(without.deny, /would not merge/);
  assert.doesNotMatch(without.deny, /coop adopt/);
  const withIt = gateEdit(newSessionState(), 'a.ts', hits, NOW, ['Toolbar'], { forecasts, editKey: 'k', adoptable: new Set(['client-bob']) });
  assert.match(withIt.deny, /no placement merges: build on their version instead\. coop adopt a\.ts --from bob puts their unmerged version of the file in your working tree/);
  assert.match(withIt.deny, /Your branch then contains that work of theirs and is merged after theirs: say so in your final answer\.\nIf this edit is still needed as it is, retry it/);
});
