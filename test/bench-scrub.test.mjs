// What the benchmark removes from the traces and outputs it commits: nothing in a report
// should say whose machine made it.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { makeScrubber } from '../bench/run.mjs';

const root = mkdtempSync(join(tmpdir(), 'coop-scrub-'));
after(() => rmSync(root, { recursive: true, force: true }));

test('the workspace path becomes a placeholder, also in the dashed form Claude Code uses for project folders', async () => {
  const scrub = await makeScrubber(root, 'runner');
  const real = realpathSync(root);
  const dashed = real.replace(/[^A-Za-z0-9]/g, '-');
  assert.equal(scrub(`cd ${real}/dev-a && ls ~/.claude/projects/${dashed}-dev-a`), 'cd <workspace>/dev-a && ls ~/.claude/projects/<workspace>-dev-a');
});

test('the account name in a long listing becomes a placeholder, as owner and as group', async () => {
  const scrub = await makeScrubber(root, 'runner');
  const listing = [
    'total 200',
    'drwxr-xr-x@ 12 runner  staff    384 Dec 18 00:55 .',
    '-rw-r--r--   1 runner  staff    848 Dec 18 00:55 package.json',
    '-rw-r--r-- 1 runner runner 520 Dec 18 00:55 tsconfig.json',
    'lrwxr-xr-x 1 root wheel 11 Dec 18 00:55 tmp -> private/tmp',
  ].join('\\n');
  assert.equal(
    scrub(listing),
    [
      'total 200',
      'drwxr-xr-x@ 12 <user>  staff    384 Dec 18 00:55 .',
      '-rw-r--r--   1 <user>  staff    848 Dec 18 00:55 package.json',
      '-rw-r--r-- 1 <user> <user> 520 Dec 18 00:55 tsconfig.json',
      'lrwxr-xr-x 1 root wheel 11 Dec 18 00:55 tmp -> private/tmp',
    ].join('\\n'),
  );
});

test('the same word elsewhere is left alone', async () => {
  const scrub = await makeScrubber(root, 'runner');
  assert.equal(scrub('vitest is the test runner; 3 runners passed'), 'vitest is the test runner; 3 runners passed');
});

test('a name with regular expression characters is matched literally', async () => {
  const scrub = await makeScrubber(root, 'a.b+c');
  assert.equal(scrub('-rw-r--r-- 1 a.b+c staff 1 Dec 18 00:55 x'), '-rw-r--r-- 1 <user> staff 1 Dec 18 00:55 x');
  assert.equal(scrub('-rw-r--r-- 1 aXbbc staff 1 Dec 18 00:55 x'), '-rw-r--r-- 1 aXbbc staff 1 Dec 18 00:55 x');
});
