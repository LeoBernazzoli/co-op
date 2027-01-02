// `coop-server install` (#138). Nothing is installed here: the platform's own command is a stand-in, the only
// program on the PATH, that starts what the service's file says; home is a temporary folder.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { addressOf, launchdPlist, systemdUnit } from '../packages/server/src/service.ts';
import { SERVER, removeTree, run, waitFor } from './helpers.mjs';

const MAC = process.platform === 'darwin';
const supported = MAC || process.platform === 'linux';
const skip = !supported && 'install covers macOS and Linux';

const STAND_IN = String.raw`
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
const [dir, program, ...args] = process.argv.slice(2);
appendFileSync(dir + '/calls', [program, ...args].join(' ') + '\n');
const pid = dir + '/pid';
const starts = args.includes('bootstrap') || (program === 'systemctl' && args.includes('enable'));
if (starts && existsSync(dir + '/refuses')) process.exit(1);
const inPlist = (file) => JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' })).ProgramArguments;
const inUnit = (file) =>
  [.../^ExecStart=(.*)$/m.exec(readFileSync(file, 'utf8'))[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1].replace(/([$%])\1/g, '$1').replace(/\\(.)/g, '$1'));
if (args.includes('print') && !existsSync(pid)) process.exit(1);
if (args.includes('show')) console.log(existsSync(pid) ? 'active' : 'inactive');
if (args.includes('bootout') || args.includes('disable')) {
  if (!existsSync(pid) || existsSync(dir + '/stays')) process.exit(1);
  process.kill(Number(readFileSync(pid, 'utf8')));
  rmSync(pid);
} else if (starts) {
  const command = program === 'launchctl' ? inPlist(args.at(-1)) : inUnit(process.env.HOME + '/.config/systemd/user/coop-server.service');
  const log = openSync(dir + '/log', 'a');
  const child = spawn(command[0], command.slice(1), { detached: true, stdio: ['ignore', log, log] });
  writeFileSync(pid, String(child.pid));
  child.unref();
}
`;

const freePort = () =>
  new Promise((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(String(port)));
    });
  });

function machine(t) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'coop-service-'));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'stand-in.mjs'), STAND_IN);
  for (const program of ['launchctl', 'systemctl', 'loginctl']) {
    writeFileSync(join(bin, program), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, 'stand-in.mjs')}" "${bin}" ${program} "$@"\n`);
    chmodSync(join(bin, program), 0o755);
  }
  const pid = () => (existsSync(join(bin, 'pid')) ? Number(readFileSync(join(bin, 'pid'), 'utf8')) : 0);
  t.after(() => {
    if (pid()) process.kill(pid());
    removeTree(home);
  });
  const env = { HOME: home, USERPROFILE: home, PATH: bin, XDG_CONFIG_HOME: '', COOP_TOKEN: '', COOP_DB: '', COOP_ADDRESS: '', COOP_PORT: '', COOP_HOST: '', COOP_TLS_CERT: '', COOP_TLS_KEY: '', NODE_NO_WARNINGS: '1' };
  return {
    home,
    env,
    pid,
    file: MAC ? join(home, 'Library/LaunchAgents/io.github.leobernazzoli.coop-server.plist') : join(home, '.config/systemd/user/coop-server.service'),
    calls: () => readFileSync(join(bin, 'calls'), 'utf8'),
    log: () => readFileSync(join(bin, 'log'), 'utf8'),
    server: (...args) => run(process.execPath, [SERVER, ...args], { env, cwd: home }),
    installed: (...args) => run(process.execPath, [join(home, '.coop', 'coop-server.cjs'), ...args], { env, cwd: home }),
  };
}

test('install starts the relay, says where everything is, keeps its options and people when run again, and is undone', { skip }, async (t) => {
  const m = machine(t);
  const port = await freePort();
  mkdirSync(join(m.home, 'a & $b %h'));
  const db = join('a & $b %h', 'board.db');
  const first = await m.server('install', '--host', '127.0.0.1', '--port', port, '--db', db);
  assert.equal(first.code, 0, first.stderr);
  for (const said of [`ws://127.0.0.1:${port}\n`, m.file, join(m.home, '.coop', 'coop-server.cjs'), join(m.home, '.coop', 'service.json'), join(m.home, db)]) assert.ok(first.stdout.includes(said), said);
  if (MAC) execFileSync('/usr/bin/plutil', ['-lint', m.file]);
  // Written after the port answers, which is all that install waits for.
  await waitFor(() => /only people who were invited get in/.test(m.log()), { what: 'nobody invited yet, and it is not open' });
  assert.equal(statSync(join(m.home, '.coop')).mode & 0o077, 0);

  // Its address and database are known from then on.
  const invite = await m.installed('invite', 'maya', '--repo', 'github.com/acme/shop');
  assert.match(invite.stdout, new RegExp(`^ws://127\\.0\\.0\\.1:${port}#[\\w-]{43}\\n$`));

  // Again, without options, from the installed copy and from a new one: the same relay, replaced.
  for (const again of [m.installed, m.server]) {
    const before = m.pid();
    const unit = readFileSync(m.file, 'utf8');
    const second = await again('install');
    assert.equal(second.code, 0, second.stderr);
    assert.notEqual(m.pid(), before);
    assert.equal(readFileSync(m.file, 'utf8'), unit);
    assert.match((await m.installed('people')).stdout, /^maya\n/);
  }
  const moved = await m.installed('install', '--address', 'wss://relay.example.com');
  assert.match(moved.stdout, /address +wss:\/\/relay\.example\.com\n/);
  assert.match((await m.installed('invite', 'zoe', '--repo', 'github.com/acme/shop')).stdout, /^wss:\/\/relay\.example\.com#/);

  const undone = await m.installed('uninstall');
  assert.equal(undone.code, 0, undone.stderr);
  await waitFor(() => fetch(`http://127.0.0.1:${port}/health`).then(() => false, () => true), { what: 'the relay to stop' });
  for (const path of [m.file, join(m.home, '.coop', 'service.json'), join(m.home, '.coop', 'coop-server.cjs')]) assert.ok(!existsSync(path), path);
  assert.ok(undone.stdout.includes(join(m.home, db)) && existsSync(join(m.home, db)));
  assert.match((await m.server('uninstall')).stderr, /nothing to uninstall/);
  assert.match(m.calls(), MAC ? /launchctl bootstrap gui\/\d+ / : /systemctl --user enable --now coop-server/);
});

test('#813: install keeps the whole path of a database given with ~/', { skip }, async (t) => {
  const m = machine(t);
  const made = await m.server('install', '--host', '127.0.0.1', '--port', await freePort(), '--db=~/board.db');
  assert.equal(made.code, 0, made.stderr);
  assert.equal(JSON.parse(readFileSync(join(m.home, '.coop', 'service.json'), 'utf8')).db, join(m.home, 'board.db'));
  assert.ok(!existsSync(join(m.home, '~')));
});

test('install refuses what would not work, and leaves nothing behind', { skip }, async (t) => {
  const m = machine(t);
  const busy = createServer();
  await new Promise((resolve) => busy.listen(0, '127.0.0.1', resolve));
  t.after(() => busy.close());
  const refused = async (pattern, ...args) => {
    const { code, stderr } = await m.server('install', '--host', '127.0.0.1', ...args);
    assert.equal(code, 1);
    assert.match(stderr, pattern);
    assert.ok(!existsSync(m.file) && !existsSync(join(m.home, '.coop')));
  };
  await refused(/port \d+ is in use/, '--port', String(busy.address().port));
  // #811: nothing uses these. Root may listen on 443; no machine has 203.0.113.5, which is kept for examples.
  if (process.getuid() !== 0) await refused(/this user may not listen on port 443: .*another --port/, '--port', '443');
  await refused(/--host 203\.0\.113\.5 is not an address of this machine.* --address ws:\/\/203\.0\.113\.5:7667\n$/, '--host', '203.0.113.5');
  await refused(/unset COOP_TOKEN/, '--token', 'x');
  await refused(/--port that stays the same/, '--port', '0');
  await refused(/cannot read the TLS certificate/, '--tls-cert', 'nope', '--tls-key', 'nope');
  await refused(/--address/, '--address', 'http://relay');
  await refused(/options only/, 'relay');
});

test('an install that cannot work leaves the relay that runs as it is', { skip }, async (t) => {
  const m = machine(t);
  const port = await freePort();
  assert.equal((await m.server('install', '--host', '127.0.0.1', '--port', port)).code, 0);
  const settings = () => readFileSync(join(m.home, '.coop', 'service.json'), 'utf8');
  const [before, pid] = [settings(), m.pid()];
  const refused = async (pattern, ...args) => {
    const { code, stderr } = await m.server('install', ...args);
    assert.equal(code, 1);
    assert.match(stderr, pattern);
    assert.equal(settings(), before);
    await waitFor(() => fetch(`http://127.0.0.1:${port}/health`).then((answer) => answer.ok, () => false), { what: 'the relay to answer' });
  };
  const listen = async (at, host) => {
    const busy = createServer();
    await new Promise((resolve, reject) => busy.once('error', reject).listen(at, host, resolve));
    t.after(() => busy.close());
    return String(busy.address().port);
  };
  await refused(/port \d+ is in use/, '--port', await listen(0, '127.0.0.1'));
  writeFileSync(join(m.home, 'bad.pem'), 'not a certificate');
  await refused(/do not load as a pair/, '--tls-cert', 'bad.pem', '--tls-key', 'bad.pem', '--address', 'wss://relay.example.com');
  if (process.getuid() !== 0) await refused(/this user may not listen on port 443/, '--port', '443');
  // On the port the relay itself has: no reason to stop it and see.
  await refused(/--host 203\.0\.113\.5 is not an address of this machine/, '--host', '203.0.113.5');
  assert.equal(m.pid(), pid, 'it was not even stopped');

  // The same port on another address: only known once the relay, which may hold it itself, is stopped.
  await listen(Number(port), '::1');
  await refused(/port \d+ is in use/, '--host', '::1');
});

test('an update that fails leaves the relay that ran as it was, and says when it could not', { skip: skip || (process.getuid() === 0 && 'root writes everywhere') }, async (t) => {
  const m = machine(t);
  const port = await freePort();
  const coop = join(m.home, '.coop');
  const units = dirname(m.file);
  assert.equal((await m.server('install', '--host', '127.0.0.1', '--port', port)).code, 0);
  assert.equal((await m.installed('invite', 'maya', '--repo', 'github.com/acme/shop')).code, 0);
  const files = () => [join(coop, 'coop-server.cjs'), join(coop, 'service.json'), m.file].map((path) => readFileSync(path, 'utf8'));
  const before = files();
  // It installs, and ends at once when it is started.
  const newer = join(m.home, 'newer.cjs');
  writeFileSync(newer, readFileSync(SERVER, 'utf8').replace('\n', "\nif (!process.argv.includes('install')) { console.error('newer: broken'); process.exit(1); }\n"));
  const update = () => run(process.execPath, [newer, 'install', '--offline-ttl-hours', '5'], { env: m.env, cwd: m.home });
  const asBefore = async (pid) => {
    assert.ok((await fetch(`http://127.0.0.1:${port}/health`)).ok);
    if (pid) assert.equal(m.pid(), pid, 'it was not even stopped');
    assert.deepEqual(files(), before);
    assert.deepEqual([...readdirSync(coop), ...readdirSync(units)].filter((name) => /\.(new|old)$/.test(name)), []);
    assert.match((await m.installed('people')).stdout, /^maya\n/);
  };

  // Each of the two folders cannot be written: known before anything is stopped.
  const pid = m.pid();
  for (const folder of [coop, units]) {
    chmodSync(folder, 0o500);
    const { code, stderr } = await update();
    chmodSync(folder, 0o700);
    assert.equal(code, 1);
    assert.match(stderr, /EACCES/);
    await asBefore(pid);
  }
  chmodSync(units, 0o500);
  assert.equal((await m.server('install')).code, 0, 'the same options: nothing to write there');
  chmodSync(units, 0o700);
  await asBefore();

  const broken = await update();
  assert.equal(broken.code, 1);
  assert.match(broken.stderr, /the new relay does not answer on port \d+: its log says why .*\nNothing was changed: the relay that ran before runs again\.\n$/);
  assert.match(m.log(), /newer: broken/);
  await asBefore();

  // Neither starts: what it says to do by hand brings the old one back.
  writeFileSync(join(m.home, 'bin', 'refuses'), '');
  const neither = await update();
  assert.equal(neither.code, 1);
  assert.match(neither.stderr, /failed: .*\nThe relay that ran before did not come back, and your team has none now: .* failed: .*\nOnce that is solved, start it again: node .*coop-server\.cjs install\n$/);
  rmSync(join(m.home, 'bin', 'refuses'));
  assert.equal((await m.installed('install')).code, 0);
  await asBefore();
});

test('without a systemd that answers, install says what to start by hand, and changes nothing', { skip: process.platform !== 'linux' && 'systemd is on Linux' }, async (t) => {
  const m = machine(t);
  const systemctl = join(m.home, 'bin', 'systemctl');
  const working = readFileSync(systemctl);
  const silent = () => writeFileSync(systemctl, '#!/bin/sh\necho "Failed to connect to bus: No medium found" >&2\nexit 1\n');
  const port = await freePort();
  const refused = async (why) => {
    const { code, stderr } = await m.server('install', '--host', '127.0.0.1', '--port', port);
    assert.equal(code, 1);
    assert.match(stderr, why);
    assert.match(stderr, /--host 0\.0\.0\.0 --invited-only/);
  };
  silent();
  await refused(/No medium found/);
  rmSync(systemctl);
  await refused(/ENOENT/);
  assert.ok(!existsSync(m.file) && !existsSync(join(m.home, '.coop')));

  // A relay that runs already is not stopped.
  writeFileSync(systemctl, working, { mode: 0o755 });
  assert.equal((await m.server('install', '--host', '127.0.0.1', '--port', port)).code, 0);
  const pid = m.pid();
  silent();
  await refused(/No medium found/);
  assert.equal(m.pid(), pid);
  assert.ok((await fetch(`http://127.0.0.1:${port}/health`)).ok);
  writeFileSync(systemctl, working);
});

test('uninstall does not say that a relay was stopped which goes on, and removes nothing (#821)', { skip }, async (t) => {
  const m = machine(t);
  const port = await freePort();
  assert.equal((await m.server('install', '--host', '127.0.0.1', '--port', port)).code, 0);
  const files = [m.file, join(m.home, '.coop', 'service.json'), join(m.home, '.coop', 'coop-server.cjs')];
  const refused = async (why) => {
    const { code, stdout, stderr } = await m.installed('uninstall');
    assert.deepEqual([code, stdout], [1, ''], stderr);
    assert.match(stderr, why);
    assert.ok((await fetch(`http://127.0.0.1:${port}/health`)).ok, 'the relay goes on');
    for (const path of files) assert.ok(existsSync(path), path);
  };
  const stays = join(m.home, 'bin', 'stays');
  writeFileSync(stays, '');
  await refused(MAC ? /still runs.*`launchctl bootout gui\/\d+\/\S+`.*run uninstall again/ : /still runs.*`systemctl --user stop coop-server`.*run uninstall again/);
  rmSync(stays);
  if (!MAC) {
    const systemctl = join(m.home, 'bin', 'systemctl');
    const working = readFileSync(systemctl);
    writeFileSync(systemctl, '#!/bin/sh\necho "Failed to connect to bus: No medium found" >&2\nexit 1\n');
    await refused(/does not answer this user .*No medium found.*Nothing was changed/);
    writeFileSync(systemctl, working);
  }

  const undone = await m.installed('uninstall');
  assert.equal(undone.code, 0, undone.stderr);
  for (const path of files) assert.ok(!existsSync(path), path);
});

test('a service that does not run is uninstalled, also when another program has its port', { skip }, async (t) => {
  const m = machine(t);
  const port = await freePort();
  const health = () => fetch(`http://127.0.0.1:${port}/health`).then(() => true, () => false);
  assert.equal((await m.server('install', '--host', '127.0.0.1', '--port', port)).code, 0);
  process.kill(m.pid());
  rmSync(join(m.home, 'bin', 'pid'));
  await waitFor(async () => !(await health()), { what: 'the relay to stop' });
  const other = createServer();
  await new Promise((resolve, reject) => other.once('error', reject).listen(Number(port), '127.0.0.1', resolve));
  t.after(() => other.close());
  const { code, stderr } = await m.installed('uninstall');
  assert.equal(code, 0, stderr);
  assert.ok(!existsSync(m.file) && !existsSync(join(m.home, '.coop', 'service.json')));
});

test('a read-only copy of the program is replaced by the next install', { skip }, async (t) => {
  const m = machine(t);
  const program = join(m.home, 'download.cjs');
  copyFileSync(SERVER, program);
  chmodSync(program, 0o444);
  const install = (...args) => run(process.execPath, [program, 'install', ...args], { env: m.env, cwd: m.home });
  assert.equal((await install('--host', '127.0.0.1', '--port', await freePort())).code, 0);
  const again = await install();
  assert.equal(again.code, 0, again.stderr);
});

test('a settings file that is not whole is named with the way out, and no command goes on without it (#783)', async (t) => {
  const m = machine(t);
  const coop = join(m.home, '.coop');
  const settings = join(coop, 'service.json');
  const db = join(m.home, 'board.db');
  const invite = (name) => m.server('invite', name, '--repo', 'github.com/acme/shop');
  mkdirSync(coop);
  // As an editor on Windows saves it, with a byte order mark: what is in it counts.
  writeFileSync(settings, `\uFEFF${JSON.stringify({ db, address: 'wss://relay.example.com' })}`);
  assert.match((await invite('maya')).stdout, /^wss:\/\/relay\.example\.com#/);
  assert.match((await m.server('people')).stdout, /^maya\n/);

  const refused = async (...args) => {
    const { code, stdout, stderr } = await m.server(...args);
    assert.deepEqual([code, stdout], [1, ''], args[0]);
    assert.ok(stderr.startsWith(`coop-server: ${settings} `) && /the options the relay was installed with.*correct it, or delete it and run `install` again with those options\n$/.test(stderr), stderr);
    assert.deepEqual(readdirSync(coop), ['service.json'], `${args[0]} made or removed a file`);
  };
  for (const text of ['', '{ "port": "7667", }', 'null', '["--port", "7667"]']) {
    writeFileSync(settings, text);
    await refused('people');
    assert.equal(readFileSync(settings, 'utf8'), text);
  }
  for (const args of [['invite', 'zoe', '--repo', 'github.com/acme/shop'], ['allow', 'maya', '--repo', 'github.com/acme/docs'], ['remove', 'maya'], ['install'], ['uninstall']]) await refused(...args);
  assert.ok(!existsSync(join(m.home, 'bin', 'calls')), 'no service was touched');
  // A folder in its place cannot be read, on any system.
  rmSync(settings);
  mkdirSync(settings);
  await refused('people');

  rmSync(settings, { recursive: true });
  assert.match((await m.server('people', '--db', db)).stdout, /^maya\n[^]*acme\/shop\n(?![^]*acme\/docs)/, 'without the file as before, and nothing was changed');
});

test("the service does not name fnm's folder of one shell, which goes away", { skip }, async (t) => {
  const m = machine(t);
  mkdirSync(join(m.home, 'fnm_multishells'));
  const shell = join(m.home, 'fnm_multishells', '42_17');
  symlinkSync(dirname(dirname(process.execPath)), shell);
  const env = { ...m.env, PATH: `${join(shell, 'bin')}:${m.env.PATH}` };
  const { code, stderr } = await run(process.execPath, [SERVER, 'install', '--host', '127.0.0.1', '--port', await freePort()], { env, cwd: m.home });
  assert.equal(code, 0, stderr);
  assert.doesNotMatch(readFileSync(m.file, 'utf8'), /fnm_multishells/);
});

test("each platform's file says what to run, whatever the paths hold", () => {
  const command = ['/opt/n ode/bin/node', '/home/a"b\\c/%h/$HOME/<&>.cjs', '--port', '7667'];
  assert.match(systemdUnit(command), /^ExecStart="\/opt\/n ode\/bin\/node" "\/home\/a\\"b\\\\c\/%%h\/\$\$HOME\/<&>\.cjs" "--port" "7667"$/m);
  const plist = launchdPlist(command, '/tmp/<log>');
  if (MAC) {
    const read = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { input: plist, encoding: 'utf8' });
    assert.equal(read.status, 0, read.stderr);
    assert.deepEqual(JSON.parse(read.stdout).ProgramArguments, command);
  } else assert.match(plist, /<string>\/home\/a"b\\c\/%h\/\$HOME\/&lt;&amp;&gt;\.cjs<\/string>/);
});

test('install says at its end that the certificate comes without the one that signed it (#1096)', { skip }, async (t) => {
  const m = machine(t);
  const port = await freePort();
  const openssl = (args) => execFileSync('openssl', args.split(' '), { cwd: m.home, stdio: 'ignore' });
  openssl('req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj /CN=authority -keyout authority.key.pem -out authority.pem');
  openssl('req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=localhost -keyout key.pem -out request.pem');
  writeFileSync(join(m.home, 'names.txt'), 'subjectAltName=DNS:localhost\n');
  openssl('x509 -req -in request.pem -CA authority.pem -CAkey authority.key.pem -CAcreateserial -days 1 -extfile names.txt -out cert.pem');
  writeFileSync(join(m.home, 'fullchain.pem'), readFileSync(join(m.home, 'cert.pem'), 'utf8') + readFileSync(join(m.home, 'authority.pem'), 'utf8'));
  const install = (cert) => m.server('install', '--host', '127.0.0.1', '--port', port, '--address', `wss://localhost:${port}`, '--tls-cert', cert, '--tls-key', 'key.pem');
  const alone = await install('cert.pem');
  assert.equal(alone.code, 0, alone.stderr);
  assert.match(alone.stdout, /\nwarning: [^\n]*fullchain\.pem[^\n]*\n$/);
  const whole = await install('fullchain.pem');
  assert.equal(whole.code, 0, whole.stderr);
  assert.doesNotMatch(whole.stdout, /warning/);
});

test('install takes no address at which the relay cannot answer (#851)', { skip }, async (t) => {
  const m = machine(t);
  const port = await freePort();
  const install = (...args) => m.server('install', '--host', '127.0.0.1', ...args);
  execFileSync('openssl', 'req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj /CN=localhost -addext subjectAltName=DNS:localhost -keyout key.pem -out cert.pem'.split(' '), { cwd: m.home, stdio: 'ignore' });
  const tls = ['--tls-cert', 'cert.pem', '--tls-key', 'key.pem'];
  assert.equal((await install('--port', port, '--address', `ws://localhost:${port}`)).code, 0);
  // The address of before is kept, and the relay now speaks wss://.
  const plain = await install(...tls);
  assert.equal(plain.code, 1, 'ws:// with a certificate');
  assert.match(plain.stderr, /--address wss:\/\/localhost:/);
  const other = await install(...tls, '--address', `wss://127.0.0.1:${port}`);
  assert.equal(other.code, 1, 'a certificate for another name');
  assert.match(other.stderr, /DNS:localhost/);
  assert.equal((await install(...tls, '--address', `wss://localhost:${port}`)).code, 0);
  const next = await freePort();
  const moved = await install('--port', next);
  assert.equal(moved.code, 0);
  assert.match(moved.stdout + moved.stderr, new RegExp(`^.*:${port}\\b.*\\b${next}\\b`, 'm'), 'one line says that the address has the old port');
});

test('when network interfaces cannot be listed, an explicit host still works and a wildcard asks for --address (#1105)', async (t) => {
  let calls = 0;
  const refused = () => {
    calls++;
    const error = new Error('A system error occurred: uv_interface_addresses returned Unknown system error 1 (Unknown system error 1)');
    error.code = 'ERR_SYSTEM_ERROR';
    throw error;
  };
  assert.equal(addressOf({ host: '127.0.0.1', port: '7667' }, refused), 'ws://127.0.0.1:7667');
  assert.equal(addressOf({ host: '::1', port: '7667' }, refused), 'ws://[::1]:7667');
  assert.equal(addressOf({ host: '0.0.0.0', port: '7667', address: 'ws://10.0.0.5:7667' }, refused), 'ws://10.0.0.5:7667');
  assert.equal(addressOf({ host: '0.0.0.0', port: '7667', 'tls-cert': 'cert.pem' }, refused), undefined);
  assert.equal(calls, 0, 'non-wildcard hosts, explicit addresses, and TLS do not inspect interfaces');
  assert.equal(addressOf({ host: '0.0.0.0', port: '7667' }, refused), undefined);
  assert.equal(addressOf({ host: '::', port: '7667' }, refused), undefined);
  assert.equal(calls, 2);

  const info = (address, internal = false) => ({ address, netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal, cidr: `${address}/24` });
  assert.equal(
    addressOf({ host: '0.0.0.0', port: '7667' }, () => ({
      lo: [info('127.0.0.1', true)],
      docker0: [info('172.17.0.1')],
      eth0: [info('169.254.1.2'), info('10.0.0.5')],
    })),
    'ws://10.0.0.5:7667',
  );
  assert.equal(addressOf({ host: '0.0.0.0', port: '7667' }, () => ({ lo: [info('127.0.0.1', true)] })), undefined);

  // End-to-end with the bundled server when os.networkInterfaces() throws ERR_SYSTEM_ERROR.
  const m = machine(t);
  const patch = join(m.home, 'no-interfaces.cjs');
  writeFileSync(
    patch,
    "const os = require('node:os');\nos.networkInterfaces = () => { const e = new Error('A system error occurred: uv_interface_addresses returned Unknown system error 1'); e.code = 'ERR_SYSTEM_ERROR'; throw e; };\n",
  );
  const server = (...args) => run(process.execPath, ['-r', patch, SERVER, ...args], { env: m.env, cwd: m.home });

  const coop = join(m.home, '.coop');
  const db = join(m.home, 'board.db');
  mkdirSync(coop);
  writeFileSync(join(coop, 'service.json'), JSON.stringify({ host: '0.0.0.0', port: '7667', db }));
  const noAddr = await server('invite', 'maya', '--repo', 'github.com/acme/shop');
  assert.equal(noAddr.code, 1);
  assert.match(noAddr.stderr, /say where teammates reach the relay: --address/);
  assert.doesNotMatch(noAddr.stderr, /uv_interface_addresses/);
  const withAddr = await server('invite', 'maya', '--repo', 'github.com/acme/shop', '--address', 'ws://10.0.0.5:7667');
  assert.equal(withAddr.code, 0, withAddr.stderr);
  assert.match(withAddr.stdout, /^ws:\/\/10\.0\.0\.5:7667#[\w-]{43}\n$/);
  const listed = await server('people');
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /^maya\n/);
  rmSync(coop, { recursive: true });

  if (supported) {
    const port = await freePort();
    const wildcard = await server('install', '--host', '0.0.0.0', '--port', port);
    assert.equal(wildcard.code, 1);
    assert.match(wildcard.stderr, /say where teammates reach the relay: --address ws:\/\//);
    assert.doesNotMatch(wildcard.stderr, /uv_interface_addresses/);
    assert.ok(!existsSync(m.file) && !existsSync(coop));

    const explicit = await server('install', '--host', '127.0.0.1', '--port', port);
    assert.equal(explicit.code, 0, explicit.stderr);
    assert.ok(explicit.stdout.includes(`ws://127.0.0.1:${port}\n`));
    const invite = await run(process.execPath, ['-r', patch, join(coop, 'coop-server.cjs'), 'invite', 'zoe', '--repo', 'github.com/acme/shop'], { env: m.env, cwd: m.home });
    assert.equal(invite.code, 0, invite.stderr);
    assert.match(invite.stdout, new RegExp(`^ws://127\\.0\\.0\\.1:${port}#[\\w-]{43}\\n$`));
    assert.equal((await run(process.execPath, ['-r', patch, join(coop, 'coop-server.cjs'), 'uninstall'], { env: m.env, cwd: m.home })).code, 0);
  }
});
