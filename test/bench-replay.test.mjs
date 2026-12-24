// #273: the order in which the replay makes again what two traces recorded.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { timeline } from '../bench/replay.mjs';

const at = (ms) => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();
const call = (ms, event, tool, more = {}) => ({ at: at(ms), input: { hook_event_name: event, tool_name: tool, cwd: '/a', ...more } });
const order = (...traces) => timeline(traces).map((step) => `${'ab'[step.dev]} ${step.work ?? step.entry.input.hook_event_name}`);

test('an edit comes between its two calls, and a command where it started, before what the other agent did meanwhile', () => {
  assert.deepEqual(
    order(
      [call(1000, 'PreToolUse', 'Edit'), call(1080, 'PostToolUse', 'Edit', { duration_ms: 4 }), call(1500, 'PreToolUse', 'Read'), call(1540, 'PostToolUse', 'Read')],
      [call(500, 'SessionStart'), call(3000, 'PostToolUse', 'Bash', { duration_ms: 2200 })],
    ),
    ['b SessionStart', 'b Bash', 'a PreToolUse', 'a Edit', 'a PostToolUse', 'a PreToolUse', 'a PostToolUse', 'b PostToolUse'],
  );
});

test('the work never goes before the same agent\'s last call, however long it says it took', () => {
  assert.deepEqual(order([call(1000, 'PreToolUse', 'Write'), call(1020, 'PostToolUse', 'Write', { duration_ms: 90 })]), ['a PreToolUse', 'a Write', 'a PostToolUse']);
});

test('a command runs in the folder its agent was in, not in the one it went to', () => {
  const steps = timeline([[call(0, 'SessionStart'), call(900, 'PostToolUse', 'Bash', { cwd: '/a/src' }), call(2000, 'PostToolUse', 'Bash', { cwd: '/a/src' })]]);
  assert.deepEqual(steps.filter((step) => step.work).map((step) => step.cwd), ['/a', '/a/src']);
});
