// What agents are told is still true when they hear it, and is said once and short (#218).
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';

const CART = 'export function total(items) {\n  let sum = 0\n  for (const i of items) sum += i.price\n  return sum\n}\n\nexport function b() {\n  return 2\n}\n';

/** alice and bob, sharing their code: `put` writes files, `said` is what an agent is told at a hook, `sees` waits for a file's newest state on the other's board. */
async function team(t, files) {
  const world = await makeWorld(files, ['alice', 'bob']);
  const relay = await startRelay(world.dir, 'tok');
  const devs = ['alice', 'bob'].map((name) => developer(name, world.clones[name], relay, 'tok', { COOP_SHARE_CODE: 'true' }));
  t.after(async () => {
    await Promise.allSettled(devs.map((dev) => dev.stop()));
    await relay.stop();
    world.cleanup();
  });
  for (const dev of devs) {
    await dev.hook('SessionStart');
    dev.put = async (changed) => {
      for (const [path, text] of Object.entries(changed)) {
        mkdirSync(dirname(join(dev.clone, path)), { recursive: true });
        writeFileSync(join(dev.clone, path), text);
      }
      return (await dev.who()).own;
    };
    dev.said = async (event = 'PostToolUse', input = { tool: 'Bash' }) => {
      const { json } = await dev.hook(event, input);
      return json?.reason ?? json?.hookSpecificOutput?.additionalContext ?? '';
    };
    dev.heard = (what, input) => {
      let all = '';
      return waitFor(async () => what.test((all += `${await dev.said('PostToolUse', { tool: 'Bash', ...input })}\n`)) && all, { timeoutMs: 20_000, what: `${dev.name} to hear ${what}` });
    };
    dev.adopt = async (...args) => {
      const { code, stdout, stderr } = await dev.coop('adopt', ...args);
      assert.equal(code, 0, stderr);
      return stdout;
    };
  }
  const [alice, bob] = devs;
  for (const dev of devs) await waitFor(async () => { const board = await dev.who(); return board.peers.length === 1 && board.graph.indexed > 0; }, { timeoutMs: 20_000, what: 'both on the board' });
  const sees = async (dev, path, there = true) => {
    const other = dev === alice ? bob : alice;
    const at = (await other.who()).own.find((light) => light.path === path)?.touchedAt;
    await waitFor(async () => {
      const light = (await dev.who()).peers[0].lights.find((one) => one.kind === 'edit' && one.path === path);
      return there ? light && Math.abs(light.touchedAt - at) < 5 : !light;
    }, { timeoutMs: 20_000, what: `${dev.name} to see ${path}` });
  };
  return { alice, bob, sees };
}

test('a teammate whose branch is built on this one follows its names: only they are held', async (t) => {
  const { alice, bob, sees } = await team(t, { 'src/cart.ts': CART, 'src/fmt.ts': 'export function money(n: number) {\n  return "$" + n\n}\n' });
  await alice.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 7') });
  await sees(bob, 'src/cart.ts');
  await bob.adopt('--all', '--from', 'alice');
  await alice.heard(/bob now builds on your unmerged version/);
  await alice.put({ 'src/label.ts': "import { money } from './fmt'\nexport const label = money(3)\n" });
  await sees(bob, 'src/label.ts');
  await bob.put({ 'src/fmt.ts': 'export function price(n: number) {\n  return "$" + n\n}\n' });
  await sees(alice, 'src/fmt.ts');

  assert.equal(await alice.said('Stop'), '', 'nothing here is hers to do');
  const told = await alice.said('PreToolUse', { tool: 'Edit', file: 'src/label.ts', toolInput: { old_string: 'money(3)', new_string: 'money(4)' } });
  assert.match(told, /src\/label\.ts uses `money`, which bob's unmerged src\/fmt\.ts no longer has\. Their branch is built on yours, so this is theirs to bring up to date: keep your names/);
  assert.doesNotMatch(told, /settle it|Tell your user/);
  assert.match(await bob.said('Stop'), /alice's unmerged src\/label\.ts uses `money`, which your src\/fmt\.ts no longer has.*only you can still fix this/s);
});
