// What is typed after `coop`: options it does not have, --help, and files named from a subfolder (#215).
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { COOP, developer, git, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'cli-token';
const FILES = { 'src/a.ts': 'export const a = 1;\n', 'src/a.css': 'a {}\n', 'src/gone.css': 'b {}\n', 'b.ts': 'export const b = 1;\n', 'src/b.ts': 'export const inner = 1;\n' };

let world;
let relay;
let alice;
let bob;
const env = () => ({ COOP_SERVER: relay.url, COOP_TOKEN: TOKEN, COOP_USER: 'bob', COOP_SHARE_CODE: 'true' });
/** A command of bob's, run in `src/`. */
const inSrc = (...args) => run(process.execPath, [COOP, ...args], { cwd: join(world.clones.bob, 'src'), env: env() });
const write = (dev, file, text) => writeFileSync(join(dev.clone, file), text);

before(async () => {
  world = await makeWorld(FILES, ['alice', 'bob']);
  relay = await startRelay(world.dir, TOKEN);
  alice = developer('alice', world.clones.alice, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  bob = developer('bob', world.clones.bob, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  write(alice, 'src/a.ts', 'export const a = 2;\n');
  write(alice, 'src/a.css', 'a { color: red }\n');
  write(alice, 'src/gone.css', 'b { color: red }\n');
  write(alice, 'src/theirs.css', 'c {}\n');
  write(bob, 'src/a.ts', 'export const a = 3;\n');
  for (const dev of [alice, bob]) await dev.hook('SessionStart');
  await waitFor(async () => (await bob.who()).peers.some((peer) => peer.lights.length === 4), { what: "alice's changes on the board" });
  assert.equal((await bob.coop('graph', 'src/a.ts')).code, 0);
});

after(async () => {
  for (const dev of [alice, bob]) await dev?.stop();
  await relay?.stop();
  world?.cleanup();
});

test('an option that is not one, or has no value, is refused before anything is done', async () => {
  const head = await git(bob.clone, 'rev-parse', 'HEAD');
  for (const [args, said] of [
    [['adopt', '--all', '--from', 'alice', '--dry-run'], 'unknown option --dry-run'],
    [['adopt', '--all=yes', '--from', 'alice'], '--all takes no value'],
    [['adopt', 'src/a.css', '--from'], '--from needs a value'],
    [['adopt', 'src/a.css', '--from='], '--from needs a value'],
    [['adopt', '--from', '--all'], '--from needs a value'],
    [['restack', '--on', 'x'], 'unknown option --on'],
    [['restack', '-n'], 'unknown option -n'],
    [['show', 'src/a.ts', '--form=alice'], 'unknown option --form'],
    [['merge-check', '--all'], 'unknown option --all'],
    [['msg', 'send', 'alice', 'hi', '--about'], '--about needs a value'],
    ...['who', 'plan', 'graph', 'decisions', 'diff', 'stack', 'view', 'status', 'stop'].map((command) => [[command, '--nope'], 'unknown option --nope']),
  ]) {
    const { code, stdout, stderr } = await bob.coop(...args);
    assert.deepEqual([code, stdout, stderr], [1, '', `coop: ${said} (see coop help)\n`], args.join(' '));
  }
  assert.equal(await git(bob.clone, 'rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(join(bob.clone, 'src/a.css'), 'utf8'), FILES['src/a.css']);
});

test('a value can follow an equals sign', async () => {
  assert.match((await bob.coop('show', 'src/a.ts', '--from=zed')).stderr, /nobody called zed/);
  assert.match((await bob.coop('merge-check', '--from=alice')).stdout, /src\/a\.ts with alice's/);
});

test('--help prints the help and does nothing else, except as a word of a text', async () => {
  const commands = [['restack'], ['adopt', '--all', '--from', 'alice'], ['stop'], ['who'], ['msg'], ['msg', 'send'], ['msg', 'send', 'alice'], ['decide'], ['decide', 'src/a.ts'], ['decisions', 'forget']];
  for (const args of commands) {
    for (const help of ['--help', '-h']) {
      const { code, stdout } = await bob.coop(...args, help);
      assert.equal(code, 0);
      assert.match(stdout, /^coop: a shared board between/, args.join(' '));
    }
  }
  assert.ok(existsSync(join(bob.clone, '.git', 'coop', 'daemon.json')), 'the daemon still runs');
  assert.match((await bob.coop('decisions')).stdout, /^No decisions/);
  assert.match((await bob.coop('decide', 'src/a.ts', '--help', 'and', '--json', 'stay')).stdout, /recorded for src\/a\.ts/);
  await waitFor(async () => /"--help and --json stay"/.test((await bob.coop('decisions')).stdout), { what: 'the decision, whole' });
  assert.equal((await bob.coop('msg', 'send', 'alice', 'use', '--dry-run', 'first', '--about=src/a.ts')).code, 0);
  assert.match(await waitFor(async () => /.*dry-run.*/.exec((await alice.coop('msg', 'inbox')).stdout)?.[0], { what: 'the note' }), /about src\/a\.ts.*"use --dry-run first"/);
});
