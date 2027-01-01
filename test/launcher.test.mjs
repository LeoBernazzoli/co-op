import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { COOP, removeTree, run } from './helpers.mjs';

test('coop works through absolute, relative and chained symbolic links', { skip: process.platform === 'win32' }, async (t) => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'coop-launcher-'));
  t.after(() => removeTree(home));
  const plugin = join(home, 'plugin folder');
  const links = join(home, 'links folder');
  mkdirSync(join(plugin, 'bin'), { recursive: true });
  mkdirSync(join(plugin, 'dist'));
  mkdirSync(links);
  const launcher = join(plugin, 'bin', 'coop');
  copyFileSync(join(dirname(COOP), '..', 'bin', 'coop'), launcher);
  copyFileSync(COOP, join(plugin, 'dist', 'coop.mjs'));
  symlinkSync(launcher, join(links, 'absolute'));
  symlinkSync('absolute', join(links, 'chain'));
  symlinkSync('../plugin folder/bin/coop', join(links, 'coop'));
  const parent = join(home, 'parent folder');
  mkdirSync(parent);
  symlinkSync(links, join(parent, 'indirect'));

  const options = { cwd: home, env: { HOME: home, USERPROFILE: home, PATH: links + delimiter + process.env.PATH } };
  for (const [args, code] of [[['version'], 0], [['not a command'], 1]]) {
    const expected = await run(launcher, args, options);
    assert.equal(expected.code, code, expected.stderr);
    if (code === 0) assert.match(expected.stdout, /^\d+\.\d+\.\d+\+/);
    for (const name of ['absolute', 'chain', 'coop']) assert.deepEqual(await run(join(links, name), args, options), expected, name);
    assert.deepEqual(await run(join(parent, 'indirect', 'coop'), args, options), expected, 'symlinked parent');
    assert.deepEqual(await run('sh', ['-c', 'coop "$@"', 'sh', ...args], options), expected, 'PATH');
  }
});
