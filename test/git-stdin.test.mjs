// git may exit before it reads its stdin. Writing to it then fails with EPIPE, and
// an unhandled EPIPE ended the daemon: seen on Linux at start-up, where it happens
// even with nothing to send. Run in a child process, so that a crash shows as an
// exit code instead of taking the test runner with it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const GIT_TS = pathToFileURL(join(ROOT, 'packages', 'daemon', 'src', 'git.ts')).href;

test('gitResult survives a git that exits without reading its input', () => {
  const script = `
    const { gitResult } = await import(${JSON.stringify(GIT_TS)});
    const big = 'x'.repeat(8 * 1024 * 1024);
    for (let round = 0; round < 5; round++) {
      const result = await gitResult(process.cwd(), ['version'], { input: big });
      if (result.code !== 0) throw new Error('git version answered ' + result.code);
      const nothing = await gitResult(process.cwd(), ['version']);
      if (nothing.code !== 0) throw new Error('git version answered ' + nothing.code);
    }
    console.log('survived');
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /survived/);
});
