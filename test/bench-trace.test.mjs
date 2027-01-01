// #24: what the benchmark counts when co-op stops an edit and the agent goes on.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readTrace } from '../bench/replay.mjs';
import { summarizeCoopTrace } from '../bench/run.mjs';

const CLONE = '<workspace>/dev-a';
const FILE = `${CLONE}/src/Toolbar.tsx`;
const edit = { file_path: FILE, old_string: 'a', new_string: 'b' };

const line = (event, tool, toolInput, output = null) =>
  JSON.stringify({ at: '2026-12-18T00:00:00.000Z', input: { hook_event_name: event, tool_name: tool, tool_input: toolInput }, output });
const denied = (toolInput) =>
  line('PreToolUse', 'Edit', toolInput, { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'coop: stop' } });
const trace = (...lines) => summarizeCoopTrace(lines.join('\n'), 'dev-a', CLONE);

test('reading the file after a stop is not editing it', () => {
  const block = trace(denied(edit), line('PostToolUse', 'Read', { file_path: FILE }), line('PostToolUse', 'Grep', { pattern: 'a', path: FILE }));
  assert.equal(block.denials.length, 1);
  assert.equal(block.denialsOverridden, 0);
  assert.equal(block.denialsRepeated, 0);
  assert.equal(block.denials[0].file, 'src/Toolbar.tsx');
});

test('a later edit of the same file overrides the stop; the same change also repeats it', () => {
  const other = trace(denied(edit), line('PostToolUse', 'Edit', { ...edit, new_string: 'c' }));
  assert.deepEqual([other.denialsOverridden, other.denialsRepeated], [1, 0]);
  const same = trace(denied(edit), line('PostToolUse', 'Read', { file_path: FILE }), line('PostToolUse', 'Edit', edit));
  assert.deepEqual([same.denialsOverridden, same.denialsRepeated], [1, 1]);
  assert.deepEqual(Object.keys(same.denials[0]).sort(), ['at', 'event', 'file', 'overridden', 'reason', 'repeated', 'tool']);
});

test('an edit of another file, or one made before the stop, does not count', () => {
  const block = trace(line('PostToolUse', 'Edit', edit), denied(edit), line('PostToolUse', 'Write', { file_path: `${CLONE}/src/Other.tsx`, content: 'x' }));
  assert.deepEqual([block.denialsOverridden, block.denialsRepeated], [0, 0]);
});

test('Write, MultiEdit and NotebookEdit change files too', () => {
  for (const [tool, toolInput] of [
    ['Write', { file_path: FILE, content: 'x' }],
    ['MultiEdit', { file_path: FILE, edits: [] }],
  ]) assert.equal(trace(denied(edit), line('PostToolUse', tool, toolInput)).denialsOverridden, 1, tool);
  const notebook = `${CLONE}/notes.ipynb`;
  const block = trace(denied({ file_path: notebook, old_string: 'a', new_string: 'b' }), line('PostToolUse', 'NotebookEdit', { notebook_path: notebook, new_source: 'x' }));
  assert.equal(block.denialsOverridden, 1);
});

test('replay and the summary skip unanswered calls but keep a silent answer', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'coop-trace-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'trace.jsonl');
  const silent = line('PreToolUse', 'Edit', edit);
  const unanswered = JSON.stringify({ ...JSON.parse(silent), unanswered: 'not in a git repository' });
  await writeFile(file, [unanswered, silent].join('\n'));
  assert.deepEqual(await readTrace(file), [JSON.parse(silent)]);
  assert.deepEqual(trace(unanswered, silent), trace(silent));
});
