// Unit tests for building on a teammate's unmerged work: what counts as "part
// of main by now", which files a file needs, and what travels about it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gateEdit, hitsOn, newSessionState } from '../packages/daemon/src/policy.ts';
import { LANDED, goNeeds, importSpecifiers, landedScore, landedWhole, putTwice, rustNeeds, siblingsOf, snapshotHash, typeNeeds } from '../packages/daemon/src/stack.ts';
import { resolveAmong } from '../packages/graph/src/resolve.ts';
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
  assert.equal(resolveAmong(from, '@/lib/helper', theirs, { ...aliases, nested: [['src/components', { baseUrl: null, paths: [] }]] }), null, 'the nearest tsconfig decides');
  assert.equal(resolveAmong(from, './Button', theirs, aliases), null, 'a file they did not change');
  assert.equal(resolveAmong(from, 'react', theirs, aliases), null, 'a package');
  assert.equal(resolveAmong(from, '../../../outside', theirs, aliases), null, 'never out of the repository');
});

test('a Python file leads to the files of theirs it imports, in every form an import takes', () => {
  const theirs = new Set(['app/format.py', 'app/util/__init__.py', 'app/util/text.py', 'shared/dates.py', 'src/lib/io.py', 'app/local.py', 'app/lazy.py', 'app/both.py', 'app/both/__init__.py', 'top.py', 'os/path.txt']);
  const needs = (source, from = 'app/page.py') => [...new Set(importSpecifiers(source, true).map((specifier) => resolveAmong(from, specifier, theirs, { baseUrl: null, paths: [] })))].filter(Boolean).sort();
  assert.deepEqual(needs('from .format import kind_label\n'), ['app/format.py']);
  assert.deepEqual(needs('import os, shared.dates as d\nimport local\n'), ['app/local.py', 'shared/dates.py'], 'from the root, or next to the script');
  assert.deepEqual(needs('from lib.io import *\r\n'), ['src/lib/io.py'], 'a src/ layout');
  assert.deepEqual(needs('from . import (  # ours (all)\n    other,\n    format as f,  # labels\n)\n'), ['app/format.py'], 'a module imported by name');
  assert.deepEqual(needs('from .util import text, slug\n'), ['app/util/__init__.py', 'app/util/text.py'], 'a name can come from either');
  assert.deepEqual(needs('from .. import top\nfrom ..format import x\n', 'app/util/text.py'), ['app/format.py']);
  assert.deepEqual(needs('from shared \\\n    import dates\ndef f():\n    from .lazy import g; import top\n'), ['app/lazy.py', 'shared/dates.py', 'top.py']);
  assert.deepEqual(needs('try: import top\nexcept ImportError: pass\n'), ['top.py']);
  assert.deepEqual(needs('from .both import x\n'), ['app/both/__init__.py'], 'a package hides the module of the same name');
  assert.deepEqual(needs('import os.path\nfrom ....outside import x\nfrom .gone import y\nlabel = "from .format"\n# import top\n'), []);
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
    builtOn: { clientId: 'client-bob-0001', user: 'bob\u0007', branch: ' feat/b\u0007', files: [{ path: 'src/a.ts', hash }, { path: 'src/b.ts', hash: 'not a hash' }, { path: '', hash }, 'junk'] },
  });
  assert.deepEqual(clean.builtOn, { clientId: 'client-bob-0001', user: 'bob', branch: 'feat/b', files: [{ path: 'src/a.ts', hash }] });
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
  // How the two collide is not known: the placement advice, and the way out in one line.
  const withIt = gateEdit(newSessionState(), 'a.ts', hits, NOW, ['Toolbar'], { forecasts, editKey: 'k', adoptable: new Set(['client-bob']) });
  assert.match(withIt.deny, /Rewrite the edit so that it leaves their lines alone/);
  assert.match(withIt.deny, /\nIf no placement can merge \(they rewrote, re-indented or took out the lines yours goes into\), build on their version: coop adopt --all --from bob, then make the edit inside their lines; `coop diff` still shows your change alone\.\nIf this edit is still needed as it is, retry it/);
});

test('#3: an edit that rewrites the lines a teammate rewrote is told to build on their version, at once and as the thing to do', () => {
  const NOW = 1_800_000_000_000;
  const bob = { clientId: 'client-bob', user: 'bob', branch: 'feat/b', what: 'Add search and filters', online: true, code: true, updatedAt: NOW, version: 1, lights: [{ nodeId: 'a.ts', path: 'a.ts', kind: 'edit', areas: [], symbols: ['Toolbar'], touchedAt: NOW - 60_000 }] };
  const hits = hitsOn('a.ts', [bob], NOW);
  const adoptable = new Set(['client-bob']);
  const forecast = (rewrite, before = 0) => new Map([['client-bob', { before, after: before + 1, theirs: ['  filters,'], rewrite }]]);
  const session = newSessionState();

  const first = gateEdit(session, 'a.ts', hits, NOW, ['Toolbar'], { forecasts: forecast('mine'), editKey: 'k1', adoptable }).deny;
  assert.match(first, /their task, in their words: "Add search and filters"/);
  assert.match(first, /\nBoth of you rewrite the same lines here, so no placement of this edit merges, and retrying it leaves a conflict that a person resolves by hand\. Build on their version instead, now, before you write more of this file:\n {4}coop adopt --all --from bob\n/);
  // What kept agents from doing it, in the recorded runs: whose turn it is, the user's review of the diff, the order of the merge.
  assert.match(first, /You are the one to do it: their lines are written and yours are not yet, so do not ask them to take yours instead\./);
  assert.match(first, /Your user still reviews your change alone: `coop diff` shows it without their work\./);
  assert.match(first, /their branch is merged first, and yours after it with `coop restack`\./);
  assert.match(first, /write this edit again inside their lines, without undoing theirs\./);
  // Going on without it is still possible, and said last, with what it costs.
  assert.match(first, /\nOnly if you cannot build on their version, retry this edit: it goes through, they are notified, and the conflict stays for merge time\.$/);
  assert.doesNotMatch(first, /Rewrite the edit so that it leaves their lines alone|If this edit is still needed as it is/);

  // The second time it is one line, and their task is not quoted again.
  const second = gateEdit(session, 'a.ts', hits, NOW, ['Toolbar'], { forecasts: forecast('mine'), editKey: 'k2', adoptable }).deny;
  assert.match(second, /\nSame lines again, and the same way out: coop adopt --all --from bob, then write this edit inside their lines\.\nOnly if you cannot/);
  assert.doesNotMatch(second, /their task|Both of you rewrite/);

  // That command takes nothing while the file conflicts already, so it is said what to undo, or whose version can be taken as it is (#408).
  const undo = / Before `coop adopt`, undo your change that conflicts here already, and make it again after it: else nothing is taken\.\nOnly if you cannot/;
  for (const told of [session, newSessionState()]) assert.match(gateEdit(told, 'a.ts', hits, NOW, ['Toolbar'], { forecasts: forecast('mine', 1), editKey: 'k3', adoptable }).deny, undo);
  const both = [bob, { ...bob, clientId: 'client-carol', user: 'carol' }];
  const forecasts = new Map([...forecast('mine', 1), ['client-carol', forecast('mine').get('client-bob')]]);
  const free = gateEdit(newSessionState(), 'a.ts', hitsOn('a.ts', both, NOW), NOW, ['Toolbar'], { forecasts, editKey: 'k', adoptable: new Set(forecasts.keys()) }).deny;
  assert.match(free, /\n {4}coop adopt --all --from carol\n/);
  assert.doesNotMatch(free, undo);
  // Of versions that can both be taken, the later one, wherever it is on the board (#451).
  const later = [bob, { ...both[1], lights: bob.lights.map((light) => ({ ...light, touchedAt: light.touchedAt + 1 })) }];
  const equal = new Map(later.map(({ clientId }) => [clientId, forecast('mine').get('client-bob')]));
  const latest = gateEdit(newSessionState(), 'a.ts', hitsOn('a.ts', later, NOW), NOW, ['Toolbar'], { forecasts: equal, editKey: 'k', adoptable: new Set(equal.keys()) }).deny;
  assert.match(latest, /\n- carol \([^]*\n- bob \([^]*\n {4}coop adopt --all --from carol\n/);

  // Two additions at the same place: moving one is all it takes. Nothing about building on anyone.
  const apart = gateEdit(newSessionState(), 'a.ts', hits, NOW, ['Settings'], { forecasts: forecast('apart'), editKey: 'k', adoptable }).deny;
  assert.match(apart, /Rewrite the edit so that it leaves their lines alone/);
  assert.doesNotMatch(apart, /coop adopt|coop diff/);

  // The same lines, and their version is not one to build on here: no advice about placing it, which would not help (#235).
  const stuck = gateEdit(newSessionState(), 'a.ts', hits, NOW, ['Toolbar'], { forecasts: forecast('mine'), editKey: 'k' }).deny;
  assert.match(stuck, /\nIt changes lines that they changed, or added next to: no placement of this edit merges, and their version is not one to build on here\. If your task needs it, go on with it, and name this place in your final answer\./);
  assert.match(stuck, /\nIf this edit is still needed as it is, retry it: it will go through and they will be notified\./);
  assert.doesNotMatch(stuck, /leaves their lines alone|at least one unchanged line apart|coop adopt/);

  // An import line both changed: an import of one's own, on its own line, merges.
  const imports = gateEdit(newSessionState(), 'a.ts', hits, NOW, ['(top level)'], { forecasts: forecast('mine'), editKey: 'k', adoptable }).deny;
  assert.match(imports, /Rewrite the edit so that it leaves their lines alone/);
  assert.match(imports, /If no placement can merge/);

  // An addition into lines they rewrote: a placement may do, once, also with another conflict open in the file (#425). Stopped there again, it will not.
  const into = newSessionState();
  assert.match(gateEdit(into, 'a.ts', hits, NOW, ['Toolbar'], { forecasts: forecast('theirs'), editKey: 'k1', adoptable }).deny, /Rewrite the edit[\s\S]*If no placement can merge/);
  assert.match(gateEdit(into, 'a.ts', hits, NOW, ['Toolbar'], { forecasts: forecast('theirs'), editKey: 'k2', adoptable }).deny, /Both of you rewrite the same lines here/);
  assert.match(gateEdit(newSessionState(), 'a.ts', hits, NOW, ['Toolbar'], { forecasts: forecast('theirs', 1), editKey: 'k', adoptable }).deny, /Rewrite the edit[\s\S]*If no placement can merge[^\n]* Before `coop adopt`, undo your change/);

  // One that merges a line away is only asked to move, and is no first stop for an addition into lines of theirs (#425).
  const near = newSessionState();
  for (const kind of ['beside', 'beside', 'theirs']) assert.match(gateEdit(near, 'a.ts', hits, NOW, ['Toolbar'], { forecasts: forecast(kind), editKey: `k${near.seen.size}`, adoptable }).deny, /Rewrite the edit[\s\S]*If no placement can merge/);

  // The same where their version cannot be taken: the second stop says that no placement merges, and to go on (#425).
  const alone = newSessionState();
  assert.match(gateEdit(alone, 'a.ts', hits, NOW, ['Toolbar'], { forecasts: forecast('theirs', 1), editKey: 'k1' }).deny, /Rewrite the edit/);
  // Of that place alone: the first stop at other lines of theirs in the same file asks for another placement again.
  const elsewhere = new Map([['client-bob', { ...forecast('theirs', 1).get('client-bob'), theirs: ['  sorting,'] }]]);
  assert.match(gateEdit(alone, 'a.ts', hits, NOW, ['Toolbar'], { forecasts: elsewhere, editKey: 'k3' }).deny, /Rewrite the edit/);
  assert.match(gateEdit(alone, 'a.ts', hits, NOW, ['Toolbar'], { forecasts: forecast('theirs', 1), editKey: 'k2' }).deny, /no placement of this edit merges, and their version is not one to build on here/);

  // Where their version cannot be taken, the command is not named.
  assert.doesNotMatch(gateEdit(newSessionState(), 'a.ts', hits, NOW, ['Toolbar'], { forecasts: forecast('mine'), editKey: 'k' }).deny, /coop adopt|coop diff/);
});

test('a stop on a measured conflict names the others it counts as told too (#218)', () => {
  const NOW = 1_800_000_000_000;
  const person = (user, code) => ({ clientId: `client-${user}`, user, branch: `feat/${user}`, what: '', online: true, code, updatedAt: NOW, version: 1, lights: [{ nodeId: 'a.ts', path: 'a.ts', kind: 'edit', areas: [], symbols: ['Toolbar'], touchedAt: NOW - 60_000 }] });
  const stop = (session, people, forecast, options = {}) =>
    gateEdit(session, 'a.ts', hitsOn('a.ts', people, NOW), NOW, ['Toolbar'], { forecasts: new Map([['client-bob', { before: 0, after: 1, theirs: ['  filters,'], ...forecast }]]), editKey: 'k', ...options });
  const [bob, carol] = [person('bob', true), person('carol', false)];
  for (const forecast of [{}, { gone: true }, { deletes: true }, { rewrite: 'mine' }]) {
    const session = newSessionState();
    const { deny } = stop(session, [bob, carol], forecast, { adoptable: new Set(['client-bob']) });
    assert.match(deny, /\nAlso changing this file: carol \(branch feat\/carol, edited 1 min ago\); changing: `Toolbar`\.$/, JSON.stringify(forecast));
    assert.equal(deny.match(/Also changing/g).length, 1);
    assert.deepEqual(stop(session, [bob, carol], forecast).overlapWith, ['client-bob', 'client-carol'], 'both are told that she goes on');
    assert.doesNotMatch(stop(newSessionState(), [bob], forecast).deny, /Also changing/);
  }
  const crowd = [bob, ...['c', 'd', 'e', 'f', 'g'].map((name) => person(name, false))];
  assert.match(stop(newSessionState(), crowd, {}).deny, /(\nAlso changing this file: [cdefg] \(.*){3}\nAlso changing this file: 2 more teammates\.$/);
});

test('what a Go file needs: by the names it uses, of its own package and of those it imports (#114)', () => {
  const light = (path, ...symbols) => ({ path, kind: 'edit', ...(symbols.length ? { symbols } : {}) });
  const lights = [light('app/page.go', 'Page'), light('app/old.go', 'title', '(top level)'), light('app/other.go', 'Other.Close'), light('app/page_test.go', 'title'), light('stock/find.go', 'Ledger.Find'), light('stock/sum.go', 'sum'), light('stock/old_version.go'), light('hooks/init.go', 'init'), light('far/find.go', 'Find'), light('app/page.ts', 'title')];
  const needs = (path, text) => goNeeds(path, text, lights, { baseUrl: null, paths: [], modules: [{ dir: '.', sees: [['example.com/shed', '.']] }] });
  assert.deepEqual(needs('app/page.go', 'package app\r\n\r\nimport (\r\n\t"fmt"\r\n\ts "example.com/shed/stock" // ours\r\n\t_ "example.com/shed/hooks"\r\n)\r\n\r\nfunc title() { s.New().Find() }\r\n'), ['app/old.go', 'stock/find.go', 'stock/old_version.go', 'hooks/init.go'], 'where a declaration came from too: two of it do not build');
  assert.deepEqual(needs('app/page_test.go', 'package app\n\nimport "example.com/shed/far"\n\nvar x = far.Find(Page{})\n'), ['app/page.go', 'far/find.go']);
  assert.deepEqual(needs('app/page.go', 'package app\n'), []);
});

test('what a Java, a C# or a Rust file needs of what someone changed (#140)', () => {
  const light = (path, ...symbols) => ({ path, kind: 'edit', ...(symbols.length ? { symbols } : {}) });
  const java = ['a/src/shed/stock/Ledger.java', 'a/src/shed/stock/Level.java', 'b/src/shed/far/Ledger.java', 'b/src/shed/desk/Clerk.java', 'b/src/shed/kit/Kit.java', 'b/src/shed/desk/Clerk.cs'].map((path) => light(path));
  assert.deepEqual(typeNeeds('b/src/shed/desk/Desk.java', 'package shed.desk;\nimport shed.stock.Ledger;\nimport static shed.kit.Kit.open;\nimport java.util.*;\nclass Desk { Clerk clerk; Ledger ledger; }\n', java), ['a/src/shed/stock/Ledger.java', 'b/src/shed/desk/Clerk.java', 'b/src/shed/kit/Kit.java']);
  const sharp = [light('Stock/Ledger.cs', 'Ledger.Find'), light('Stock/Ledger.Text.cs', 'Ledger.Name'), light('Stock/Types.cs', 'Level', 'Size'), light('Stock/Other.cs', 'Other'), light('Stock/Shelf.cs')];
  assert.deepEqual(typeNeeds('Desk.cs', 'class Desk { Ledger ledger; Size size; Shelf shelf; }', sharp), ['Stock/Ledger.cs', 'Stock/Ledger.Text.cs', 'Stock/Types.cs', 'Stock/Shelf.cs']);

  const files = new Set(['src/lib.rs', 'src/store.rs', 'src/store/item.rs', 'src/store/new.rs', 'src/desk/mod.rs', 'src/far.rs', 'src/kit.rs']);
  const needs = (path, text, added = false) => rustNeeds(path, text, files, { baseUrl: null, paths: [] }, added).sort();
  assert.deepEqual(needs('src/desk/mod.rs', 'use crate::{store::{self, item::{Item, Kind}}, far}; // crate::kit\nfn f() { Item { a: 1 }; if a { b } }\n'), ['src/far.rs', 'src/store.rs', 'src/store/item.rs']);
  assert.deepEqual(needs('src/store.rs', 'mod item;\nfn f() -> crate::Loan { super::kit::Kit::open::<u32>() }\n'), ['src/kit.rs', 'src/lib.rs', 'src/store/item.rs']);
  assert.deepEqual(needs('src/store/new.rs', 'pub struct New;\n'), []);
  assert.deepEqual(needs('src/store/new.rs', 'pub struct New;\n', true), ['src/store.rs'], 'a new file is part of the crate by the module that names it');
});

test('what a merge puts in twice: half of a block is here already, and the line that opens it can be anybody\'s (#263)', () => {
  const twice = (here, adds) => putTwice('main()\n', `main()\n${adds}`, `main()\n${adds}${here}`, `@@ -0,0 +1 @@\n${adds.replace(/^/gm, '+')}`);
  const first = text('function first() {', '  open()', '  read()', '  close()', '}', '');
  assert.equal(twice(first, first), true);
  assert.equal(twice(first.replace('read()', 'readAll()'), first), true, 'a line rewritten since');
  assert.equal(twice(first + text('check()', ''), text('check()', '')), false, 'a line alone');
  // Two lines whose copy is somewhere else (#417).
  const pair = text('const WIDTH = 80', 'const HEIGHT = 24');
  assert.equal(twice(text('other()') + pair, pair), true);
  assert.equal(twice(text('other()') + pair + text('other()') + pair, pair), false, 'one side had it more than once: a common pair');
  assert.equal(twice(text('other()', 'const WIDTH = 80', 'const DEPTH = 2'), pair), false, 'one of the two only');
  assert.equal(twice(text('other()', 'check()', 'main()'), text('check()', 'main()')), false, 'one of the two was there before');
  // Two people add different code that opens alike.
  assert.equal(twice(text('beforeEach(() => {', '  seed()', '  login()', '  open()', '})', ''), text('beforeEach(() => {', '  freeze()', '  empty()', '  stop()', '})', '')), false);
  assert.equal(twice(text('@Test', '@Tag("slow")', 'void opens() {', '  open();', '  check();', '}', ''), text('@Test', '@Tag("slow")', 'void closes() {', '  close();', '  count();', '}', '')), false);
  assert.equal(twice(text('.toolbar {', '  display: flex;', '  gap: 4px;', '  height: 40px;', '}', ''), text('.sidebar {', '  display: flex;', '  width: 200px;', '  order: 2;', '}', '')), false);
  // Hers has the first, which a teammate brought to main too. The one that a third person made of it there is not in it twice.
  const second = first.replace('first', 'second').replace('read()', 'write()');
  assert.equal(putTwice('main()\n', `main()\n${second}${first}`, `main()\n${second}${first}`, `@@ -1,0 +2,6 @@\n${second.replace(/^/gm, '+')}`), false);
  // The bracket that closes both is nobody's.
  assert.equal(twice(text('"open": {', '  "type": "object",', '  "required": ["id"],', '  "size": 1', '},'), text('"save": {', '  "type": "object",', '  "required": ["id"],', '  "path": "x",', '  "keep": true', '},')), false);
});

test('which of a teammate\'s commits is on main as it was: the base of what they wrote after it, or none when that cannot be told (#277)', async () => {
  const unit = (name) => text(`function ${name}() {`, `  open${name}()`, `  close${name}()`, '}', '');
  const file = (...names) => names.map(unit).join('');
  const steps = (...main) => main.slice(1).map((after, i) => ({ before: main[i], after }));
  const old = file('A', 'B', 'C', 'D');
  const [one, two] = [file('A', 'New', 'B', 'C', 'D'), file('A', 'New', 'More', 'B', 'C', 'D')];
  const his = file('A', 'New', 'More', 'Last', 'B', 'C', 'D');
  const others = (version) => version.replace('closeD()', 'closeAll()');
  const base = async (main, own, version = his) => (await landedWhole(main[0], main.at(-1), version, own.map((after) => ({ after })), steps(...main)))?.after ?? null;
  assert.equal(await base([old, one], [one, two]), one);
  assert.equal(await base([old, others(old), others(one), others(two)], [one, two, his]), two, 'rebased, on the main of somebody else');
  const reviewed = one.replace('closeNew()', 'shut()');
  assert.equal(await base([old, reviewed], [one]), null, 'changed in review');
  assert.equal(await base([old, one, reviewed], [one]), null, 'changed on main since');
  assert.equal(await base([old, one, file('A', 'New', 'More', 'B', 'D')], [one]), null, 'some of what came after it is there');
  assert.equal(await base([old, one], [one], file('A', 'B', 'Last', 'C', 'D')), null, 'the version has nothing of it');
  assert.equal(await base([null, one], [one]), one, 'a new file');
});
