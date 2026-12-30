// `coop show --diff` of a new file that was built on a teammate's version (#25).
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { developer, makeWorld, startRelay, waitFor } from './helpers.mjs';

test('show --diff of an adopted new file is the change made on top of it; an ordinary new file is shown whole', async (t) => {
  const world = await makeWorld({ 'README.md': '# app\n' }, ['alice', 'bob']);
  const relay = await startRelay(world.dir, 'token');
  const [alice, bob] = ['alice', 'bob'].map((name) => developer(name, world.clones[name], relay, 'token', { COOP_SHARE_CODE: 'true' }));
  t.after(async () => {
    await alice.stop();
    await bob.stop();
    await relay.stop();
    world.cleanup();
  });
  for (const dev of [alice, bob]) await dev.hook('SessionStart');
  const write = async (dev, other, file, content) => {
    writeFileSync(join(dev.clone, file), content);
    await dev.hook('PostToolUse', { tool: 'Write', file, toolInput: { content } });
    await waitFor(async () => (await other.who()).peers.some((peer) => peer.lights.some((l) => l.path === file)), { what: `${dev.name}'s ${file}` });
  };

  await write(bob, alice, 'new.ts', "export const color = 'red';\nexport const size = 10;\n");
  const adopt = await alice.coop('adopt', 'new.ts', '--from', 'bob');
  assert.equal(adopt.code, 0, adopt.stderr || adopt.stdout);
  await write(alice, bob, 'new.ts', "export const color = 'red';\nexport const size = 12;\n");
  // The second as a route is named in Next.js and SvelteKit: git takes `[` for a pattern.
  const own = ['own.ts', '[id].ts'];
  for (const file of own) await write(alice, bob, file, 'export const mine = 1;\n');

  const diff = await bob.coop('show', 'new.ts', '--from', 'alice', '--diff');
  assert.match(diff.stdout, /what alice changed in new\.ts/);
  assert.match(diff.stdout, /^-export const size = 10;$/m);
  assert.match(diff.stdout, /^\+export const size = 12;$/m);
  assert.doesNotMatch(diff.stdout, /^[+-].*color/m);

  for (const file of own) {
    const whole = await bob.coop('show', file, '--from', 'alice', '--diff');
    assert.match(whole.stdout, /a file that is not on main yet/, file);
    assert.match(whole.stdout, /^export const mine = 1;$/m, file);
  }
});
