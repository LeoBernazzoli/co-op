// A conflict is told even when the moment to find it was missed (#153).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { put, setup } from './restructure.mjs';

const file = 'src/lib/documents.ts';

test('a teammate whose machine sleeps through one request is asked again as soon as it is back', { skip: process.platform === 'win32' }, async (t) => {
  // Not asked again for six times this long, unless they are heard from.
  const { alice, bob, sees, heard } = await setup(t, {}, { COOP_CODE_TIMEOUT_MS: '1500' });
  put(bob.clone, file, 'one();\n');
  await bob.hook('PostToolUse', { tool: 'Edit', file });
  await sees(alice, bob, [file]);
  const { pid } = JSON.parse(readFileSync(join(bob.clone, '.git', 'coop', 'daemon.json'), 'utf8'));
  process.kill(pid, 'SIGSTOP');
  try {
    put(alice.clone, file, 'two();\n');
    // It waits for the trial, which ends when bob's time to answer is over.
    assert.doesNotMatch(JSON.stringify((await alice.hook('PostToolUse', { tool: 'Edit', file })).json), /would not merge/);
  } finally {
    process.kill(pid, 'SIGCONT');
  }
  const back = Date.now();
  await heard(alice, /would not merge/);
  assert.ok(Date.now() - back < 6000, 'before the quiet time was over');
});

test('a file changed here for the first time, by a command, is tried against a teammate who changed it before', async (t) => {
  const { alice, bob, sees, heard } = await setup(t);
  put(bob.clone, file, 'one();\n');
  await bob.hook('PostToolUse', { tool: 'Edit', file });
  await sees(alice, bob, [file]);
  put(alice.clone, file, 'two();\n');
  await heard(alice, /would not merge/);
});
