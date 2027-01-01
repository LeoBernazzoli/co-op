// A copy without a build: never move the relay out from under another test.
import assert from 'node:assert/strict';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { removeTree, run } from './helpers.mjs';

function checkout(t) {
  const dir = mkdtempSync(join(tmpdir(), 'coop-scripts-'));
  t.after(() => removeTree(dir));
  const temp = join(dir, 'temp');
  const dist = join(dir, 'packages', 'server', 'dist');
  for (const folder of [temp, dist, join(dir, 'test')]) mkdirSync(folder, { recursive: true });
  cpSync(new URL('../scripts', import.meta.url), join(dir, 'scripts'), { recursive: true });
  copyFileSync(new URL('helpers.mjs', import.meta.url), join(dir, 'test', 'helpers.mjs'));
  const env = { TMPDIR: temp, TEMP: temp, TMP: temp };
  const start = (script, ...args) => run(process.execPath, [...args, `scripts/${script}.mjs`], { cwd: dir, env });
  return { temp, start, server: join(dist, 'coop-server.cjs') };
}

for (const script of ['demo', 'live-world']) {
  test(`${script} tells the Node.js version it needs before it builds or starts anything`, async (t) => {
    const { temp, start } = checkout(t);
    const old = "Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '20.19.5' } })";
    const { code, stdout, stderr } = await start(script, '--import', 'data:text/javascript,' + encodeURIComponent(old));
    assert.equal(code, 1);
    assert.equal(stdout, '');
    assert.equal(stderr, `co-op: Node.js 22.13 or newer is needed, and this is 20.19.5 (${process.execPath})\n`);
    assert.deepEqual(readdirSync(temp), []);
  });
}

test('the playground without a build says how to build it and leaves no repository', async (t) => {
  const { temp, start } = checkout(t);
  const { code, stdout, stderr } = await start('live-world');
  assert.equal(code, 1);
  assert.equal(stdout, '');
  assert.match(stderr, /^[^\n]*npm run build[^\n]*\n$/);
  assert.deepEqual(readdirSync(temp), []);
});

test('the playground removes both clones when the relay fails to start', async (t) => {
  const { temp, start, server } = checkout(t);
  writeFileSync(server, "console.error('relay failed'); process.exitCode = 1;");
  const { code, stderr } = await start('live-world');
  assert.equal(code, 1);
  assert.match(stderr, /relay failed/);
  assert.deepEqual(readdirSync(temp), []);
});

test('Ctrl-C while the relay starts also removes the playground', { skip: process.platform === 'win32' }, async (t) => {
  const { temp, start, server } = checkout(t);
  writeFileSync(server, "process.kill(process.ppid, 'SIGINT');");
  const { stdout } = await start('live-world');
  assert.doesNotMatch(stdout, /playground is ready/);
  assert.deepEqual(readdirSync(temp), []);
});
