// Many files at once, file names, and a daemon that starts, stops or loses its folder (#189).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';

async function start(t, files, { share = true } = {}) {
  const world = await makeWorld(files, ['alice', 'bob']);
  const relay = await startRelay(world.dir, 'tok');
  const env = share ? { COOP_SHARE_CODE: 'true' } : {};
  const [alice, bob] = ['alice', 'bob'].map((name) => developer(name, world.clones[name], relay, 'tok', env));
  t.after(async () => {
    for (const dev of [alice, bob]) await dev.stop();
    await relay.stop();
    world.cleanup();
  });
  for (const dev of [alice, bob]) {
    await dev.hook('SessionStart');
    await waitFor(async () => (await dev.who()).connected, { timeoutMs: 20_000, what: `${dev.name} on the board` });
  }
  return { world, relay, env, alice, bob };
}

const context = ({ json }) => json?.hookSpecificOutput?.additionalContext ?? '';
const seesOf = (dev, user) => async () => ((await dev.who()).peers.find((peer) => peer.user === user)?.lights ?? []).map((light) => light.path);

test('two formatters run over many files: a few conflicts in full, all the others counted, none lost', async (t) => {
  const many = Array.from({ length: 30 }, (_, i) => `src/f${i}.ts`);
  const text = 'export function f() {\n  const a = 1;\n  return a;\n}\n';
  const { alice, bob } = await start(t, Object.fromEntries(many.map((path) => [path, text])));
  for (const path of many) writeFileSync(join(alice.clone, path), text.replaceAll('  ', '\t'));
  await waitFor(async () => (await alice.who()).own.length === 30, { what: "alice's files" });
  await waitFor(async () => (await seesOf(bob, 'alice')()).length === 30, { what: 'bob to see them' });
  for (const path of many) writeFileSync(join(bob.clone, path), text.replaceAll('  ', '    '));

  let told = '';
  let full = 0;
  let counted = 0;
  await waitFor(async () => {
    const said = context(await bob.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'fmt' } }));
    told += said;
    full += said.match(/as you have it now would not merge/g)?.length ?? 0;
    counted += Number(/about alice: (\d+) more files? here would not merge/.exec(said)?.[1] ?? 0);
    return full + counted >= 30;
  }, { timeoutMs: 30_000, what: 'every conflict to be told' });
  assert.deepEqual([full, counted], [4, 26]);
  assert.ok(told.length < 8000, `${told.length} characters`);
  const later = context(await bob.hook('UserPromptSubmit', { session: 'next', prompt: 'go on' }));
  assert.match(later, /about alice: 26 more files here would not merge.*coop merge-check --from alice/);
  assert.ok(later.length < 5000, `${later.length} characters`);

  // The file an agent has just edited is told in full, whatever came before.
  writeFileSync(join(alice.clone, 'src/new.ts'), 'export const hers = 1;\n');
  await alice.who();
  await waitFor(async () => (await seesOf(bob, 'alice')()).includes('src/new.ts'), { what: 'her new file' });
  writeFileSync(join(bob.clone, 'src/new.ts'), 'export const his = 1;\n');
  await waitFor(async () => /src\/new\.ts as you have it now would not merge/.test(context(await bob.hook('PostToolUse', { tool: 'Write', file: 'src/new.ts', toolInput: { content: '' } }))), { what: 'the file just edited' });
});
