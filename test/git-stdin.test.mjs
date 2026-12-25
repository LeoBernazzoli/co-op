// git may exit before it reads its stdin. Writing to it then fails with EPIPE, and
// an unhandled EPIPE ended the daemon: seen on Linux at start-up, where it happens
// even with nothing to send. Run in a child process, so that a crash shows as an
// exit code instead of taking the test runner with it.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { removeTree } from './helpers.mjs';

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

// A pinentry nobody can see: the signer outlives the git that is stopped, and holds its output open.
test('gitResult ends in time when the signing program hangs', async (t) => {
  const { gitResult } = await import(GIT_TS);
  const dir = mkdtempSync(join(tmpdir(), 'coop-sign-'));
  t.after(() => removeTree(dir));
  execFileSync('git', ['init', '--quiet', dir]);
  const tree = execFileSync('git', ['-C', dir, 'write-tree'], { encoding: 'utf8' }).trim();
  writeFileSync(join(dir, 'signer'), '#!/bin/sh\nexec sleep 5\n', { mode: 0o755 });
  const started = Date.now();
  const args = ['-c', 'user.name=x', '-c', 'user.email=x@example.invalid', '-c', 'gpg.format=openpgp', '-c', `gpg.program=${join(dir, 'signer')}`, 'commit-tree', '-S', tree, '-m', 'x'];
  const result = await gitResult(dir, args, { timeoutMs: 500 });
  assert.equal(result.code, -1, result.stderr);
  assert.ok(Date.now() - started < 4000);
});

// As on Windows, where a program that is ended leaves the exit code 1: to a merge that is a conflict.
test('a git that was stopped gave no answer, whatever its exit code (#330)', { skip: process.platform === 'win32' && 'the test above' }, async (t) => {
  const { gitResult } = await import(GIT_TS);
  const dir = mkdtempSync(join(tmpdir(), 'coop-stopped-'));
  t.after(() => removeTree(dir));
  writeFileSync(join(dir, 'git'), "#!/bin/sh\ntrap 'exit 1' TERM\nsleep 5 &\nwait\n", { mode: 0o755 });
  assert.equal((await gitResult(ROOT, ['merge-tree'], { timeoutMs: 500, env: { PATH: `${dir}:${process.env.PATH}` } })).code, -1);
});
