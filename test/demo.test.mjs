// scripts/demo.mjs, which is what a newcomer sees of co-op first: it runs to its end whatever the settings of who starts
// it, and leaves nothing behind, also when it is interrupted.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { removeTree } from './helpers.mjs';

const DEMO = fileURLToPath(new URL('../scripts/demo.mjs', import.meta.url));
let dir;
let temp;
let env;

before(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), 'coop-test-'));
  temp = join(dir, 'temp');
  const home = join(dir, 'home');
  for (const folder of [temp, join(home, '.coop')]) mkdirSync(folder, { recursive: true });
  // Settings with which the merges and co-op would end in another way, if the demo read them.
  writeFileSync(join(home, '.gitconfig'), '[merge]\n\tff = only\n');
  writeFileSync(join(home, '.coop', 'config.json'), 'not a configuration');
  env = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: temp, TEMP: temp, TMP: temp, GIT_DIR: join(dir, 'nowhere'), COOP_SERVER: 'ws://127.0.0.1:9', COOP_SHARE_CODE: 'false', COOP_ADOPT: 'false' };
});
after(() => removeTree(dir));

/** Runs the demo; `onOutput` gets the process and what it has printed so far. */
function demo(onOutput = () => {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [DEMO], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk) => {
        output += chunk;
        onOutput(child, output);
      });
    }
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });
}

test('the same merge conflicts with git alone and is clean with co-op, and nothing is left behind', async () => {
  const { code, output } = await demo();
  assert.equal(code, 0, output);
  const words = output.replace(/\n {2}\| /g, ' ');
  const story = [
    /\$ git merge feat\/jonas .*CONFLICT \(content\)/s,
    /<<<<<<< HEAD/,
    /coop: stop before editing src\/total\.js\./,
    /\$ coop adopt --all --from maya .*your branch now builds on maya's/s,
    /\$ coop restack .*merged origin\/main into your branch/s,
    /\$ git merge feat\/jonas .*Fast-forward/s,
    /return order\.price - order\.discount \+ order\.shipping;/,
  ];
  let from = 0;
  for (const part of story) {
    const found = part.exec(words.slice(from));
    assert.ok(found, `${part} in its place in:\n${output}`);
    from += found.index;
  }
  assert.ok(output.split('\n').every((line) => line.length <= 80), 'it fits a terminal');
  assert.deepEqual(readdirSync(temp), []);
});

// Windows has no signal to send: there kill() ends the process at once.
test('interrupted, it stops its daemons and its relay and deletes its folder', { skip: process.platform === 'win32' }, async () => {
  let pids;
  const { code, output } = await demo((child, printed) => {
    if (pids || !/^3\. /m.test(printed)) return;
    const world = join(temp, readdirSync(temp)[0]);
    const clones = join(world, readdirSync(world).find((name) => name.startsWith('coop-test-')));
    pids = ['maya', 'jonas'].map((name) => JSON.parse(readFileSync(join(clones, name, '.git', 'coop', 'daemon.json'), 'utf8')).pid);
    child.kill('SIGINT');
  });
  assert.equal(code, 130, output);
  assert.doesNotMatch(output, /^5\. /m);
  assert.deepEqual(readdirSync(temp), []);
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});
