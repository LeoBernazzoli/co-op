// Places where co-op runs that are not a person's own laptop: a container, a network disk.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { developer, makeWorld, startRelay, waitFor } from './helpers.mjs';

const FILE = 'src/a.ts';
const TEXT = [...'abcdefghi'].map((name) => `export const ${name} = 1;\n`).join('');
const change = (name) => TEXT.replace(`${name} = 1`, `${name} = 2`);
const edit = (name) => ({ session: name, tool: 'Edit', file: FILE, toolInput: { old_string: `const ${name} = 1;`, new_string: `const ${name} = 3;` } });

async function start(t, more) {
  const world = await makeWorld({ [FILE]: TEXT }, ['alice', 'bob']);
  const relay = await startRelay(world.dir, 'tok');
  const [alice, bob] = ['alice', 'bob'].map((name) => developer(name, world.clones[name], relay, 'tok', { COOP_SHARE_CODE: 'true', ...more[name] }));
  t.after(async () => {
    await alice.stop();
    await bob.stop();
    await relay.stop();
    world.cleanup();
  });
  for (const one of [alice, bob]) await one.hook('SessionStart');
  /** alice's file becomes `text`, by a command. */
  const write = async (text) => {
    writeFileSync(join(alice.clone, FILE), text);
    await alice.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'x' } });
  };
  const touched = async () => (await bob.who()).peers.find((peer) => peer.user === 'alice')?.lights[0]?.touchedAt;
  const stopped = async (name) => (await bob.hook('PreToolUse', edit(name))).json?.hookSpecificOutput?.permissionDecision === 'deny';
  return { write, touched, stopped };
}

test('without a temporary folder that it can write, an edit is tried all the same', async (t) => {
  // Under a file no folder can be made, by nobody and on no system.
  const none = join(import.meta.filename, 'none');
  const { write, touched, stopped } = await start(t, { bob: { TMPDIR: none, TEMP: none, TMP: none } });
  await write(change('c'));
  await waitFor(touched, { what: "alice's change" });
  assert.equal(await stopped('c'), true);
});
