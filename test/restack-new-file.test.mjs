import assert from 'node:assert/strict';
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'five-token';
const LINES = Array.from({ length: 12 }, (_, i) => `export const n${i} = ${i};\n`).join('');

/** A relay and a developer for each name, everyone on the board and the code read. */
async function team(files, names, body) {
  const world = await makeWorld(files, names);
  const relay = await startRelay(world.dir, TOKEN);
  const devs = names.map((name) => developer(name, world.clones[name], relay, TOKEN, { COOP_SHARE_CODE: 'true' }));
  const patience = { timeoutMs: 30_000 };
  try {
    for (const dev of devs) await dev.hook('SessionStart');
    await waitFor(async () => (await devs[0].who()).peers.length === names.length - 1, { ...patience, what: 'everyone on the board' });
    for (const dev of devs) await waitFor(async () => (await dev.who()).graph.indexed >= Object.keys(files).length, { ...patience, what: 'the code graph' });
    await body(devs);
  } finally {
    for (const dev of devs) await dev.stop();
    await relay.stop();
    world.cleanup();
  }
}

/** `dev` writes these files, an hour ago, and `others` know. */
async function wrote(dev, files, others) {
  const then = new Date(Date.now() - 3_600_000);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dev.clone, path)), { recursive: true });
    writeFileSync(join(dev.clone, path), text);
    utimesSync(join(dev.clone, path), then, then);
  }
  await dev.who();
  for (const other of others) {
    await waitFor(async () => {
      const lights = (await other.who()).peers.find((peer) => peer.user === dev.name)?.lights ?? [];
      return Object.keys(files).every((path) => lights.some((light) => light.path === path));
    }, { timeoutMs: 30_000, what: `${other.name} to see what ${dev.name} wrote` });
  }
}

test('coop restack names an untracked file in its way (#376), and keeps a new file that a teammate took, when a third branch lands with the same change to another file', async () => {
  await team({ 'src/a.ts': LINES }, ['ann', 'bob', 'cleo'], async ([ann, bob, cleo]) => {
    const same = LINES.replace('n5 = 5', 'n5 = 50');
    await wrote(bob, { 'src/a.ts': same }, [ann]);
    await wrote(ann, { 'src/a.ts': same, 'src/new.ts': LINES }, [cleo]);
    assert.equal((await cleo.coop('adopt', '--all', '--from', 'ann')).code, 0);
    await waitFor(async () => /cleo/.test((await ann.coop('stack')).stdout), { timeoutMs: 30_000, what: 'ann to know that cleo built on her work' });
    writeFileSync(join(bob.clone, 'settings.json'), '{}\n');
    for (const dev of [ann, bob]) {
      await git(dev.clone, 'add', '-A');
      await git(dev.clone, 'commit', '--quiet', '-m', dev.name);
    }
    await git(bob.clone, 'push', '--quiet', 'origin', 'HEAD:main');
    await git(ann.clone, 'fetch', '--quiet');
    writeFileSync(join(ann.clone, 'settings.json'), '{ }\n');
    assert.match((await ann.coop('restack')).stderr, /would be overwritten by merge: settings\.json Please move/);
    rmSync(join(ann.clone, 'settings.json'));
    const { code, stderr } = await ann.coop('restack');
    assert.equal(code, 0, stderr);
    assert.equal((await git(ann.clone, 'ls-files', 'src/new.ts')).trim(), 'src/new.ts');
  });
});
