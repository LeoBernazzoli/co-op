// #135: five people at once. The scenario of bench/tasks/five-people played once by the scripts of
// bench/five-people.mjs, which plays it in many orders. What those runs found is in five-people-2.test.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chance, firstEdit, planOf, playFive, report } from '../bench/five-people.mjs';
import { run } from './helpers.mjs';

const python = await run('python3', ['-c', 'import sys; sys.exit(sys.version_info < (3, 12))']).catch(() => ({ code: 1 }));
const skip = process.platform === 'win32' ? "the sample app's own tests delete a database that is still open" : python.code === 0 ? false : 'needs python3 3.12';
// The split goes first here: what the orders where it comes last need is in five-people-2.test.mjs.
const plan = { work: 'one after another', people: ['dev-c', 'dev-d', 'dev-a', 'dev-b', 'dev-e'], batch: 1, merges: null, wholeFiles: true };

test('five people without co-op: every branch is green, and git cannot merge the five', { skip }, async () => {
  const result = await playFive(plan, { withCoop: false });
  assert.deepEqual(result.agents.map((agent) => agent.tests.ok), [true, true, true, true, true], report(result));
  assert.ok(result.clean < 5 && !result.suite.ok, report(result));
});

test('five people with co-op, one after another: five clean merges, every test of the five passes', { skip }, async () => {
  const result = await playFive(plan);
  assert.ok(result.ok && result.untouched, report(result));
});

test('a seed always gives the same order, and an edit is the first difference with a text that is there once', () => {
  assert.deepEqual({ ...planOf(7), shuffle: null }, { ...planOf(7), shuffle: null });
  assert.deepEqual(chance(3).shuffle([1, 2, 3, 4]).sort(), [1, 2, 3, 4]);
  assert.deepEqual(firstEdit('a\nb\nc\nd\n', 'a\nB\nc\nd\nE\n'), { old: 'b', new: 'B' });
  const { old, new: added } = firstEdit('x\nsame\nx\nsame\n', 'x\nsame\nx\nnew\nsame\n');
  assert.equal('x\nsame\nx\nsame\n'.replace(old, added), 'x\nsame\nx\nnew\nsame\n');
});
