import './node.ts';
import { X509Certificate } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { createSecureContext, rootCertificates } from 'node:tls';
import { parseArgs } from 'node:util';
import { DEFAULT_PORT } from '@coop/protocol';
import { moveRepo, openDatabase, People } from './access.ts';
import { BUILD, isLoopback, startServer, type TlsFiles } from './server.ts';
import { addressOf, answers, install, installedSettings, uninstall } from './service.ts';

const HELP = `coop-server: relay for co-op, the shared board between coding agents.

Usage: coop-server [options]                            start the relay
       coop-server install [options]                    make it a service of this user, which starts again by itself,
                                                        and print its address. Again: a newer version, or other options
       coop-server uninstall                            undo that; the database stays
       coop-server invite <name> --repo <url> [--repo <url> ...] [--address <ws(s)://host:port>]
                                                        let a person in, on those repositories only: prints one
                                                        line, a secret to hand to them
       coop-server allow <name> --repo <url> [--repo <url> ...]
                                                        open more repositories to a person: their secret stays
       coop-server move-repo <old-address> <new-address>
                                                        move the board and its invitations to a new address
       coop-server people                               who has an access
       coop-server remove <name>                        take it back: they are disconnected within seconds

invite, allow, move-repo, people and remove work on the relay's database (--db), while it runs or not. --address is where teammates reach
the relay (env: COOP_ADDRESS); after install it is known. A relay started with a team token does not use these accesses.

  --port <n>               Port to listen on (default ${DEFAULT_PORT}, 0 = any free port). Env: COOP_PORT
  --host <addr>            Interface to bind (default 127.0.0.1; install: 0.0.0.0). Use 0.0.0.0 for a team. Env: COOP_HOST
  --token <secret>         One team token for everyone, instead of an access per person: names are then not checked.
                           Env: COOP_TOKEN
  --invited-only           Start also while nobody is invited, and let nobody in until someone is
  --db <file>              SQLite file (default ~/.coop/server.db). Env: COOP_DB
  --tls-cert <file>        Certificate chain, PEM: speak wss:// instead of ws://. Env: COOP_TLS_CERT
  --tls-key <file>         Its private key, PEM. Env: COOP_TLS_KEY
                           Both files are read again on SIGHUP, for a renewed certificate.
  --offline-ttl-hours <n>  Keep a disconnected checkout's lights this long (default 12)
  --version                Print which version this relay is, and start nothing
  --help, -h
`;

/** Who this relay runs as. In a container the user may have a number and no name. */
function runsAs(): string {
  try {
    return userInfo().username;
  } catch {
    return `user ${process.getuid?.()}`;
  }
}

/** Both files, read now, and known to load: a renewed pair is read again on SIGHUP. */
function readTls(certPath: string, keyPath: string): TlsFiles {
  const read = (path: string, what: string) => {
    try {
      return readFileSync(path);
    } catch (error) {
      const detail = `cannot read the TLS ${what} ${path}: ${error instanceof Error ? error.message : String(error)}`;
      // As certbot leaves them: for the administrator alone (#996).
      if ((error as NodeJS.ErrnoException).code === 'EACCES') throw new Error(`${detail}. The relay runs as ${runsAs()}, who may not read it: see "A certificate from Let's Encrypt" in the guide.`);
      throw new Error(detail);
    }
  };
  const pair = { cert: read(certPath, 'certificate'), key: read(keyPath, 'key') };
  try {
    createSecureContext(pair);
  } catch (error) {
    // Node's own words are cryptic ("PEM routines::no start line").
    throw new Error(`the TLS certificate and key do not load as a pair: ${error instanceof Error ? error.message : String(error)}`);
  }
  return pair;
}

/** Where teammates reach the relay: goes in front of the secret, as the first half of the invite. */
function relayAddress(raw: string): string {
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (!url || !/^wss?:$/.test(url.protocol) || url.username || url.password || raw.includes('#')) {
    throw new Error('say where teammates reach the relay: --address wss://relay.example.com:7667 (or ws://), or set COOP_ADDRESS');
  }
  return raw;
}

/** A shell leaves the `~` of `--db=~/board.db` as it is, and so does a file of variables: it is the home folder here too. */
const atHome = (path: string): string => ((process.platform === 'win32' ? /^~[\\/]/ : /^~\//).test(path) ? join(homedir(), path.slice(2)) : path);

/** An address kept from an earlier install may no longer fit the certificate or port given now (#851). Returns a note on the port. */
function checkAddress(raw: string, port: number, tls: TlsFiles | undefined): string {
  const url = new URL(raw);
  if (tls) {
    if (url.protocol === 'ws:') throw new Error(`with a certificate the relay speaks wss://, and the address is ${raw}: give --address ${raw.replace(/^ws:/i, 'wss:')}`);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const cert = new X509Certificate(tls.cert);
    if (!(isIP(host) ? cert.checkIP(host) : cert.checkHost(host))) {
      throw new Error(`the TLS certificate is for ${cert.subjectAltName ?? cert.subject.replace(/\n/g, ', ')}, not ${host}: give --address wss://<one of those>:${port}`);
    }
  }
  const named = url.port ? Number(url.port) : url.protocol === 'wss:' ? 443 : 80;
  // A router or a proxy may pass one port on to the other, so this is a note and not a refusal.
  return named === port ? '' : `The address ${raw} has port ${named}, and the relay listens on port ${port}. Unless something passes ${named} on to ${port}, run install again with --address and port ${port} in it.`;
}

const time = (at: number): string => (at ? `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'never');

/** One-line validity summary for the leaf TLS certificate, using Date.now() so tests can shift the clock. */
function tlsValidity(cert: string | Buffer): string {
  const validTo = new X509Certificate(cert).validToDate.getTime();
  if (validTo <= Date.now()) {
    return `warning: TLS certificate expired on ${time(validTo)}; nobody can connect until it is renewed`;
  }
  return `TLS certificate valid until ${time(validTo)}`;
}

/**
 * A warning when the file has the certificate without the one that signed it, null when nothing is missing (#1096).
 * Browsers find the missing one by themselves and Node.js does not, so no co-op would get in.
 */
function tlsChain(pem: string | Buffer): string | null {
  const [leaf, ...others] = (String(pem).match(/-----BEGIN (X509 )?CERTIFICATE-----[^]*?-----END \1CERTIFICATE-----/g) ?? []).map((one) => new X509Certificate(one));
  // By its signature and not with checkIssued, which says no to a self-signed certificate that may not sign others.
  if (!leaf || (leaf.issuer === leaf.subject && leaf.verify(leaf.publicKey))) return null;
  const signed = (signer: X509Certificate) => leaf.checkIssued(signer) && leaf.verify(signer.publicKey);
  // Anywhere in the file: who connects gets all of them, and puts them in order.
  if (others.some(signed) || rootCertificates.some((root) => signed(new X509Certificate(root)))) return null;
  return (
    'warning: the TLS certificate comes without the one that signed it, and co-op cannot check it then: give --tls-cert the file with the whole chain (fullchain.pem, not cert.pem). ' +
    'If an authority of your own signed it directly, it works on every machine that trusts that authority'
  );
}

/** How often a running relay looks at the certificate it uses. */
const DAY_MS = 86_400_000;

/** How long before its end a certificate is watched: a fortnight, or the last quarter of a short-lived one. */
const RENEW_WATCH_MS = 14 * DAY_MS;

/** Once the files are renewed, the relay has to be told: it goes on with the pair it read until then. */
const TELL_THE_RELAY = 'renew the files, then tell the relay: kill -HUP <relay pid> (on Windows, start it again)';

/**
 * The line a running relay writes about the certificate it uses, when that one has expired or ends soon
 * enough to act (a fortnight, or a quarter of the time of a certificate that lasts a few days); null while it is good.
 * A relay runs for months and a certificate of Let's Encrypt lasts 90 days at most (#853).
 */
function tlsRenewal(cert: string | Buffer): string | null {
  const leaf = new X509Certificate(cert);
  const validTo = leaf.validToDate.getTime();
  const left = validTo - Date.now();
  if (left > 0) {
    const lifetime = validTo - leaf.validFromDate.getTime();
    if (left > Math.min(RENEW_WATCH_MS, lifetime / 4)) return null;
    return `warning: TLS certificate valid until ${time(validTo)}, and it ends soon: ${TELL_THE_RELAY}`;
  }
  return `warning: TLS certificate expired on ${time(validTo)}; nobody can connect until it is renewed: ${TELL_THE_RELAY}`;
}

function databaseError(error: unknown, dbPath: string): unknown {
  if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== 'ERR_SQLITE_ERROR') return error;
  const detail = `database ${dbPath}: ${error.message}`;
  switch (error.message) {
    case 'file is not a database':
      return new Error(`${detail}. Check that --db points to the relay database. For a damaged file, see "Restoring a copy" in the guide.`);
    case 'database disk image is malformed':
      return new Error(`${detail}. See "Restoring a copy" in the guide.`);
    case 'attempt to write a readonly database':
      return new Error(`${detail}. Check the permissions of the file and its folder.`);
    case 'database or disk is full':
      return new Error(`${detail}. Check the free space on the disk that holds the database.`);
    default:
      return error;
  }
}

/** Unspecified and loopback addresses refer to each recipient's own machine; server startup keeps using isLoopback. */
function isLocalOnlyInvite(hostname: string): boolean {
  const host = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  return isLoopback(host) || host === '0.0.0.0' || host === '::';
}

/** Checks the raw address because URL.port is empty for ws://'s default port 80 even when :80 is written explicitly. */
function hasExplicitPort(raw: string): boolean {
  const authority = raw.trim().replace(/^wss?:\/*/i, '').split(/[/?\\]/, 1)[0] ?? '';
  const afterHost = authority.startsWith('[') ? authority.slice(authority.indexOf(']') + 1) : authority;
  return /:\d+$/.test(afterHost);
}

/** Whether a token value is a personal invite (`ws(s)://<address>#<secret>`), not a shared team token. */
function isPersonalInvite(raw: string): boolean {
  const trimmed = raw.trim().replace(/^(["'`“‘])(.*)["'`”’]$/, '$2').trim();
  const hash = trimmed.indexOf('#');
  return hash > 0 && hash < trimmed.length - 1 && /^wss?:\/\//i.test(trimmed) && URL.canParse(trimmed.slice(0, hash));
}

/** Commands that manage invitations and boards. What is not the answer itself goes to stderr. */
function manage(command: string, names: string[], dbPath: string, repos: string[], address: string): void {
  if (!['invite', 'allow', 'move-repo', 'people', 'remove'].includes(command)) throw new Error(`unknown command ${command}: see --help`);
  if (command === 'move-repo') {
    if (names.length !== 2) throw new Error('move-repo takes the old repository address and the new one');
  } else if (names.length !== (command === 'people' ? 0 : 1)) {
    throw new Error(command === 'people' ? 'people takes no name' : `${command} takes one name, in quotes when it has spaces`);
  }
  const name = names[0] ?? '';
  if (command === 'invite') relayAddress(address);
  // Only the relay and an invite make the database: anywhere else a mistyped `--db` would leave an empty one behind and answer from it.
  if (command !== 'invite' && dbPath !== ':memory:' && !existsSync(dbPath)) {
    throw new Error(`no database at ${dbPath}: if the relay keeps its database elsewhere, --db names that path`);
  }
  const db = openDatabase(dbPath);
  try {
    if (command === 'move-repo') {
      const { from, to } = moveRepo(db, name, names[1] ?? '');
      console.log(`Moved the board and invites from ${from} to ${to}.`);
      console.log('In each clone, run coop stop, then git remote set-url origin NEW_URL with the new clone URL. For a fork, update the project remote instead.');
      console.log('Start a new session with the same invite or team token.');
      return;
    }
    const people = new People(db);
    if (command === 'invite') {
      const made = people.invite(name, repos);
      const url = new URL(address);
      console.error(
        `${made.name} can now use the relay on ${dbPath}, on:\n${made.repos.map((repo) => `  ${repo}\n`).join('')}` +
          `This must be what \`coop status\` shows there after "board:".\n\n` +
          `The next line is a SECRET: whoever has it is ${made.name}. Hand it over privately, never in a prompt or a repository;\n` +
          `it is not shown again. In Claude Code: /plugin configure coop@coop, the whole line as the invite, the address left empty.\n` +
          `In any other agent: the whole line as team_token in ~/.coop/config.json.\n` +
          (isLocalOnlyInvite(url.hostname) ? `\nThis invite works on this machine only: to anyone else, ${address} is their own computer. For a teammate, \`remove\` this access and \`invite\` again with --address ws://<this machine's address on your network>:<port>.\n` : '') +
          (url.protocol === 'ws:' && !hasExplicitPort(address) ? `\nThis address names no port, so ws:// means port 80; the relay listens on port ${DEFAULT_PORT} unless started with another. If nothing listens on port 80 in front of it, \`remove\` this access and \`invite\` again with the port in --address (for example, :${DEFAULT_PORT}).\n` : ''),
      );
      console.log(`${address}#${made.secret}`);
    } else if (command === 'allow') {
      const now = people.allow(name, repos);
      if (!now) throw new Error(`nobody called ${name} has an access in ${dbPath}. To see who has, run this again with \`people\` in place of \`${command} ${name}\``);
      console.log(`${now.name} can now use the relay, with the same secret, on:\n${now.repos.map((repo) => `  ${repo}`).join('\n')}`);
    } else if (command === 'people') {
      const list = people.list();
      if (list.length === 0) console.error(`nobody has an access in ${dbPath}`);
      for (const one of list) console.log(`${one.name}\n  opens      ${one.repos.join('\n             ')}\n  created    ${time(one.created)}\n  last seen  ${time(one.lastSeen)}`);
    } else {
      if (!people.remove(name)) throw new Error(`nobody called ${name} has an access in ${dbPath}. To see who has, run this again with \`people\` in place of \`${command} ${name}\``);
      console.log(`${name} was removed: a running relay disconnects them within seconds. What they were changing stays on the board for 12 hours (or your --offline-ttl-hours), as for anyone who leaves.`);
    }
  } finally {
    db.close();
  }
}

const timed = (line: string): string => `${new Date().toISOString()} ${line}`;
const log = (line: string): void => console.log(timed(line));

const COMMANDS = ['install', 'uninstall', 'invite', 'allow', 'move-repo', 'people', 'remove'];
/** Whether this is the relay, whose errors go to a log, or a command, whose errors a person reads at once. A guess until the options are read, which a mistyped one prevents. */
let isRelay = !process.argv.slice(2).some((arg) => COMMANDS.includes(arg));

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      repo: { type: 'string', multiple: true },
      address: { type: 'string' },
      port: { type: 'string' },
      host: { type: 'string' },
      token: { type: 'string' },
      db: { type: 'string' },
      'tls-cert': { type: 'string' },
      'tls-key': { type: 'string' },
      'offline-ttl-hours': { type: 'string' },
      'invited-only': { type: 'boolean' },
      version: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.version) {
    console.log(BUILD);
    return;
  }
  if (values.help) {
    process.stdout.write(HELP);
    return;
  }

  const [command, ...names] = positionals;
  isRelay = command === undefined;
  // The commands are about the installed relay, when there is one: what it was installed with stands until said otherwise.
  const kept = command === undefined ? {} : installedSettings();
  const dbPath = atHome(values.db ?? (process.env.COOP_DB || kept.db || join(homedir(), '.coop', 'server.db')));
  const address = values.address ?? (process.env.COOP_ADDRESS || undefined);
  const installing = command === 'install';
  if (values.repo && command !== 'invite' && command !== 'allow') throw new Error('--repo goes with invite and allow: see --help');
  if (values.address && command !== 'invite' && !installing) throw new Error('--address goes with invite and install: see --help');
  if ((installing || command === 'uninstall') && names.length > 0) throw new Error(`${command} takes options only: see --help`);
  if (command === 'uninstall') return uninstall(dbPath);
  if (command !== undefined && !installing) {
    try {
      return manage(command, names, dbPath, values.repo ?? [], address ?? (command === 'invite' ? addressOf(kept) : undefined) ?? '');
    } catch (error) {
      throw databaseError(error, dbPath);
    }
  }

  const [portFrom, portRaw] =
    values.port !== undefined
      ? ['--port', values.port]
      : process.env.COOP_PORT
        ? ['COOP_PORT', process.env.COOP_PORT]
        : ['port', kept.port || String(DEFAULT_PORT)];
  const port = Number(portRaw);
  const host = values.host ?? (process.env.COOP_HOST || kept.host || (installing ? '0.0.0.0' : '127.0.0.1'));
  const token = values.token ?? process.env.COOP_TOKEN ?? '';
  const ttlHours = Number(values['offline-ttl-hours'] ?? kept['offline-ttl-hours'] ?? 12);
  const certPath = atHome(values['tls-cert'] ?? (process.env.COOP_TLS_CERT || kept['tls-cert'] || ''));
  const keyPath = atHome(values['tls-key'] ?? (process.env.COOP_TLS_KEY || kept['tls-key'] || ''));

  if (!/^\d+$/.test(portRaw.trim()) || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`bad ${portFrom}: ${portRaw}`);
  }
  if (!Number.isFinite(ttlHours) || ttlHours <= 0) throw new Error('bad --offline-ttl-hours');
  if (Boolean(certPath) !== Boolean(keyPath)) throw new Error('--tls-cert and --tls-key go together: pass both, or neither');
  const tls = certPath ? readTls(certPath, keyPath) : undefined;
  if (isPersonalInvite(token)) {
    throw new Error(
      `${values.token !== undefined ? '--token' : 'COOP_TOKEN'} holds a person's invite, not a team token: unset COOP_TOKEN (and leave --token out) to start the relay, since whoever was invited gets in without it`,
    );
  }
  if (token && (installing || values['invited-only'])) {
    throw new Error(`${installing ? 'install' : '--invited-only'} is for a relay where people are invited: unset COOP_TOKEN, and leave --token out`);
  }
  if (installing) {
    if (port === 0) throw new Error('install needs a --port that stays the same');
    const known = address ?? kept.address;
    const note = known ? checkAddress(relayAddress(known), port, tls) : '';
    const absolute = (path: string) => (path ? resolve(path) : '');
    await install({
      host,
      port: String(port),
      db: resolve(dbPath),
      'tls-cert': absolute(certPath),
      'tls-key': absolute(keyPath),
      'offline-ttl-hours': String(ttlHours),
      ...(known ? { address: known } : {}),
    });
    if (note) console.log(note);
    const unchained = tls && tlsChain(tls.cert);
    if (unchained) console.log(unchained);
    return;
  }

  const inUse = `port ${port} is in use, perhaps by a relay that already runs: stop it, or choose another --port`;
  if (port !== 0 && (await answers(host, port))) throw new Error(inUse);
  const server = await startServer({
    port,
    host,
    token,
    invitedOnly: values['invited-only'],
    dbPath,
    offlineTtlMs: ttlHours * 3_600_000,
    tls,
    log,
  }).catch((error: unknown) => {
    const { code, syscall } = error as NodeJS.ErrnoException;
    if (code === 'EADDRINUSE') throw new Error(inUse);
    if (code === 'EADDRNOTAVAIL' || code === 'ENOTFOUND') {
      throw new Error(`--host ${host} is not an address of this machine, so the relay cannot listen there: start it with --host 0.0.0.0, and give \`invite\` the address that teammates use, with --address`);
    }
    // A database file that cannot be opened is an EACCES as well.
    if (code === 'EACCES' && syscall === 'listen') throw new Error(`this user may not listen on port ${port}: choose another --port, 1024 or above`);
    throw databaseError(error, dbPath);
  });
  let stopping = false;
  const stop = (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    log(`coop-server was told to stop (${signal})`);
    void server.close().then(() => process.exit(0));
  };
  // Before the line that says it listens: who reads that line may stop the relay at once.
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const scheme = server.tls ? 'wss' : 'ws';
  // In an address an IPv6 host stands in brackets, or nothing says where it ends and the port begins.
  const where = isIP(host) === 6 ? `[${host}]` : host;
  log(`coop-server ${BUILD} listening on ${scheme}://${where}:${server.port}${isLoopback(host) ? ' (this machine only: for teammates on your network, start it with --host 0.0.0.0)' : ''}`);
  if (!server.tls && !isLoopback(host)) {
    log(
      'warning: plain WebSocket on a network interface. The team token or personal secrets, and any shared code cross the network unencrypted: ' +
        'pass --tls-cert and --tls-key, or keep the relay inside a VPN or behind a TLS proxy.',
    );
  }
  if (server.tls && tls) {
    // The pair in use: a renewal read on SIGHUP takes the place of the one the relay started with.
    let current = tls;
    process.on('SIGHUP', () => {
      try {
        const reloaded = readTls(certPath, keyPath);
        server.reloadTls(reloaded);
        current = reloaded;
        log(`TLS certificate and key read again: ${tlsValidity(reloaded.cert)}`);
        const unchained = tlsChain(reloaded.cert);
        if (unchained) log(unchained);
      } catch (error) {
        log(`TLS certificate and key not reloaded, the old pair stays: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
    // Once a day, for as long as this relay runs, whether the certificate in use is still good.
    setInterval(() => {
      const warning = tlsRenewal(current.cert);
      if (warning) log(warning);
    }, DAY_MS).unref();
  }
  const unchained = tls && tlsChain(tls.cert);
  if (unchained) log(unchained);
  // Last: who reads this line may send a SIGHUP, which would end a relay that does not expect one yet.
  if (tls) log(tlsValidity(tls.cert));
}

main().catch((error: unknown) => {
  const option =
    error instanceof Error && (error as NodeJS.ErrnoException).code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION'
      ? error.message.match(/'([^']+)'/)?.[1]
      : undefined;
  const message = option ? `unknown option ${option}: see --help` : error instanceof Error ? error.message : String(error);
  const said = `coop-server: ${message}`;
  console.error(isRelay ? timed(said) : said);
  process.exit(1);
});
