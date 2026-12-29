// What messages.test.mjs and messages-taken.test.mjs share: two files, so that no CI machine waits for all of it.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';

export const CART = 'export function total(items) {\n  let sum = 0\n  for (const i of items) sum += i.price\n  return sum\n}\n\nexport function b() {\n  return 2\n}\n';

/** alice, bob and whoever else is named, sharing their code: `put` writes files, `said` is what an agent is told at a hook, `sees` waits for a file's newest state on the other's board. */
export async function team(t, files, names = ['alice', 'bob'], share = true) {
  const world = await makeWorld(files, names);
  const relay = await startRelay(world.dir, 'tok');
  const devs = names.map((name) => developer(name, world.clones[name], relay, 'tok', { COOP_SHARE_CODE: String(share) }));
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
  const [alice, bob, carol] = devs;
  for (const dev of devs) await waitFor(async () => { const board = await dev.who(); return board.peers.length === names.length - 1 && board.graph.indexed > 0; }, { timeoutMs: 20_000, what: 'all on the board' });
  const sees = async (dev, path, there = true, other = dev === alice ? bob : alice) => {
    const at = (await other.who()).own.find((light) => light.path === path)?.touchedAt;
    await waitFor(async () => {
      const light = (await dev.who()).peers.find((peer) => peer.user === other.name).lights.find((one) => one.kind === 'edit' && one.path === path);
      return there ? light && Math.abs(light.touchedAt - at) < 5 : !light;
    }, { timeoutMs: 20_000, what: `${dev.name} to see ${path}` });
  };
  return { alice, bob, carol, sees };
}

/** Puts what `dev` committed on main, as a pull request does, and brings main into `into`'s branch; `resolve` writes what git could not merge. */
export async function land(dev, into, { squash = false, resolve } = {}) {
  await git(dev.clone, 'push', '-qf', 'origin', 'HEAD');
  const seed = join(dirname(dev.clone), 'seed');
  await git(seed, 'pull', '-q', 'origin', 'main');
  await git(seed, 'fetch', '-q');
  const by = ['-c', 'user.name=S', '-c', 'user.email=s@example.invalid'];
  await git(seed, ...by, 'merge', '-q', ...(squash ? ['--squash'] : ['--no-ff', '--no-edit']), `origin/feat/${dev.name}`);
  if (squash) await git(seed, ...by, 'commit', '-qm', 'squashed');
  await git(seed, 'push', '-q', 'origin', 'HEAD:main');
  await git(into.clone, 'fetch', '-q');
  await git(into.clone, 'merge', '-q', '--no-edit', 'origin/main').catch(() => resolve());
}
export const prompt = (session) => ['UserPromptSubmit', { session, prompt: 'go on' }];
export const offline = async (dev, seenBy) => {
  await dev.stop();
  await waitFor(async () => !(await seenBy.who()).peers.find((peer) => peer.user === dev.name)?.online, { what: `${dev.name} to go offline` });
};
