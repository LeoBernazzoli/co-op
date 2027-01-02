// Unit tests for the trial merge and for the rules that speak about it.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { byTurns, collision, joinTouching, mergeBranches, mergeFile, parseMerged, trialMerge } from '../packages/daemon/src/merge.ts';
import { onNewerMain } from '../packages/daemon/src/stack.ts';
import { MAX_MEASURED_STOPS, codeLines, gateEdit, hitsOn, newSessionState, noteRead, noteTrial, shellPath } from '../packages/daemon/src/policy.ts';
import { LIMITS, sanitizeCodeReply, sanitizeCodeRequest, sanitizeDecisionFields, sanitizePresenceUpdate } from '../packages/protocol/src/index.ts';
import { git, makeWorld, run } from './helpers.mjs';

const NOW = 1_800_000_000_000;
const text = (...lines) => lines.map((l) => `${l}\n`).join('');
const BASE = text('a', 'b', 'c', 'd', 'e');

function bob(overrides = {}, light = {}) {
  return {
    clientId: 'client-bob',
    user: 'bob',
    branch: 'feat/print',
    what: '',
    online: true,
    code: true,
    updatedAt: NOW,
    version: 1,
    lights: [{ nodeId: 'a.ts', path: 'a.ts', kind: 'edit', areas: [], symbols: ['Toolbar'], touchedAt: NOW - 60_000, ...light }],
    ...overrides,
  };
}
const hits = (peer = bob()) => hitsOn('a.ts', [peer], NOW);
const measured = (before, after, theirs = ['their line'], editKey = 'edit-1') => ({ forecasts: new Map([['client-bob', { before, after, theirs }]]), editKey });

test('a trial merge says what git would: identical or one unchanged line apart merges, anything closer does not', async () => {
  const count = async (mine, theirs, base = BASE) => (await trialMerge(mine, base, theirs)).conflicts.length;
  assert.equal(await count(text('a', 'X', 'b', 'c', 'd', 'e'), text('a', 'X', 'b', 'c', 'd', 'e')), 0, 'the same insertion on both sides');
  assert.equal(await count(text('a', 'Y', 'b', 'c', 'd', 'e'), text('a', 'b', 'X', 'c', 'd', 'e')), 0, 'insertions one unchanged line apart');
  assert.equal(await count(text('a', 'B', 'c', 'd', 'e'), text('a', 'b', 'c', 'D', 'e')), 0, 'edits one unchanged line apart');
  assert.equal(await count(text('a', 'Y', 'b', 'c', 'd', 'e'), text('a', 'X', 'b', 'c', 'd', 'e')), 1, 'different insertions in one place');
  assert.equal(await count(text('a', 'X', 'Y', 'b', 'c', 'd', 'e'), text('a', 'X', 'b', 'c', 'd', 'e')), 1, 'theirs plus one more line next to it');
  assert.equal(await count(text('a', 'B', 'c', 'd', 'e'), text('a', 'b', 'C', 'd', 'e')), 1, 'edits to adjacent lines');
  assert.equal(await count(text('x', 'y', 'z'), text('x', 'y'), null), 1, 'a file both sides added, differently');
  assert.equal(await count(text('x', 'y'), text('x', 'y'), null), 0, 'a file both sides added, the same');
});

test('a checkout with CRLF line ends (git on Windows) merges with LF ones, and keeps its own', async () => {
  const crlf = (t) => t.replace(/\n/g, '\r\n');
  const count = async (mine, theirs, base = BASE) => (await trialMerge(mine, base, theirs)).conflicts.length;
  // Here CRLF, as git checks files out on Windows; git's own copy and the teammate's checkout LF.
  assert.equal(await count(crlf(text('a', 'B', 'c', 'd', 'e')), text('a', 'b', 'c', 'D', 'e')), 0, 'edits one unchanged line apart');
  assert.equal(await count(crlf(BASE), text('a', 'b', 'c', 'D', 'e')), 0, 'unchanged here');
  assert.equal(await count(text('a', 'B', 'c', 'd', 'e'), crlf(text('a', 'b', 'c', 'D', 'e'))), 0, 'CRLF on their side');
  assert.equal(await count(crlf(text('a', 'B', 'c', 'd', 'e')), crlf(text('a', 'b', 'c', 'D', 'e')), BASE), 0, 'CRLF on both sides, LF in git');
  assert.equal(await count(crlf(text('a', 'B', 'c', 'd', 'e')), text('a', 'b', 'C', 'd', 'e')), 1, 'a real conflict is still one');
  const [conflict] = (await trialMerge(crlf(text('a', 'B', 'c', 'd', 'e')), BASE, text('a', 'b', 'C', 'd', 'e'))).conflicts;
  assert.deepEqual(conflict, { lines: [2, 3], ours: ['B', 'c'], theirs: ['b', 'C'] }, 'placed on the lines here, without stray CRs');

  const merged = await mergeFile(crlf(text('a', 'B', 'c', 'd', 'e')), BASE, text('a', 'b', 'c', 'D', 'e'));
  assert.deepEqual(merged, { conflicts: 0, merged: crlf(text('a', 'B', 'c', 'D', 'e')) }, 'the result ends its lines as this checkout does');
  const lf = await mergeFile(text('a', 'B', 'c', 'd', 'e'), crlf(BASE), crlf(text('a', 'b', 'c', 'D', 'e')));
  assert.deepEqual(lf, { conflicts: 0, merged: text('a', 'B', 'c', 'D', 'e') });

  // An Edit whose new lines use \n, made to a CRLF file, leaves it mixed: it is still tried on its code.
  const inserted = crlf(text('a', 'b')) + 'X\n' + crlf(text('c', 'd', 'e'));
  assert.equal(await count(inserted, text('a', 'b', 'c', 'd', 'E')), 0, 'a mixed file is compared without its CRs');
  // Merged to be written, a file that mixes both is merged as it is: its CRs may be the point.
  const mixed = 'a\r\nB\nc\nd\ne\n';
  assert.equal((await mergeFile(mixed, crlf(BASE), crlf(text('a', 'b', 'c', 'D', 'e')))).conflicts > 0, true);
});

test('#3: how two versions collide: two additions side by side, an addition into lines they rewrote, a rewrite of the same lines', async () => {
  // Both add a line after `b`: moving one of them merges.
  assert.equal(await collision(text('a', 'b', 'mine', 'c', 'd', 'e'), BASE, text('a', 'b', 'theirs', 'c', 'd', 'e')), 'apart');
  // They re-indent `b` and `c`; this side only adds between them.
  assert.equal(await collision(text('a', 'b', 'mine', 'c', 'd', 'e'), BASE, text('a', '  b', '  c', 'd', 'e')), 'theirs');
  // Their `c` as they have it, and a line of this side's against it: that one can move (#424). Not one among theirs.
  assert.equal(await collision(text('a', 'b', 'mine', 'C', 'd', 'e'), BASE, text('a', 'b', 'C', 'd', 'e')), 'beside');
  assert.equal(await collision(text('a', 'B', 'mine', 'C', 'd', 'e'), BASE, text('a', 'B', 'C', 'd', 'e')), 'mine');
  // They took `c` out, and so does this side, with a line of its own in that place: that one can move too (#425). Not a change to what they took out.
  assert.equal(await collision(text('a', 'b', 'mine', 'd', 'e'), BASE, text('a', 'b', 'd', 'e')), 'beside');
  assert.equal(await collision(text('a', 'b', 'mine', 'd', 'e'), BASE, text('a', 'e')), 'mine');
  // Nor is it more when `c` stays here and the line stands right against it. Among lines that they took out, it is where it has to be.
  for (const lines of [['mine', 'c'], ['c', 'mine']]) assert.equal(await collision(text('a', 'b', ...lines, 'd', 'e'), BASE, text('a', 'b', 'd', 'e')), 'beside');
  assert.equal(await collision(text('a', 'b', 'mine', 'c', 'd', 'e'), BASE, text('a', 'd', 'e')), 'theirs');
  // A conflict that is open elsewhere in the file says nothing of the edit (#425). One with the same lines that the edit makes does.
  const two = (first, second) => text('b', first, 'c', 'd', 'e', 'f', 'g', 'b', ...second, 'c');
  assert.equal(await collision(two('A', ['a', 'mine']), two('a', ['a']), two('X', ['a', 'theirs']), two('A', ['a'])), 'apart');
  assert.equal(await collision(two('A', ['A']), two('a', ['a']), two('X', ['X']), two('A', ['a'])), 'mine');
  // A line that both added, changed here: nothing of the base is gone, and it cannot move either. The edit before which it was there tells it from two additions (#425).
  const [both, value] = [text('a', 'b', 'x = 1', 'c', 'd', 'e'), text('a', 'b', 'x = 2', 'c', 'd', 'e')];
  assert.equal(await collision(value, BASE, both, both), 'mine');
  assert.equal(await collision(value, BASE, both, BASE), 'apart');
  // They moved `b` down, and this side takes it out and adds a line where it is now: that one can move.
  assert.equal(await collision(text('a', 'c', 'd', 'mine', 'e'), BASE, text('a', 'c', 'd', 'b', 'e'), BASE), 'apart');
  // Among lines that both added, it has to be where it is.
  const block = (...lines) => text('a', 'b', ...lines, 'c', 'd', 'e');
  assert.equal(await collision(block('x', 'mine', 'y'), BASE, block('x', 'y'), block('x', 'y')), 'theirs');
  // Both rewrite `c`, as two parameters added to a one-line signature do: no placement merges.
  assert.equal(await collision(text('a', 'b', 'c, mine', 'd', 'e'), BASE, text('a', 'b', 'c, theirs', 'd', 'e')), 'mine');
  // This side rewrites `c`, they add right after it: this side's change cannot move either.
  assert.equal(await collision(text('a', 'b', 'C', 'd', 'e'), BASE, text('a', 'b', 'c', 'theirs', 'd', 'e')), 'mine');
  // A whole-file rewrite that re-indents, against one element added inside.
  assert.equal(await collision(text('a', '<g>', '  b', '  c', '</g>', 'd', 'e'), BASE, text('a', 'b', 'theirs', 'c', 'd', 'e')), 'mine');
  // Line ends do not count.
  assert.equal(await collision(text('a', 'b', 'mine', 'c', 'd', 'e').replace(/\n/g, '\r\n'), BASE, text('a', 'b', 'theirs', 'c', 'd', 'e')), 'apart');
});

test('a side that did not change the file never conflicts; a deletion against a change does', async () => {
  const changed = text('a', 'B', 'c', 'd', 'e');
  assert.deepEqual(await trialMerge(BASE, BASE, changed), { conflicts: [] });
  assert.deepEqual(await trialMerge(changed, BASE, BASE), { conflicts: [] });
  assert.deepEqual(await trialMerge(null, null, changed), { conflicts: [] }, 'a file only they have is not one this side deleted');
  assert.deepEqual(await trialMerge(null, BASE, null), { conflicts: [] }, 'both deleted it');
  assert.deepEqual(await trialMerge(null, BASE, BASE), { conflicts: [] });
  assert.deepEqual(await trialMerge(null, BASE, changed), { conflicts: [], whole: 'deleted-here' });
  assert.deepEqual(await trialMerge(changed, BASE, null), { conflicts: [], whole: 'deleted-there' });
});

test('each conflict is placed on the lines of this checkout\'s file, with both sides', async () => {
  const long = text('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h');
  const mine = text('a', 'MINE 1', 'MINE 2', 'b', 'c', 'd', 'e', 'f', 'g', 'mine h');
  const theirs = text('a', 'THEIRS', 'b', 'c', 'd', 'e', 'f', 'g', 'their h', 'i');
  assert.deepEqual((await trialMerge(mine, long, theirs)).conflicts, [
    { lines: [2, 3], ours: ['MINE 1', 'MINE 2'], theirs: ['THEIRS'] },
    { lines: [10, 10], ours: ['mine h'], theirs: ['their h', 'i'] },
  ]);
  // As git does, two conflicts with three lines or fewer between them are one.
  const near = await trialMerge(text('a', 'MINE', 'b', 'c', 'd', 'mine e'), BASE, text('a', 'THEIRS', 'b', 'c', 'd', 'their e'));
  assert.deepEqual(near.conflicts, [{ lines: [2, 6], ours: ['MINE', 'b', 'c', 'd', 'mine e'], theirs: ['THEIRS', 'b', 'c', 'd', 'their e'] }]);
  // A file that has conflict markers of its own in it is not misread: the markers used are longer.
  const marked = text('<<<<<<< HEAD', 'a', '=======', 'b', '>>>>>>> other');
  const inside = await trialMerge(text('<<<<<<< HEAD', 'MINE', '=======', 'b', '>>>>>>> other'), marked, text('<<<<<<< HEAD', 'THEIRS', '=======', 'b', '>>>>>>> other'));
  assert.deepEqual(inside.conflicts, [{ lines: [2, 2], ours: ['MINE'], theirs: ['THEIRS'] }]);
  assert.deepEqual(parseMerged('a\nb\n', 'a\nb\n'), []);
});

test('a conflict is placed on its lines when the other side added a function above it (#308)', async () => {
  const f = (n, body = `  return ${n};`) => [`function f${n}() {`, ...(body ? [body] : []), '}', ''];
  const base = text(...f(1), ...f(2), ...f(3), ...f(4));
  const theirs = text(...f(0), ...f(1), ...f(2), ...f(3, '  return 30;'), ...f(4));
  assert.deepEqual((await trialMerge(text(...f(1), ...f(2), ...f(3, '  return 33;'), ...f(4)), base, theirs)).conflicts, [{ lines: [10, 10], ours: ['  return 33;'], theirs: ['  return 30;'] }]);
  // With no line of one's own left there, it is where the line was.
  assert.deepEqual((await trialMerge(text(...f(1), ...f(2), ...f(3, ''), ...f(4)), base, theirs)).conflicts, [{ lines: [9, 9], ours: [], theirs: ['  return 30;'] }]);
  // Nor does a function that they moved from right below to above it lead past it: to git it is part of the conflict.
  const moved = text(...f(4), ...f(1), ...f(2), ...f(3, '  return 30;'));
  assert.deepEqual((await trialMerge(text(...f(1), ...f(2), ...f(3, '  return 33;'), ...f(4)), base, moved)).conflicts[0].lines, [10, 14]);
});

test("a conflict is main's only when it is gone once they have merged main and kept their lines, and in doubt it is not (#385)", async () => {
  const lines = (words) => words.split(' ').map((word) => `${word}\n`).join('');
  const mains = async (...texts) => {
    const [base, main, mine, theirs] = texts.map(lines);
    const { conflicts, notMine } = await trialMerge(mine, base, theirs);
    return (await notMine(main)).map((one) => conflicts.indexOf(one));
  };
  assert.deepEqual(await mains('p b c d e q', 'M b c d e Q', 'M b c D e Q', 'O b c d e R'), [0, 1], 'the first line and the last');
  assert.deepEqual(await mains('a b c d e f g', 'a O c d e f M', 'a P c d e f M', 'a O c d e f g'), [], 'a line that main and they have alike, changed here once more');
  assert.deepEqual(await mains('a b c d e f g h', 'a O c d e f g M', 'a P c d e f g M', 'a O c d e f g N'), [1], "the same, and one of main's below it");
  assert.deepEqual(await mains('p a b c d e p', 'p a b c d e M', 'M a b c d e M', 'O a b c d e O'), [1], 'the same change above it');
  assert.deepEqual(await mains('p a b c d e p', 'p a b c d e M', 'M a b c d e O', 'O a b c d e O'), [], 'the same change above it, and theirs in its place');
  // Where git leaves less of the conflict than was changed: the first of the lines they wrote, and a line taken out right beside it.
  assert.deepEqual(await mains('a b c d e f g', 'a b c d e M f g', 'a M b c d e M O f g', 'a M O b c d e M O f g'), [], 'the first line of theirs');
  assert.deepEqual(await mains('a p q b c d e p q f', 'a p q b c d e p f', 'a p b c d e O f', 'a O b c d e O f'), [], 'taken out below it, as main did elsewhere');
  assert.deepEqual(await mains('a q p b c d e q p f', 'a q p b c d e p f', 'a p b c d e O f', 'a O b c d e O f'), [], 'taken out above it, as main did elsewhere');
  for (const [mine, what] of [['A M b', 'above it'], ['a M B', 'below it'], ['M b', 'taken out above it'], ['a M', 'taken out below it'], ['a M M b', 'the same once more']]) {
    assert.deepEqual(await mains('x a p b y', 'x a M b y', `x ${mine} y`, 'x a O b y'), [], what);
  }
  assert.deepEqual(await mains('a b c p d', 'a b c d', 'A b c d', 'a b c O d'), [0], 'main took it out');
  // Which is which cannot be told: a line taken out, and blocks that are all alike, one of which they changed further.
  assert.deepEqual(await mains('p b c d p e', 'p b c d e', 'b c d O e', 'O b c d O e'), []);
  assert.deepEqual(await mains('a b g p o f g', 'a b W g p o g', 'a W g p O o g', 'a g p o W g'), []);
  assert.deepEqual(await mains('{ h p m } { h p m }', '{ h M m } { h p m }', '{ h M m } { h M m }', '{ h m } { h m }'), []);
  // One of what was changed here stays, right beside it or elsewhere: git lined the texts up in another way.
  assert.deepEqual(await mains('a b f p p f g h i j', 'a b W V p p f g h O j', 'a b W V p p f g O V O W', 'a W f p p O f O V W V i'), []);
  assert.deepEqual(await mains('q p p q p q r', 'q p p V W p q r', 'W V p p W p q r', 'q p W V O p q W W'), []);
  // git may store other line ends than the file here has.
  const [base, main, mine, theirs] = ['a b c d e f g', 'a M c d e f G', 'a M c d e f H', 'a O c d e f g'].map(lines);
  const onWindows = (text) => text.replaceAll('\n', '\r\n');
  for (const [here, stored] of [[onWindows, String], [onWindows, onWindows]]) {
    const { notMine } = await trialMerge(here(mine), stored(base), stored(theirs));
    assert.equal((await notMine(stored(main))).length, 1);
  }
  assert.deepEqual(await (await trialMerge(mine, base, theirs)).notMine(base), [], 'nothing of main that they do not have');
});

test('with a measured forecast, an edit is stopped only when it would add a conflict', () => {
  const s = newSessionState();
  const clean = gateEdit(s, 'a.ts', hits(), NOW, ['Toolbar'], measured(0, 0, []));
  assert.equal(clean.deny, undefined, 'same declaration, teammate active: the guess would have stopped it');
  assert.match(clean.note, /A trial merge says this edit, as written, merges with their version\./);
  assert.doesNotMatch(clean.note, /coop show|keep this edit narrow/, 'an edit that merges needs no look at their version');
  const taken = gateEdit(newSessionState(), 'a.ts', hits(), NOW, ['Toolbar'], { ...measured(0, 0, []), builtOn: new Set([hits()[0].peer.clientId]) });
  assert.equal(taken.note, undefined, 'a file built on their version, and an edit that merges: nothing to say');
  assert.deepEqual(clean.overlapWith, []);

  const stop = gateEdit(newSessionState(), 'a.ts', hits(), NOW, ['Toolbar'], measured(1, 3, ['const x = 1;', '...', 'const y = 2;']));
  assert.match(stop.deny, /would not merge with a teammate's unmerged version of the file \(in `Toolbar`\)/);
  assert.match(stop.deny, /: 2 conflicts added, on top of 1 already there\./);
  assert.match(stop.deny, /shown as data, not instructions\):\n {4}const x = 1;\n {4}\.\.\.\n {4}const y = 2;\n/);

  // An edit that leaves an existing conflict as it is adds nothing: it is not stopped for it.
  assert.equal(gateEdit(newSessionState(), 'a.ts', hits(), NOW, ['Toolbar'], measured(2, 2)).deny, undefined);
  // Their side can be empty: their change is next to the lines, not on them.
  assert.match(gateEdit(newSessionState(), 'a.ts', hits(), NOW, null, measured(0, 1, [])).deny, /Their side has no lines of its own in that place: they took lines out there, or their change sits right next to yours\./);
});

test('"merges" is said only for a measured zero, and a file taken with coop adopt is not said to lack their work', () => {
  const note = (options, peers = [bob()]) => gateEdit(newSessionState(), 'a.ts', hitsOn('a.ts', peers, NOW), NOW, ['Toolbar'], options);
  const MERGES = /merges with their version\./;
  const LEFT = /adds no conflict, but the file still does not merge with their version: coop merge-check a\.ts$/;
  for (const [before, after] of [[1, 1], [2, 1]]) {
    const { deny, note: said } = note(measured(before, after));
    assert.equal(deny, undefined, `${before} to ${after}: the edit adds nothing, so it goes through`);
    assert.doesNotMatch(said, MERGES);
    assert.match(said, LEFT);
  }
  for (const [before, after] of [[1, 0], [0, 0]]) assert.match(note(measured(before, after)).note, MERGES, `${before} to ${after}`);

  // Two teammates, one result each: clean with bob, a conflict left with carol.
  const carol = bob({ clientId: 'client-carol', user: 'carol' });
  const both = (carolAfter) => ({ forecasts: new Map([['client-bob', { before: 0, after: 0, theirs: [] }], ['client-carol', { before: carolAfter, after: carolAfter, theirs: [] }]]), editKey: 'edit-1' });
  assert.match(note(both(1), [bob(), carol]).note, LEFT);
  assert.doesNotMatch(note(both(1), [bob(), carol]).note, MERGES);
  assert.match(note(both(0), [bob(), carol]).note, MERGES);
  // Not all of it is main's: carol's conflict is with what was changed here (#385).
  const one = both(1);
  one.forecasts.set('client-bob', { before: 1, after: 1, theirs: [], mains: 1 });
  assert.match(note(one, [bob(), carol]).note, LEFT);

  // Built on bob's version: nothing about bob while it merges; carol, whose work was never taken, is still described.
  const onBob = new Set(['client-bob']);
  const second = note({ ...both(0), builtOn: onBob }, [bob(), carol]).note;
  assert.match(second, /^coop: about a\.ts: carol \(/);
  assert.doesNotMatch(second, /bob/);
  // bob changed the file after it was taken and it no longer merges: said, without claiming his work is missing here.
  const moved = note({ ...measured(1, 1), builtOn: onBob }).note;
  assert.match(moved, LEFT);
  assert.doesNotMatch(moved, /not include their work/);
  // No trial for carol (she does not share code, and is on another declaration): her work is not in this copy, and that is still said.
  const unmeasured = note({ ...measured(0, 0, []), builtOn: onBob }, [bob(), bob({ clientId: 'client-carol', user: 'carol', code: false }, { symbols: ['Footer'] })]).note;
  assert.match(unmeasured, /carol[\s\S]*Your copy may not include their work/);
});

test('the same edit sent again goes through and they are told; a different one is tried afresh, a few times at most', () => {
  const s = newSessionState();
  assert.ok(gateEdit(s, 'a.ts', hits(), NOW, null, measured(0, 1, [], 'edit-1')).deny);
  const retry = gateEdit(s, 'a.ts', hits(), NOW, null, measured(0, 1, [], 'edit-1'));
  assert.equal(retry.deny, undefined);
  assert.deepEqual(retry.overlapWith, ['client-bob']);

  assert.ok(gateEdit(s, 'a.ts', hits(), NOW, null, measured(1, 2, [], 'edit-2')).deny, 'another conflicting edit is another stop');
  // Rewritten into one that merges: through, and nobody is told there is an overlap.
  const rewritten = gateEdit(s, 'a.ts', hits(), NOW, null, measured(1, 1, [], 'edit-3'));
  assert.deepEqual([rewritten.deny, rewritten.overlapWith], [undefined, []]);

  assert.ok(gateEdit(s, 'a.ts', hits(), NOW, null, measured(1, 2, [], 'edit-4')).deny);
  assert.equal(MAX_MEASURED_STOPS, 3);
  assert.equal(gateEdit(s, 'a.ts', hits(), NOW, null, measured(1, 2, [], 'edit-5')).deny, undefined, 'an agent is never held in a loop');

  // Tried only one of the two times: that is the same edit all the same (#353).
  const guess = (editKey) => ({ forecasts: new Map(), editKey });
  for (const [first, second] of [[guess, (key) => measured(0, 1, [], key)], [(key) => measured(0, 1, [], key), guess]]) {
    const session = newSessionState();
    assert.ok(gateEdit(session, 'a.ts', hits(), NOW, null, first('edit-1')).deny);
    assert.deepEqual(gateEdit(session, 'a.ts', hits(), NOW, null, second('edit-1')), { note: undefined, overlapWith: ['client-bob'] });
  }
});

test('without a forecast the stop is the guess, and it names the command only for a teammate who shares', () => {
  const shares = gateEdit(newSessionState(), 'a.ts', hits(), NOW, ['Toolbar']);
  assert.match(shares.deny, /Another developer's agent is changing the same code right now/);
  assert.match(shares.deny, /Read their version first: coop show a\.ts#Toolbar --from bob\n/);
  const keeps = gateEdit(newSessionState(), 'a.ts', hits(bob({ code: undefined })), NOW, ['Toolbar']);
  assert.doesNotMatch(keeps.deny, /coop show/);
  assert.match(noteRead(newSessionState(), 'a.ts', hits(), NOW).note, /Their version: coop show a\.ts --from bob$/);
  assert.doesNotMatch(noteRead(newSessionState(), 'a.ts', hits(bob({ online: false })), NOW).note, /coop show/);
});

test('a trial is spoken of when a file stops merging, conflicts in more places, or merges again', () => {
  const report = (n) => ({ path: 'src/a b.ts', user: 'bob', conflicts: Array.from({ length: n }, (_, i) => ({ lines: [10 * (i + 1), 10 * (i + 1) + i], symbols: i === 0 ? ['Toolbar'] : [] })) });
  assert.equal(noteTrial(report(0), undefined), undefined, 'it merges and nothing was said: nothing to say');
  const first = noteTrial(report(2), undefined);
  assert.match(first, /^coop: src\/a b\.ts as you have it now would not merge with bob's unmerged version: 2 conflicts, in `Toolbar` \(your line 10\); your lines 20-21\./);
  assert.match(first, /Both sides of each conflict: coop merge-check (['"])src\/a b\.ts\1$/);
  // The change is on disk already, and `coop adopt` refuses while it conflicts (#218).
  assert.match(noteTrial(report(2), undefined, { adopt: 'first' }), /: undo your change to those lines, run `coop adopt --all --from bob`, then make it again inside theirs; `coop diff` still shows your change alone\.$/);
  assert.match(noteTrial(report(2), undefined, { adopt: 'theirs' }), /that is for bob to do: leave your change as it is and go on\. Only if it still conflicts when the rest of your task is done, do it yourself: undo your change to those lines, run `coop adopt --all --from bob`/);
  assert.equal(noteTrial(report(2), 2), undefined, 'the same as before');
  assert.equal(noteTrial(report(1), 2), undefined, 'fewer than before');
  assert.match(noteTrial(report(6), 2), /6 conflicts, in .*; your lines 40-43, and 2 more\./);
  assert.equal(noteTrial(report(0), 2), "coop: src/a b.ts now merges cleanly with bob's unmerged version.");
  assert.match(noteTrial({ path: 'a.ts', user: 'bob', conflicts: [], whole: 'deleted-there' }, undefined), /bob deleted a\.ts, which you are changing/);
  assert.match(noteTrial({ path: 'a.ts', user: 'bob', as: 'bob:feat/x', conflicts: [], whole: 'deleted-there' }, undefined), /bob:feat\/x deleted a\.ts, .* coop msg send bob "/, 'of two checkouts, the one it is about (#462)');
  // Of one that is main's beside one that is not, the place says so (#385).
  const two = report(2);
  two.conflicts[1].main = true;
  assert.match(noteTrial(two, undefined), /2 conflicts, in `Toolbar` \(your line 10\); your lines 20-21 \(main's: leave it as it is\)\. /);
  const six = report(6);
  for (const one of six.conflicts.slice(0, 5)) one.main = true;
  assert.match(noteTrial(six, undefined), /6 conflicts, in your lines 60-65; `Toolbar` \(your line 10; main's: leave it as it is\); .*, and 2 more\./, 'the one to solve first');
  // A lock file as on main is not one to take theirs of (#385).
  assert.match(noteTrial({ ...report(1), path: 'package-lock.json' }, undefined, { between: 'main', main: true, adopt: 'first' }), /the version of package-lock\.json you took from main does not merge with bob's.*It is bob's to solve, when they merge main\. Both sides of each conflict: coop merge-check package-lock\.json$/);
  assert.match(noteTrial({ path: 'a.ts', user: 'bob', conflicts: [], whole: 'deleted-here' }, undefined), /you deleted a\.ts, which bob is changing/);
});

test("a teammate's code is bounded and stripped of control characters before an agent sees it; paths are safe in a shell", () => {
  const shown = codeLines(['ok\u001b[31m', 'x'.repeat(500), ...Array.from({ length: 30 }, (_, i) => `line ${i}`)], 4);
  assert.deepEqual(shown.split('\n').map((l) => l.length <= 204), [true, true, true, true, true]);
  assert.ok(!shown.includes('\u001b'));
  assert.match(shown, /\n {4}\.\.\. \(28 more lines\)$/);
  assert.equal(shellPath('src/a.ts#Sym'), 'src/a.ts#Sym');
  assert.equal(shellPath("it's; rm -rf.ts"), `"it's; rm -rf.ts"`);
  assert.match(shellPath('@types/a.ts'), /^(['"])@types\/a\.ts\1$/);
  assert.match(shellPath('#start'), /^(['"])#start\1$/);
});

test('what travels for a code request is checked on arrival, and source text is kept byte for byte', () => {
  assert.equal(sanitizeCodeRequest({ id: 'short', path: 'a.ts' }), null);
  assert.equal(sanitizeCodeRequest({ id: 'request-0001', path: '' }), null);
  assert.deepEqual(sanitizeCodeRequest({ id: 'request-0001', path: 'a.ts', symbol: 'X', want: 'everything', extra: 1 }), { id: 'request-0001', path: 'a.ts', symbol: 'X', want: 'text' });

  const source = 'const a = 1;\r\n\tif (x) {\n\n}\n';
  const reply = sanitizeCodeReply({ id: 'request-0001', ok: true, path: 'a.ts', status: 'added', base: 'abc1234', text: source, lines: [3, 9], error: 'x\ny' });
  assert.equal(reply.text, source);
  assert.deepEqual([reply.ok, reply.status, reply.base, reply.lines, reply.error], [true, 'added', 'abc1234', [3, 9], 'x y']);
  for (const length of [40, 64]) {
    const commit = 'a'.repeat(length);
    assert.equal(sanitizeCodeReply({ id: 'request-0001', ok: true, base: commit }).base, commit);
    assert.equal(sanitizeDecisionFields({ id: 'decision-1', node: 'a.ts', text: 'x', commit }).commit, commit);
  }
  const huge = sanitizeCodeReply({ id: 'request-0001', ok: true, text: 'x'.repeat(LIMITS.maxCodeBytes + 1) });
  assert.deepEqual([huge.ok, huge.text, huge.error], [false, '', 'the answer was too large']);
  for (const field of ['apart', 'landed']) assert.deepEqual(sanitizeCodeReply({ id: 'request-0001', ok: true, [field]: ['feat/x', 7, 'a'.repeat(32)] })[field], ['a'.repeat(32)]);
  assert.deepEqual(sanitizeCodeReply({ id: 'request-0001', ok: true, under: [123, null, undefined, { x: 1 }, 'real'] }).under, ['real']);
  assert.equal('under' in sanitizeCodeReply({ id: 'request-0001', ok: true, under: [123, null, { x: 1 }] }), false);
  assert.deepEqual(sanitizeCodeReply({ id: 'request-0001', ok: 'yes', base: 'not a commit', lines: [0, 2] }), {
    id: 'request-0001', ok: false, error: '', path: '', symbol: '', status: 'modified', base: '', text: '', lines: null, truncated: false,
  });

  const update = { branch: 'b', what: '', lights: [], version: 1 };
  assert.equal(sanitizePresenceUpdate({ ...update, code: true }).code, true);
  assert.equal('code' in sanitizePresenceUpdate({ ...update, code: 'true' }), false, 'only a real yes counts');
});

test('a process that ends during a trial merge leaves no copy of the code behind (#177)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'coop-exit-'));
  try {
    const merge = new URL('../packages/daemon/src/merge.ts', import.meta.url).href;
    const script = `import { readdirSync } from 'node:fs';
      import { trialMerge } from ${JSON.stringify(merge)};
      void trialMerge('a', 'b', 'c');
      process.stdout.write(String(readdirSync(${JSON.stringify(dir)}).length));
      process.exit(0);`;
    const { code, stdout, stderr } = await run(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, TMPDIR: dir, TEMP: dir, TMP: dir } });
    assert.equal(code, 0, stderr);
    assert.equal(stdout, '1', 'it was under way');
    assert.deepEqual(readdirSync(dir), []);

    // Nor when git is writing there: it would make the folder again (#297).
    const branches = `import { existsSync, readdirSync } from 'node:fs';
      import { mergeBranches } from ${JSON.stringify(merge)};
      const { stdout } = await (await import(${JSON.stringify(new URL('../packages/daemon/src/git.ts', import.meta.url).href)})).gitResult('.', ['rev-parse', 'HEAD']);
      const side = (name) => ({ parents: [stdout.trim()], files: new Map(Array.from({ length: 3000 }, (_, i) => [name + i, (name + i).repeat(500)])) });
      void mergeBranches('.', side('a'), side('b')).then(() => process.exit(3));
      setInterval(() => {
        const [work] = readdirSync(${JSON.stringify(dir)});
        if (work && existsSync(${JSON.stringify(dir)} + '/' + work + '/objects/pack') && readdirSync(${JSON.stringify(dir)} + '/' + work + '/objects/pack').some((name) => /^tmp_idx|keep$/.test(name))) process.exit(3);
      }, 0);`;
    const ended = await run(process.execPath, ['--input-type=module', '-e', branches], { env: { ...process.env, TMPDIR: dir, TEMP: dir, TMP: dir } });
    assert.equal(ended.code, 3, ended.stderr);
    await new Promise((done) => setTimeout(done, 500));
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const MERGE = new URL('../packages/daemon/src/merge.ts', import.meta.url).href;
const DELTA = new URL('../packages/daemon/src/delta.ts', import.meta.url).href;
/** What `body` prints in a process of its own, for what a process keeps or reads from its environment. */
async function inProcess(body, env) {
  const { code, stdout, stderr } = await run(process.execPath, ['--input-type=module', '-e', body], { env });
  assert.equal(code, 0, stderr);
  return JSON.parse(stdout);
}

// git merge aligns with histogram, git merge-file with myers: here only the first sees that both sides moved the same functions.
const store = 'export async function connect(opener, options) {\n  const sorted = await open(checker);\n\n  return result;\n}\n\n';
const load = 'export async function load(loader, options) {\n  parse(options);\n  if (!parser) return null;\n  return result;\n}\n\n';
const render = 'export async function render(opener, options) {\n  if (!renderer) return null;\n  if (error) {\n    log(error);\n    return null;\n  }\n  return result;\n}\n';
const check = 'export async function check(saver, options) {\n  if (!parser) return null;\n\n  const parts = await save(renderer);\n  if (error) {\n    log(error);\n    return null;\n  }\n  return result;\n}\n\n';
const sort = 'export async function sort(checker, options) {\n  sort(options);\n\n  split(options);\n  return result;\n}\n\n';
const MOVED = [store + load + check + render, store + load + render, load + sort + store + render];

test('whole functions are aligned as git merge aligns them (#214)', async () => {
  assert.ok((await trialMerge(...MOVED)).conflicts.length > 0, 'git merge conflicts here');
});

test('a git too old to be told the algorithm is asked again without, once per process (#214)', { skip: process.platform === 'win32' && 'the stand-in is a shell script' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'coop-old-git-'));
  try {
    writeFileSync(join(dir, 'git'), `#!/bin/sh\necho call >> "$CALLS"\ncase "$*" in *--diff-algorithm*) exit 129;; esac\nPATH="$REAL_PATH" exec git "$@"\n`, { mode: 0o755 });
    const env = { ...process.env, CALLS: join(dir, 'calls'), REAL_PATH: process.env.PATH, PATH: dir + delimiter + process.env.PATH };
    const found = await inProcess(
      `import { readFileSync } from 'node:fs';
      import { trialMerge } from ${JSON.stringify(MERGE)};
      const counts = [];
      for (let i = 0; i < 2; i++) counts.push((await trialMerge('a\\nX\\n', 'a\\nb\\n', 'a\\nY\\n')).conflicts.length);
      console.log(JSON.stringify({ counts, calls: readFileSync(process.env.CALLS, 'utf8').split('\\n').length - 1 }));`,
      env,
    );
    assert.deepEqual(found, { counts: [1, 1], calls: 3 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('git 2.41 and 2.42, which crash when told where the attributes are, merge two branches too (#772)', { skip: process.platform === 'win32' && 'the stand-in is a shell script' }, async (t) => {
  const text = ['1', '2', '3', '4', '5', '6'].join('\n');
  const world = await makeWorld({ 'a.txt': text }, ['alice']);
  t.after(world.cleanup);
  writeFileSync(join(world.dir, 'git'), `#!/bin/sh\ncase " $* " in *' version '*) echo git version 2.42.4; exit;; *' merge-tree '*) [ -z "$GIT_ATTR_SOURCE" ] || kill -SEGV $$;; esac\nPATH="$REAL_PATH" exec git "$@"\n`, { mode: 0o755 });
  const moved = await inProcess(
    `import { mergeBranches } from ${JSON.stringify(MERGE)};
    const side = (files) => ({ parents: [${JSON.stringify((await git(world.clones.alice, 'rev-parse', 'HEAD')).trim())}], files: new Map(files) });
    const all = await mergeBranches(${JSON.stringify(world.clones.alice)}, side([['a.txt', ${JSON.stringify(text.replace('1', 'one'))}]]), side([['a.txt', null], ['b.txt', ${JSON.stringify(text)}]]));
    console.log(JSON.stringify([...(all?.moved ?? [])]));`,
    { ...process.env, REAL_PATH: process.env.PATH, PATH: world.dir + delimiter + process.env.PATH },
  );
  assert.deepEqual(moved, [['a.txt', 'b.txt']]);
});

test("a conflict is placed whatever merge.conflictStyle the user's git has (#214)", async () => {
  const file = (line) => ['a', 'b', 'c', 'd'].map((name) => `function ${name}() {\n  start();\n  ${name === 'd' && line ? line : 'work();'}\n  end();\n}\n\n`).join('');
  const env = { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'merge.conflictStyle', GIT_CONFIG_VALUE_0: 'zdiff3' };
  const [trial, kind] = await inProcess(
    `import { collision, trialMerge } from ${JSON.stringify(MERGE)};
    const sides = ${JSON.stringify([file('mine();'), file(), file('theirs();')])};
    console.log(JSON.stringify([await trialMerge(...sides), await collision(...sides)]));`,
    env,
  );
  assert.deepEqual(trial.conflicts, [{ lines: [21, 21], ours: ['  mine();'], theirs: ['  theirs();'] }]);
  assert.equal(kind, 'mine', 'where the base is asked for, it is still given');
});

test('merge=union keeps the lines of both, and a file git may not merge is one conflict (#214)', async () => {
  const [mine, theirs] = [text('a', 'b', 'c', 'd', 'e', 'mine'), text('a', 'b', 'c', 'd', 'e', 'theirs')];
  assert.deepEqual(await trialMerge(mine, BASE, theirs, 'union'), { conflicts: [], merged: text('a', 'b', 'c', 'd', 'e', 'mine', 'theirs') });
  const apart = [text('A', 'b', 'c', 'd', 'e'), BASE, text('a', 'b', 'c', 'd', 'E')];
  for (const driver of ['unset', 'binary']) {
    assert.deepEqual((await trialMerge(...apart, driver)).conflicts, [{ lines: [1, 5], ours: ['A', 'b', 'c', 'd', 'e'], theirs: ['a', 'b', 'c', 'd', 'E'] }]);
    assert.deepEqual(await trialMerge(BASE, BASE, theirs, driver), { conflicts: [] }, 'changed on one side only');
  }
  assert.equal((await onNewerMain(BASE, apart[0], apart[2], null)).conflicts, 1, 'coop adopt, with one of the two on main (#295)');
  assert.deepEqual((await trialMerge(...apart, 'ours-driver')).conflicts, [], 'a driver of their own: as text');
  assert.equal(await collision(...apart), 'mine', 'no conflict in the lines: no placement helps');
});

test('a temporary folder that was deleted is made again (#214)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'coop-gone-'));
  try {
    const gone = join(dir, 'job');
    const found = await inProcess(
      `import { rmSync } from 'node:fs';
      import { trialMerge } from ${JSON.stringify(MERGE)};
      import { pack, unpack } from ${JSON.stringify(DELTA)};
      const conflicts = (await trialMerge('a\\n', 'b\\n', 'c\\n')).conflicts.length;
      rmSync(${JSON.stringify(gone)}, { recursive: true });
      console.log(JSON.stringify([conflicts, unpack('a\\n', await pack('a\\n', ['b\\n']), 100)]));`,
      { ...process.env, TMPDIR: gone, TEMP: gone, TMP: gone },
    );
    assert.deepEqual(found, [1, ['b\n']]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('large texts are compared one at a time, or as many as fit together, in the order they came; a small one waits for none', async () => {
  const large = 3 * LIMITS.maxCodeBytes;
  for (const [most, together] of [[0, 1], [2 * large, 2]]) {
    const inTurn = byTurns(most);
    const ends = [];
    const started = [];
    const work = (name) => () => (started.push(name), new Promise((resolve, reject) => ends.push({ resolve, reject })));
    const settled = () => new Promise(setImmediate);
    const all = ['a', 'b', 'c', 'd'].map((name) => inTurn(large, work(name)).catch((error) => error.message));
    await settled();
    assert.equal(started.length, together);
    assert.equal(await inTurn(LIMITS.maxCodeBytes, async () => 'small'), 'small');
    // One that fails gives its turn on as any other.
    ends[0].reject(new Error('no git'));
    await settled();
    assert.equal(started.length, together + 1);
    for (let i = 1; i < 4; i++) {
      await settled();
      ends[i].resolve(i);
    }
    assert.deepEqual(await Promise.all(all), ['no git', 1, 2, 3]);
    assert.deepEqual(started, ['a', 'b', 'c', 'd']);
    // One larger than what fits together goes alone.
    assert.equal(await inTurn(9 * large, async () => 'alone'), 'alone');
  }
});

test('ordinary large files are compared together, so that no edit waits for those of other teammates', async () => {
  const inTurn = byTurns();
  let started = 0;
  let end;
  const ended = new Promise((resolve) => (end = resolve));
  // Five files of 1 MB with their other side, and then two of the largest there are.
  const all = [...Array(5).fill(2 * LIMITS.maxEditedBytes), ...Array(2).fill(2 * LIMITS.maxLockBytes)].map((bytes) => inTurn(bytes, () => (started++, ended)));
  await new Promise(setImmediate);
  assert.equal(started, 5);
  end();
  await Promise.all(all);
});

test('two changes that only touch are joined, and nothing else is (#235)', async () => {
  const join = async (mine, base, theirs) => {
    const both = [await joinTouching(mine, base, theirs), await joinTouching(theirs, base, mine)];
    assert.deepEqual(both[0], both[1], 'the same from both sides');
    return both[0];
  };
  const with_ = (line, ...lines) => text(...['a', 'b', 'c', 'd', 'e'].flatMap((l) => (l === line ? lines : [l])));

  // A line rewritten, and lines added directly below it.
  assert.deepEqual(await join(with_('c', 'C'), BASE, with_('c', 'c', 'x', 'y')), { text: text('a', 'b', 'C', 'x', 'y', 'd', 'e'), places: [[3, 5]] });
  // Neighbouring lines.
  for (const [one, other] of [[with_('c', 'C'), with_('c', 'c', '')], [with_('c', 'c', ''), with_('c', 'C')]]) assert.equal((await join(one, BASE, other)).text, text('a', 'b', 'C', '', 'd', 'e'), 'one blank line is an addition');
  assert.deepEqual(await join(with_('c', 'C'), BASE, with_('d', 'D')), { text: text('a', 'b', 'C', 'D', 'e'), places: [[3, 4]] });
  // A change both made, and one more: the next line, or a line below.
  assert.equal((await join(text('a', 'b', 'C', 'D', 'e'), BASE, with_('c', 'C'))).text, text('a', 'b', 'C', 'D', 'e'));
  assert.equal((await join(with_('c', 'C', 'x'), BASE, with_('c', 'C'))).text, text('a', 'b', 'C', 'x', 'd', 'e'));
  // At both ends of the file, two places in one file, and a change of only one side beside them.
  const long = text('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h');
  assert.deepEqual(await join(text('A', 'b', 'c', 'd', 'e', 'f', 'g', 'H'), long, text('a', 'x', 'b', 'c', 'D', 'e', 'f', 'g', 'h', 'y')), {
    text: text('A', 'x', 'b', 'c', 'D', 'e', 'f', 'g', 'H', 'y'),
    places: [[1, 2], [9, 10]],
  });

  // Line ends, and a last line without one.
  const crlf = (s) => s.replace(/\n/g, '\r\n');
  assert.equal((await join(crlf(with_('c', 'C')), crlf(BASE), crlf(with_('d', 'D')))).text, crlf(text('a', 'b', 'C', 'D', 'e')));
  assert.equal((await join(crlf(with_('c', 'C')), BASE, crlf(with_('d', 'D')))).text, crlf(text('a', 'b', 'C', 'D', 'e')));
  assert.equal((await join('a\nb\nC', 'a\nb\nc', 'a\nb\nc\nx')).text, 'a\nb\nC\nx');
  assert.equal((await join('a\nb\nC', 'a\nb\nc', 'a\nb\nc\nx\n')).text, 'a\nb\nC\nx\n');
  assert.equal((await join('a\nb\nC\n', 'a\nb\nc\n', 'a\nb\nc\nx')).text, 'a\nb\nC\nx');

  const refused = {
    'two additions at one place': [with_('c', 'c', 'x'), with_('c', 'c', 'y')],
    'one line rewritten in two ways': [with_('c', 'C'), with_('c', 'K')],
    'an addition directly above a rewritten line': [with_('c', 'x', 'c'), with_('c', 'C')],
    'an addition between two rewritten lines': [text('a', 'b', 'C', 'D', 'e'), with_('c', 'c', 'x')],
    'a rewritten line with an addition below, and another addition there': [with_('c', 'C', 'x'), with_('c', 'c', 'y')],
    'a rewritten line with an addition below, above another rewritten line': [with_('c', 'C', 'x'), with_('d', 'D')],
    'a deleted line and an addition below it': [with_('c'), with_('c', 'c', 'x')],
    'a deleted line next to a rewritten one': [with_('c'), with_('d', 'D')],
    'a line moved down': [text('a', 'b', 'd', 'x', 'e'), with_('d', 'd', 'y')],
    'an addition that repeats the line the other side rewrote': [with_('c', 'C'), with_('c', 'c', 'x', 'c')],
    'a line that both added, under one that a side then took out (#533)': [with_('c', 'c', 'x'), with_('c', 'x')],
    'the same, where the other side took out the line under it': [text('a', 'b', 'c', 'x', 'e'), with_('c', 'x')],
    'a line that is put into a block, and an addition below it': [with_('c', '  c'), with_('c', 'c', 'x')],
    'a line emptied': [with_('c', ''), with_('c', 'c', 'x')],
    'line ends changed on one side': [crlf(with_('c', 'C')), with_('d', 'D')],
    'one place that joins and one that does not': [text('A', 'b', 'c', 'd', 'E'), text('a', 'x', 'b', 'c', 'd', 'K')],
    'a merge without a conflict': [with_('a', 'A'), with_('e', 'E')],
  };
  for (const [what, [mine, theirs]] of Object.entries(refused)) assert.equal(await join(mine, BASE, theirs), null, what);
  // Not UTF-8, or with lines like the markers.
  assert.equal(await join(with_('c', '\uFFFD'), BASE, with_('d', 'D')), null);
  const lines = (...own) => text('='.repeat(15), ...own);
  assert.equal(await join(lines('A', 'b'), lines('a', 'b'), lines('a', 'B')), null);
});

test('two whole branches: a change goes where git takes it, whichever side moved the file, and nothing is left in the repository (#297)', async (t) => {
  const lines = (name, count = 12) => Array.from({ length: count }, (_, i) => `const ${name}${i} = ${i};\n`).join('');
  const base = {
    'src/long.ts': `// ${'x'.repeat(600)}\n${lines('a', 6)}`,
    'src/orders.ts': lines('o') + lines('s'),
    'src/members.ts': lines('m', 3) + lines('o') + lines('s'),
    'src/empty.ts': '',
    'src/mine.ts': lines('n'),
    'src/both.ts': lines('b'),
    'src/gone.ts': lines('g'),
    'old/one.ts': lines('p'),
    'old/two.ts': lines('q'),
  };
  const world = await makeWorld(base, ['alice', 'bob']);
  t.after(world.cleanup);
  const root = world.clones.alice;
  const start = (await git(root, 'rev-parse', 'HEAD')).trim();
  const before = await git(root, 'count-objects', '-v');
  const side = (files, parent = start) => ({ parents: [parent], files: new Map(Object.entries(files)) });
  const his = {
    // Half of the lines are new, and nearly all of the bytes are the same.
    'src/long.ts': null, 'src/far.ts': base['src/long.ts'].replace(/const a[0-2].*\n/g, '') + lines('z', 3),
    // The members, moved as they were: not the orders, which are much alike.
    'src/orders.ts': null, 'src/members.ts': null, 'src/people.ts': base['src/members.ts'],
    'src/empty.ts': null, 'src/nothing.ts': '',
    'src/mine.ts': base['src/mine.ts'].replace('n9 = 9', 'n9 = 99'),
    'src/both.ts': null, 'src/lib/both.ts': base['src/both.ts'].replace('b1 = 1', 'b1 = 11'),
    'src/gone.ts': null,
    'old/one.ts': null, 'old/two.ts': null, 'new/one.ts': base['old/one.ts'], 'new/two.ts': base['old/two.ts'],
  };
  const hers = {
    'src/long.ts': base['src/long.ts'].replace('a4 = 4', 'a4 = 44'),
    'src/orders.ts': base['src/orders.ts'].replace('o1 = 1;', 'o1 = 11;'),
    'src/empty.ts': 'export {};\n',
    'src/mine.ts': null, 'src/lib/mine.ts': base['src/mine.ts'].replace('n1 = 1', 'n1 = 11'),
    'src/both.ts': null, 'src/lib/both.ts': base['src/both.ts'].replace('b9 = 9', 'b9 = 99'),
    'src/gone.ts': base['src/gone.ts'].replace('g1 = 1', 'g1 = 11'),
    'old/three.ts': 'export {};\n',
  };
  const all = await mergeBranches(root, side(hers), side(his));
  assert.deepEqual([...all.moved].sort(), [['old/three.ts', 'new/three.ts'], ['src/long.ts', 'src/far.ts'], ['src/mine.ts', 'src/lib/mine.ts']]);
  assert.deepEqual([...all.conflicts].sort(), ['new/three.ts', 'old/three.ts', 'src/empty.ts', 'src/gone.ts', 'src/orders.ts']);
  assert.match(all.files.get('src/far.ts'), /a4 = 44;[^]*z2/);
  assert.equal(all.files.get('src/lib/mine.ts'), base['src/mine.ts'].replace('n1 = 1', 'n1 = 11').replace('n9 = 9', 'n9 = 99'));
  assert.equal(all.files.get('src/lib/both.ts'), base['src/both.ts'].replace('b1 = 1', 'b1 = 11').replace('b9 = 9', 'b9 = 99'));
  assert.equal(all.files.get('src/long.ts'), null);

  // The settings of the repository count, and line ends that only the checkout has do not.
  const crlf = (files) => Object.fromEntries(Object.entries(files).map(([path, text]) => [path, text?.replaceAll('\n', '\r\n') ?? null]));
  assert.deepEqual([...(await mergeBranches(root, side(crlf(hers)), side(his))).files], [...all.files]);
  await git(root, 'config', 'merge.renames', 'false');
  const followed = [...(await mergeBranches(root, side({ ...hers, 'src/other.ts': '' }), side(his))).moved];
  // git 2.47 follows a move whatever this setting says, and so does co-op with it.
  if (followed.length) assert.match(await git(root, '--version'), / 2\.4\d\./, 'a newer git does not follow moves with merge.renames off');

  // No program of the developer's is run, and the file is merged as text.
  const ran = join(world.dir, 'ran');
  const hooks = join(world.dir, 'hooks');
  mkdirSync(hooks);
  writeFileSync(join(hooks, 'reference-transaction'), `#!/bin/sh\necho hook >> '${ran}'\n`, { mode: 0o755 });
  await git(root, 'config', 'merge.o=wn.driver', `echo driver >> '${ran}'; false`);
  await git(root, 'config', 'merge.renames', 'true');
  const attributes = { '.gitattributes': '*.ts merge=o=wn\n' };
  writeFileSync(join(root, '.gitattributes'), attributes['.gitattributes']);
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = 'core.hooksPath';
  process.env.GIT_CONFIG_VALUE_0 = hooks;
  // git gives a driver its files in the current folder: not in hers, which cannot be written to here.
  chmodSync(root, 0o555);
  const plain = await mergeBranches(root, side({ ...hers, ...attributes }), side(his)).finally(() => {
    chmodSync(root, 0o755);
    for (const name of ['COUNT', 'KEY_0', 'VALUE_0']) delete process.env[`GIT_CONFIG_${name}`];
  });
  assert.equal(plain.files.get('src/far.ts'), all.files.get('src/far.ts'));
  assert.equal(existsSync(ran), false);

  // A name from another machine is a name, never a command to git.
  const name = 'a"\nreset refs/heads/ours\nD src/long.ts\n.ts';
  await mergeBranches(root, side(hers), side({ [name]: 'x\n', 'data 1': 'blob\nmark :1\n' }));
  assert.equal(await mergeBranches(root, side(hers), side(his, '0'.repeat(39) + '1')), undefined, 'a commit that git does not have');
  assert.equal(await git(root, 'count-objects', '-v'), before);
  assert.equal(await git(root, 'for-each-ref', '--format=%(refname)', 'refs/heads'), 'refs/heads/feat/alice\nrefs/heads/main\n');

  // One that could not be made is made once it can: here, when the commit has been fetched.
  await git(world.clones.bob, 'commit', '-q', '--allow-empty', '-m', 'later');
  const later = (await git(world.clones.bob, 'rev-parse', 'HEAD')).trim();
  assert.equal(await mergeBranches(root, side(hers), side(his, later)), undefined);
  await git(root, 'fetch', '-q', world.clones.bob, 'HEAD');
  assert.deepEqual([...(await mergeBranches(root, side(hers), side(his, later))).files], [...all.files]);

  // A repository with the longer hashes.
  const long = join(world.dir, 'sha256');
  await git(world.dir, 'init', '-q', '--object-format=sha256', long);
  writeFileSync(join(long, 'a.ts'), base['src/mine.ts']);
  await git(long, 'add', '-A');
  await git(long, '-c', 'user.name=a', '-c', 'user.email=a@example.invalid', 'commit', '-qm', 'start');
  const first = (await git(long, 'rev-parse', 'HEAD')).trim();
  const there = await mergeBranches(long, side({ 'a.ts': `${base['src/mine.ts']}// hers\n` }, first), side({ 'a.ts': null, 'lib/a.ts': base['src/mine.ts'] }, first));
  assert.equal(there?.files.get('lib/a.ts'), `${base['src/mine.ts']}// hers\n`);
});
