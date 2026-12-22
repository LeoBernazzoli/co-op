// More source files than the code graph reads: `coop status` says so.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { developer, git, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

test('coop status says how many source files the code graph left out', async (t) => {
  const world = await makeWorld({ 'README.md': '# Large\n' }, ['bob']);
  const { bob } = world.clones;
  const relay = await startRelay(world.dir, 'limit-test');
  const dev = developer('bob', bob, relay, 'limit-test');
  t.after(async () => {
    await dev.stop();
    await relay.stop();
    world.cleanup();
  });
  // In git's index only, as in a sparse checkout: no file is written.
  const blob = (await git(bob, 'rev-parse', 'HEAD:README.md')).trim();
  const paths = Array.from({ length: 8003 }, (_, i) => `src/f${i}.ts\n`);
  const index = async (args, input) => assert.equal((await run('git', ['update-index', ...args], { cwd: bob, input })).code, 0);
  await index(['--index-info'], paths.map((path) => `100644 ${blob}\t${path}`).join(''));
  await index(['--skip-worktree', '--stdin'], paths.join(''));
  await git(bob, 'commit', '--quiet', '-m', 'many files');
  await git(bob, 'push', '--quiet', 'origin', 'HEAD:main');

  const line = await waitFor(async () => /^graph: .* read.*$/m.exec((await dev.coop('status')).stdout)?.[0].match(/.*: +8000 .*/)?.[0], { what: 'the graph', timeoutMs: 20_000 });
  assert.equal(line, 'graph:   8000 of 8003 source files read (3 left out: co-op reads at most 8000)');
});
