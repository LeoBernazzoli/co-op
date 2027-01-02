// What a checkout keeps of weeks of work ends by itself, and does not slow its hooks down.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { removeTree, waitFor } from './helpers.mjs';
import { FILE, setup, START, told } from './many-people.mjs';

test('a conflict with a checkout that is not on the board any more costs a hook no look at the file', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'coop-reads-'));
  t.after(() => removeTree(dir));
  const [log, preload] = [join(dir, 'log'), join(dir, 'reads.mjs')];
  writeFileSync(preload, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const { readFileSync, appendFileSync } = fs;
fs.readFileSync = (path, ...more) => (String(path).endsWith('list.ts') && appendFileSync(${JSON.stringify(log)}, '.'), readFileSync(path, ...more));
syncBuiltinESMExports();`);
  const { alice, teammate, relay } = await setup(t, { [FILE]: START, 'src/other.ts': START }, { NODE_OPTIONS: `--import ${pathToFileURL(preload)}` });
  const reads = () => (existsSync(log) ? readFileSync(log, 'utf8').length : 0);
  await teammate('bob', { [FILE]: START.replace('  row10,', '  bob,') });
  writeFileSync(join(alice.clone, FILE), START.replace('  row10,', '  mine,'));
  assert.match(await told(alice, { tool: 'Edit', file: FILE }), /bob/);
  assert.ok(reads() > 0);

  await relay.stop();
  await waitFor(async () => !(await alice.who()).peers.length, { what: 'an empty board' });
  const before = reads();
  for (let i = 0; i < 10; i++) await alice.hook('PostToolUse', { tool: 'Read', file: 'src/other.ts' });
  // Once or twice is a look at the working tree that came in between: a hook that asks reads it each time.
  assert.ok(reads() - before < 5, `${reads() - before} times in 10 hooks`);
});
