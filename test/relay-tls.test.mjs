// The relay over TLS, end to end without Claude: two checkouts meet through a
// wss:// relay whose private certificate they trust, and `coop status` says
// in fixed words why a checkout cannot reach a relay over TLS.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect as connectTcp, createServer as createTcpServer } from 'node:net';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { connect } from 'node:tls';
import { SERVER, developer, endProcess, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'tls-token';
const hasOpenssl = spawnSync('openssl', ['version']).status === 0;

let world;
let relay;
let alice;
let bob;
let pki;

/** A self-signed certificate for `names` (for example DNS:localhost), written to dir/<stem>.{cert,key}.pem. */
function certificate(dir, stem, commonName, names, days = 2) {
  const cert = join(dir, `${stem}.cert.pem`);
  const key = join(dir, `${stem}.key.pem`);
  const made = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', String(days),
    '-subj', `/CN=${commonName}`, '-addext', `subjectAltName=${names}`, '-keyout', key, '-out', cert,
  ]);
  assert.equal(made.status, 0, String(made.stderr));
  return { cert, key };
}

/** A relay that starts today and finds its clock `days` ahead three seconds later; what runs once an hour or less often, twice a second. */
const clockAhead = (days) =>
  'data:text/javascript,' +
  encodeURIComponent(
    'const now = Date.now, start = now(), every = setInterval;' +
      `Date.now = () => now() + (now() - start > 3000 ? ${days} * 864e5 : 0);` +
      'globalThis.setInterval = (run, ms, ...rest) => every(run, ms >= 36e5 ? 500 : ms, ...rest);',
  );

/** The common name of the certificate a TLS server presents now. */
function presented(port) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => {
      resolve(socket.getPeerCertificate().subject.CN);
      socket.destroy();
    });
    socket.once('error', reject);
  });
}

const relayLine = async (dev) => /^relay: +(.*)$/m.exec((await dev.coop('status')).stdout)?.[1] ?? '';

before(async () => {
  if (!hasOpenssl) return;
  world = await makeWorld({ 'README.md': '# x\n', 'src/a.ts': 'export const a = 1;\n' }, ['alice', 'bob']);
  pki = {
    relay: certificate(world.dir, 'relay', 'relay', 'DNS:localhost,IP:127.0.0.1'),
    renewed: certificate(world.dir, 'renewed', 'renewed', 'DNS:localhost,IP:127.0.0.1'),
    elsewhere: certificate(world.dir, 'elsewhere', 'elsewhere', 'DNS:relay.example.invalid'),
  };
  // The files the relay reads; replaced by the renewed pair in the SIGHUP test.
  pki.live = { cert: join(world.dir, 'live.cert.pem'), key: join(world.dir, 'live.key.pem') };
  copyFileSync(pki.relay.cert, pki.live.cert);
  copyFileSync(pki.relay.key, pki.live.key);
  relay = await startRelay(world.dir, TOKEN, { tls: pki.live });
  // Trusting the relay's certificate takes nothing from co-op: the environment Claude Code starts with.
  alice = developer('alice', world.clones.alice, relay, TOKEN, { NODE_EXTRA_CA_CERTS: pki.relay.cert });
  bob = developer('bob', world.clones.bob, relay, TOKEN, { NODE_EXTRA_CA_CERTS: pki.relay.cert });
});

after(async () => {
  await alice?.stop();
  await bob?.stop();
  await relay?.stop();
  world?.cleanup();
});

test('two checkouts meet through a wss:// relay whose certificate they trust', { skip: !hasOpenssl && 'needs openssl' }, async () => {
  assert.match(relay.output(), /listening on wss:\/\//);
  assert.doesNotMatch(relay.output(), /warning: plain WebSocket/);
  await alice.hook('SessionStart');
  await bob.hook('SessionStart');
  writeFileSync(join(alice.clone, 'src/a.ts'), 'export const a = 2;\n');
  await alice.hook('PostToolUse', { tool: 'Edit', file: 'src/a.ts' });
  await waitFor(async () => (await bob.who()).peers.find((p) => p.user === 'alice')?.lights.some((l) => l.path === 'src/a.ts'), {
    what: "alice's light to reach bob over TLS",
  });
  assert.equal(await relayLine(bob), `connected to ${relay.url}`);
});

test('status says why a wss:// relay cannot be reached, in fixed words', { skip: !hasOpenssl && 'needs openssl' }, async () => {
  // Bob's next session starts without trusting the certificate: it replaces his daemon, which then cannot get in.
  const untrusting = developer('bob', world.clones.bob, relay, TOKEN);
  await untrusting.hook('SessionStart');
  await waitFor(async () => /not trusted/.test(await relayLine(untrusting)), { what: 'the untrusted certificate to be reported' });
  assert.equal(
    await relayLine(untrusting),
    `NOT connected to ${relay.url}: its TLS certificate is not trusted on this machine (for a private certificate, set NODE_EXTRA_CA_CERTS to its file in the environment your agent starts with) (retrying)`,
  );

  // A trusted certificate, for another name.
  const other = await startRelay(join(world.dir, 'other'), TOKEN, { tls: pki.elsewhere });
  try {
    const misnamed = developer('bob', world.clones.bob, other, TOKEN, { NODE_EXTRA_CA_CERTS: pki.elsewhere.cert });
    await misnamed.hook('SessionStart');
    await waitFor(async () => /another host name/.test(await relayLine(misnamed)), { what: 'the wrong host name to be reported' });
    assert.equal(await relayLine(misnamed), `NOT connected to ${other.url}: its TLS certificate is for another host name (retrying)`);
  } finally {
    await other.stop();
  }

  // The scheme the other way round, both ways.
  const plain = developer('bob', world.clones.bob, { url: `ws://127.0.0.1:${relay.port}` }, TOKEN, { NODE_EXTRA_CA_CERTS: pki.relay.cert });
  await plain.hook('SessionStart');
  await waitFor(async () => /speaks TLS/.test(await relayLine(plain)), { what: 'a ws:// address to a TLS relay to be reported' });
  assert.equal(await relayLine(plain), `NOT connected to ws://127.0.0.1:${relay.port}: it speaks TLS: its address may have to start with wss:// instead of ws:// (retrying)`);

  const cleartext = await startRelay(join(world.dir, 'cleartext'), TOKEN);
  try {
    // A WebSocket takes https:// too, which is what people know.
    for (const scheme of ['wss', 'https']) {
      const secure = developer('bob', world.clones.bob, { url: `${scheme}://localhost:${cleartext.port}` }, TOKEN, { NODE_EXTRA_CA_CERTS: pki.relay.cert });
      await secure.hook('SessionStart');
      await waitFor(async () => /does not speak TLS/.test(await relayLine(secure)), { what: `a ${scheme}:// address to a plain relay to be reported` });
      assert.equal(
        await relayLine(secure),
        `NOT connected to ${scheme}://localhost:${cleartext.port}: it does not speak TLS: its address may have to start with ws:// instead of wss:// (retrying)`,
      );
    }
  } finally {
    await cleartext.stop();
  }

  // Trusting it again brings bob back.
  await bob.hook('SessionStart');
  await waitFor(async () => (await relayLine(bob)) === `connected to ${relay.url}`, { what: 'bob to connect again' });
});

test('on SIGHUP the relay reads a renewed certificate; a pair that does not load leaves the old one', { skip: (!hasOpenssl && 'needs openssl') || (process.platform === 'win32' && 'Windows has no SIGHUP to send: the relay is restarted there') }, async () => {
  assert.equal(await presented(relay.port), 'relay');
  copyFileSync(pki.renewed.cert, pki.live.cert);
  copyFileSync(pki.relay.key, pki.live.key); // the new certificate with the old key: not a pair
  relay.child.kill('SIGHUP');
  await waitFor(() => /not reloaded, the old pair stays/.test(relay.output()), { what: 'the bad pair to be refused' });
  assert.equal(await presented(relay.port), 'relay');

  copyFileSync(pki.renewed.key, pki.live.key);
  relay.child.kill('SIGHUP');
  await waitFor(() => /TLS certificate and key read again: TLS certificate valid until \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/.test(relay.output()), { what: 'the renewed pair and its expiry to be read' });
  assert.equal(await presented(relay.port), 'renewed');
  // Connections open before the renewal carry on.
  assert.equal(await relayLine(alice), `connected to ${relay.url}`);
});

test('the relay refuses half a TLS setup and a pair that does not match, before it listens', { skip: !hasOpenssl && 'needs openssl' }, async () => {
  const db = ['--port', '0', '--token', TOKEN, '--db', ':memory:'];
  const half = await run(process.execPath, [SERVER, ...db, '--tls-cert', pki.relay.cert]);
  assert.equal(half.code, 1);
  assert.match(half.stderr, /--tls-cert and --tls-key go together/);

  const missing = await run(process.execPath, [SERVER, ...db, '--tls-cert', pki.relay.cert, '--tls-key', join(world.dir, 'nope.pem')]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /cannot read the TLS key .*nope\.pem/);

  const mismatched = await run(process.execPath, [SERVER, ...db, '--tls-cert', pki.relay.cert, '--tls-key', pki.renewed.key]);
  assert.equal(mismatched.code, 1);
  assert.match(mismatched.stderr, /do not load as a pair/);
  assert.doesNotMatch(mismatched.stdout, /listening/);
});

test('a plain relay on a network interface warns that the token and code travel unencrypted', async () => {
  const child = spawn(process.execPath, [SERVER, '--host', '0.0.0.0', '--port', '0', '--token', TOKEN, '--db', ':memory:'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  try {
    await waitFor(() => /warning: plain WebSocket on a network interface/.test(output), { what: `the warning: ${output}` });
  } finally {
    await endProcess(child);
  }
});

test('#762: a TLS relay logs certificate validity at start and warns when expired', { skip: !hasOpenssl && 'needs openssl' }, async () => {
  assert.match(relay.output(), /TLS certificate valid until \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);

  const plain = await startRelay(join(world.dir, 'plain-expiry-check'), TOKEN);
  try {
    assert.doesNotMatch(plain.output(), /TLS certificate/);
  } finally {
    await plain.stop();
  }

  const child = spawn(
    process.execPath,
    [
      '--import',
      'data:text/javascript,const now=Date.now;Date.now=()=>now()+3*864e5',
      SERVER,
      '--port',
      '0',
      '--token',
      TOKEN,
      '--db',
      ':memory:',
      '--tls-cert',
      pki.relay.cert,
      '--tls-key',
      pki.relay.key,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  try {
    await waitFor(
      () => /listening on wss:\/\//.test(output) && /warning: TLS certificate expired on/.test(output),
      { what: `expired certificate warning: ${output}` },
    );
    assert.match(output, /nobody can connect until it is renewed/);
    if (process.platform !== 'win32') {
      child.kill('SIGHUP');
      await waitFor(
        () => /TLS certificate and key read again: warning: TLS certificate expired on/.test(output),
        { what: `expired SIGHUP warning: ${output}` },
      );
    }
  } finally {
    await endProcess(child);
  }
});

test('#853: a relay that runs for months warns once a day when its certificate ends soon or has expired', { skip: !hasOpenssl && 'needs openssl' }, async () => {
  const dir = join(world.dir, 'months');
  mkdirSync(dir, { recursive: true });
  const live = { cert: join(dir, 'live.cert.pem'), key: join(dir, 'live.key.pem') };
  // A certificate of six days: its last quarter, a day and a half, is when a relay warns of it, not a fortnight before.
  const six = certificate(world.dir, 'six-days', 'six-days', 'DNS:localhost,IP:127.0.0.1', 6);
  const months = certificate(world.dir, 'months', 'months', 'DNS:localhost,IP:127.0.0.1', 90);
  const day = certificate(world.dir, 'a-day', 'a-day', 'DNS:localhost,IP:127.0.0.1', 1);
  copyFileSync(six.cert, live.cert);
  copyFileSync(six.key, live.key);

  // Five days on, that certificate has about a day left beside a slow clock.
  const child = spawn(
    process.execPath,
    ['--import', clockAhead(5), SERVER, '--port', '0', '--token', TOKEN, '--db', join(dir, 'relay.db'), '--tls-cert', live.cert, '--tls-key', live.key],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const said = (text) => output.split(text).length - 1;
  try {
    await waitFor(() => /TLS certificate valid until \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC, and it ends soon/.test(output), {
      what: `the warning before the certificate ends: ${output}`,
    });
    assert.match(output, /renew the files, then tell the relay: kill -HUP <relay pid> \(on Windows, start it again\)/);

    if (process.platform !== 'win32') {
      // Renewed on disk and read on SIGHUP: the relay goes by the new certificate, good for 90 days, and says no more.
      copyFileSync(months.cert, live.cert);
      copyFileSync(months.key, live.key);
      child.kill('SIGHUP');
      await waitFor(() => /TLS certificate and key read again: TLS certificate valid until/.test(output), { what: `the renewed certificate to be read: ${output}` });
      const warned = said('and it ends soon');
      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert.equal(said('and it ends soon'), warned, `no warning for the renewed certificate: ${output}`);

      // A certificate that ran out meanwhile: the relay says so, and the next day again, with how to tell it about renewed files.
      copyFileSync(day.cert, live.cert);
      copyFileSync(day.key, live.key);
      child.kill('SIGHUP');
      await waitFor(() => /nobody can connect until it is renewed: renew the files, then tell the relay/.test(output), {
        what: `the warning for a certificate that ran out: ${output}`,
      });
      const expiredOnDay = said('nobody can connect until it is renewed: renew the files');
      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert.ok(said('nobody can connect until it is renewed: renew the files') > expiredOnDay, `the warning again the next day: ${output}`);
    }
  } finally {
    await endProcess(child);
  }
});

test('the relay stops at once, whatever connections are open that never became a checkout', { skip: !hasOpenssl && 'needs openssl' }, async () => {
  for (const tls of [undefined, pki.relay]) {
    const stopping = await startRelay(join(world.dir, 'stopping'), TOKEN, { tls });
    const sockets = [];
    for (const text of ['', 'GET /health HTTP/1.1\r\n']) {
      const socket = connectTcp(Number(stopping.port), '127.0.0.1').on('error', () => {});
      await new Promise((resolve) => socket.once('connect', resolve));
      socket.write(text);
      sockets.push(socket);
    }
    // Answered after the others were taken in.
    if (!tls) await fetch(`http://127.0.0.1:${stopping.port}/health`);
    else await presented(stopping.port);
    const stopped = stopping.stop().then(() => true);
    try {
      await waitFor(() => Promise.race([stopped, new Promise((resolve) => setTimeout(resolve, 50))]), { what: `the relay to stop (${tls ? 'wss' : 'ws'})` });
    } finally {
      for (const socket of sockets) socket.destroy();
      await stopped;
    }
  }
});

test("#832: the container's check finds the relay on its port and with its certificate", { skip: !hasOpenssl && 'needs openssl' }, async () => {
  const command = /^HEALTHCHECK .*\\\r?\n +CMD (.+?)\r?$/m.exec(readFileSync(new URL('../deploy/Dockerfile', import.meta.url), 'utf8'))[1];
  assert.ok(command.includes('7667'), command);
  /** Runs the check as Docker does, with the relay on `port`: named by COOP_PORT, or taken for the usual one, which may be in use here. */
  const check = (port, named, tls) =>
    run('sh', ['-c', named ? command : command.replace('7667', port)], {
      env: { COOP_PORT: named ? String(port) : '', COOP_TLS_CERT: tls?.cert ?? '', COOP_TLS_KEY: tls?.key ?? '' },
    });
  const healthy = { code: 0, stdout: '', stderr: '' };
  const unhealthy = { code: 1, stdout: '', stderr: '' };

  // Takes the connection and never answers.
  const sockets = [];
  const silent = createTcpServer((socket) => sockets.push(socket.on('error', () => {})));
  await new Promise((resolve) => silent.listen(0, '127.0.0.1', resolve));
  try {
    // The certificate is self-signed, and for another name.
    for (const tls of [undefined, pki.elsewhere]) {
      const checked = await startRelay(join(world.dir, 'checked'), TOKEN, { tls });
      const all = (port) => Promise.all([check(port, false, tls), check(port, true, tls)]);
      try {
        assert.deepEqual(await all(checked.port), [healthy, healthy], `${checked.url} answers`);
      } finally {
        await checked.stop();
      }
      assert.deepEqual(await all(checked.port), [unhealthy, unhealthy], `${checked.url} is gone`);
      assert.deepEqual(await all(silent.address().port), [unhealthy, unhealthy], `${checked.url} does not answer`);
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    silent.close();
  }
});

// The openssl that macOS comes with is LibreSSL: Node refuses an authority made with it before it asks whom it trusts.
const libre = /^LibreSSL/.test(String(spawnSync('openssl', ['version']).stdout));
test('a certificate without the rest of its chain is told from one that is not trusted', { skip: (!hasOpenssl || libre) && 'needs OpenSSL, not LibreSSL' }, async () => {
  const { createServer } = await import('node:tls');
  const { tlsProblem } = await import('../packages/daemon/src/relay.ts');
  const dir = join(world.dir, 'chain');
  mkdirSync(dir);
  const openssl = (args) => assert.equal(spawnSync('openssl', args.split(' '), { cwd: dir }).status, 0, args);
  // An authority that this machine does not know, and a certificate that it signed.
  const authority = certificate(dir, 'authority', 'authority', 'DNS:authority.invalid');
  writeFileSync(join(dir, 'names.txt'), 'subjectAltName=DNS:localhost\n');
  openssl('req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=localhost -keyout key.pem -out request.pem');
  openssl('x509 -req -in request.pem -CA authority.cert.pem -CAkey authority.key.pem -CAcreateserial -days 2 -extfile names.txt -out cert.pem');
  const [cert, key, signer] = [join(dir, 'cert.pem'), join(dir, 'key.pem'), authority.cert].map((path) => readFileSync(path, 'utf8'));
  /** What a developer reads when the relay has this in its --tls-cert. */
  const said = async (chain) => {
    const server = createServer({ cert: chain, key }).on('tlsClientError', () => {});
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const problem = await tlsProblem(`wss://localhost:${server.address().port}`);
    server.close();
    return problem;
  };
  assert.match(await said(cert + signer), /^its TLS certificate is not trusted on this machine/, 'the whole chain: as today');
  const alone = await said(cert);
  assert.match(alone, /--tls-cert/, 'the certificate alone: what whoever runs the relay has to do');
  assert.match(alone, /NODE_EXTRA_CA_CERTS/, 'the certificate alone, from an authority of your own');
});

/** In dir, as with a public authority: a root, one in the middle that it signed, and the certificate of the relay that the middle one signed. */
function chained(dir) {
  mkdirSync(dir);
  const openssl = (args) => assert.equal(spawnSync('openssl', args.split(' '), { cwd: dir }).status, 0, args);
  certificate(dir, 'root', 'root', 'DNS:root.invalid');
  writeFileSync(join(dir, 'middle.txt'), 'basicConstraints=critical,CA:TRUE\n');
  writeFileSync(join(dir, 'names.txt'), 'subjectAltName=DNS:localhost\n');
  for (const [name, signer, more] of [['middle', 'root.cert', 'middle.txt'], ['relay', 'middle', 'names.txt'], ['direct', 'root.cert', 'names.txt']]) {
    openssl(`req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=${name} -keyout ${name}.key.pem -out ${name}.request.pem`);
    openssl(`x509 -req -in ${name}.request.pem -CA ${signer}.pem -CAkey ${signer.split('.')[0]}.key.pem -CAcreateserial -days 2 -extfile ${more} -out ${name}.pem`);
  }
  const read = (name) => readFileSync(join(dir, name), 'utf8');
  writeFileSync(join(dir, 'fullchain.pem'), read('relay.pem') + read('middle.pem'));
  writeFileSync(join(dir, 'reversed.pem'), read('relay.pem') + read('root.cert.pem'));
  writeFileSync(join(dir, 'disordered.pem'), read('relay.pem') + read('root.cert.pem') + read('middle.pem'));
}

const unchained = /^\S+Z warning: .*fullchain\.pem/m;

test('#1096: the relay says at the start that its certificate comes without the one that signed it', { skip: !hasOpenssl && 'needs openssl' }, async () => {
  const dir = join(world.dir, 'whole-chain');
  chained(dir);
  // A self-signed certificate that says it may not sign others, as some tools make them.
  const made = spawnSync('openssl', 'req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj /CN=own -addext keyUsage=critical,digitalSignature -keyout own.key.pem -out own.pem'.split(' '), { cwd: dir });
  assert.equal(made.status, 0, String(made.stderr));
  const log = async (cert, key) => {
    const started = await startRelay(dir, TOKEN, { tls: { cert: join(dir, cert), key: join(dir, key) } });
    await waitFor(() => /certificate valid until/.test(started.output()), { what: 'the line about the certificate' });
    await started.stop();
    return started.output();
  };
  assert.doesNotMatch(await log('fullchain.pem', 'relay.key.pem'), unchained, 'the whole chain');
  assert.doesNotMatch(await log('disordered.pem', 'relay.key.pem'), unchained, 'the one that signed it, further down in the file');
  assert.doesNotMatch(await log('root.cert.pem', 'root.key.pem'), unchained, 'self-signed: nobody else signed it');
  assert.doesNotMatch(await log('own.pem', 'own.key.pem'), unchained, 'self-signed, and not for signing others');
  assert.match(await log('relay.pem', 'relay.key.pem'), unchained, 'the certificate alone');
  assert.match(await log('reversed.pem', 'relay.key.pem'), unchained, 'a second one in the file, which is not the one that signed it');
  assert.match(await log('direct.pem', 'direct.key.pem'), unchained, 'signed directly by an authority that Node.js does not know');

  // The same one, where Node.js knows that authority.
  const known =
    'data:text/javascript,' +
    encodeURIComponent(
      "import Module from 'node:module'; import { readFileSync } from 'node:fs'; const load = Module._load;" +
        "Module._load = (id, ...rest) => (id === 'node:tls' ? { ...load(id, ...rest), rootCertificates: [readFileSync(process.env.TEST_ROOT, 'utf8')] } : load(id, ...rest));",
    );
  const child = spawn(
    process.execPath,
    ['--import', known, SERVER, '--port', '0', '--token', TOKEN, '--db', ':memory:', '--tls-cert', join(dir, 'direct.pem'), '--tls-key', join(dir, 'direct.key.pem')],
    { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TEST_ROOT: join(dir, 'root.cert.pem') } },
  );
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  try {
    await waitFor(() => /certificate valid until/.test(output), { what: `the line about the certificate: ${output}` });
    assert.doesNotMatch(output, unchained, 'signed directly by an authority that Node.js knows');
  } finally {
    await endProcess(child);
  }
});

test('#1096: on SIGHUP the relay says it of the renewed certificate', { skip: (!hasOpenssl && 'needs openssl') || (process.platform === 'win32' && 'Windows has no SIGHUP to send: the relay is restarted there') }, async () => {
  const dir = join(world.dir, 'renewed-chain');
  chained(dir);
  const live = join(dir, 'live.pem');
  copyFileSync(join(dir, 'fullchain.pem'), live);
  const renewing = await startRelay(dir, TOKEN, { tls: { cert: live, key: join(dir, 'relay.key.pem') } });
  const reads = () => renewing.output().split('certificate and key read again').length - 1;
  try {
    await waitFor(() => /certificate valid until/.test(renewing.output()), { what: 'the line about the certificate' });
    renewing.child.kill('SIGHUP');
    await waitFor(() => reads() === 1, { what: 'the whole chain to be read again' });
    copyFileSync(join(dir, 'relay.pem'), live);
    assert.doesNotMatch(renewing.output(), unchained, 'the whole chain');
    renewing.child.kill('SIGHUP');
    await waitFor(() => unchained.test(renewing.output()), { what: `the warning about the certificate alone: ${renewing.output()}` });
    assert.equal(reads(), 2, 'it is in use all the same');
  } finally {
    await renewing.stop();
  }
});

test('a certificate that the relay may not read: it says as whom it runs, and where the way out is', { skip: !hasOpenssl ? 'needs openssl' : (process.platform === 'win32' || process.getuid() === 0) && 'everything can be read here' }, async () => {
  // As certbot leaves /etc/letsencrypt/live: a folder for the administrator alone.
  const dir = join(world.dir, 'live');
  mkdirSync(dir);
  const pair = certificate(dir, 'relay', 'relay', 'DNS:localhost');
  const start = () => run(process.execPath, [SERVER, '--port', '0', '--db', ':memory:', '--tls-cert', pair.cert, '--tls-key', pair.key]);
  chmodSync(dir, 0o000);
  try {
    const tried = await start();
    assert.equal(tried.code, 1);
    assert.match(tried.stderr, /cannot read the TLS certificate /);
    assert.ok(tried.stderr.replaceAll(pair.cert, '').includes(userInfo().username), `as whom it runs: ${tried.stderr}`);
    assert.match(tried.stderr, /in the guide/);
  } finally {
    chmodSync(dir, 0o700);
  }
  // The key alone may be closed too. A file that is not there is another matter.
  chmodSync(pair.key, 0o000);
  assert.match((await start()).stderr, /cannot read the TLS key .*in the guide/);
  rmSync(pair.key);
  assert.doesNotMatch((await start()).stderr, /in the guide/);
});
