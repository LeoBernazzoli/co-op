import './node.ts';
import { X509Certificate } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createSecureContext } from 'node:tls';
import { parseArgs } from 'node:util';
import { DEFAULT_PORT } from '@coop/protocol';
import { openDatabase, People } from './access.ts';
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
       coop-server people                               who has an access
       coop-server remove <name>                        take it back: they are disconnected within seconds

invite, allow, people and remove work on the relay's database (--db), while it runs or not. --address is where teammates reach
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

/** Both files, read now, and known to load: a renewed pair is read again on SIGHUP. */
function readTls(certPath: string, keyPath: string): TlsFiles {
  const read = (path: string, what: string) => {
    try {
      return readFileSync(path);
    } catch (error) {
      throw new Error(`cannot read the TLS ${what} ${path}: ${error instanceof Error ? error.message : String(error)}`);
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

/** The port the address spells out, or '' when it names none: a URL drops port 80 of a ws:// address, so the text is read. */
function spelledPort(raw: string): string {
  const authority = raw.slice(raw.indexOf('//') + 2).replace(/[/?#][\s\S]*$/, '');
  const host = authority.slice(authority.lastIndexOf('@') + 1);
  const at = host.lastIndexOf(':');
  const digits = at === -1 ? '' : host.slice(at + 1);
  return /^\d+$/.test(digits) ? digits : '';
}

/**
 * What an invite's --address says about itself: an address that is nobody else's relay, and one that names no port.
 * 0.0.0.0 and [::] are not loopback: a relay on them with nobody invited must still refuse to start.
 */
function addressWarnings(address: string): string {
  const url = new URL(address);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const nowhere = isLoopback(host) || host === '0.0.0.0' || host === '::';
  return (
    (nowhere
      ? `\nThis invite works on this machine only: to anyone else, ${address} is their own computer. For a teammate, \`remove\` this access and \`invite\` again with --address ws://<this machine's address on your network>:<port>.\n`
      : '') +
    (url.protocol === 'ws:' && spelledPort(address) === ''
      ? `\nThis address names no port, so it means port 80; the relay's own is ${DEFAULT_PORT}, unless it was started with another. For a teammate, \`remove\` this access and \`invite\` again with the port the relay listens on, as in --address ws://<this machine's address on your network>:${DEFAULT_PORT}.\n`
      : '')
  );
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

/** invite, allow, people and remove. What is not the answer itself goes to stderr. */
function manage(command: string, names: string[], dbPath: string, repos: string[], address: string): void {
  if (!['invite', 'allow', 'people', 'remove'].includes(command)) throw new Error(`unknown command ${command}: see --help`);
  if (names.length !== (command === 'people' ? 0 : 1)) {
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
    const people = new People(db);
    if (command === 'invite') {
      const made = people.invite(name, repos);
      console.error(
        `${made.name} can now use the relay on ${dbPath}, on:\n${made.repos.map((repo) => `  ${repo}\n`).join('')}` +
          `This must be what \`coop status\` shows there after "board:".\n\n` +
          `The next line is a SECRET: whoever has it is ${made.name}. Hand it over privately, never in a prompt or a repository;\n` +
          `it is not shown again. In Claude Code: /plugin configure coop@coop, the whole line as the invite, the address left empty.\n` +
          `In any other agent: the whole line as team_token in ~/.coop/config.json.\n` +
          addressWarnings(address),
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
  // The commands are about the installed relay, when there is one: what it was installed with stands until said otherwise.
  const kept = command === undefined ? {} : installedSettings();
  const dbPath = values.db ?? (process.env.COOP_DB || kept.db || join(homedir(), '.coop', 'server.db'));
  const address = values.address ?? (process.env.COOP_ADDRESS || undefined);
  const installing = command === 'install';
  if (values.repo && command !== 'invite' && command !== 'allow') throw new Error('--repo goes with invite and allow: see --help');
  if (values.address && command !== 'invite' && !installing) throw new Error('--address goes with invite and install: see --help');
  if ((installing || command === 'uninstall') && names.length > 0) throw new Error(`${command} takes options only: see --help`);
  if (command === 'uninstall') return uninstall(dbPath);
  if (command !== undefined && !installing) return manage(command, names, dbPath, values.repo ?? [], address ?? addressOf(kept) ?? '');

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
  const certPath = values['tls-cert'] ?? (process.env.COOP_TLS_CERT || kept['tls-cert'] || '');
  const keyPath = values['tls-key'] ?? (process.env.COOP_TLS_KEY || kept['tls-key'] || '');

  if (!/^\d+$/.test(portRaw.trim()) || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`bad ${portFrom}: ${portRaw}`);
  }
  if (!Number.isFinite(ttlHours) || ttlHours <= 0) throw new Error('bad --offline-ttl-hours');
  if (Boolean(certPath) !== Boolean(keyPath)) throw new Error('--tls-cert and --tls-key go together: pass both, or neither');
  const tls = certPath ? readTls(certPath, keyPath) : undefined;
  if (token && (installing || values['invited-only'])) {
    throw new Error(`${installing ? 'install' : '--invited-only'} is for a relay where people are invited: unset COOP_TOKEN, and leave --token out`);
  }
  if (installing) {
    if (port === 0) throw new Error('install needs a --port that stays the same');
    const known = address ?? kept.address;
    const absolute = (path: string) => (path ? resolve(path) : '');
    return install({
      host,
      port: String(port),
      db: resolve(dbPath),
      'tls-cert': absolute(certPath),
      'tls-key': absolute(keyPath),
      'offline-ttl-hours': String(ttlHours),
      ...(known ? { address: relayAddress(known) } : {}),
    });
  }

  const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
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
    throw (error as NodeJS.ErrnoException).code === 'EADDRINUSE' ? new Error(inUse) : error;
  });
  const scheme = server.tls ? 'wss' : 'ws';
  log(`coop-server ${BUILD} listening on ${scheme}://${host}:${server.port}${isLoopback(host) ? ' (this machine only: for teammates on your network, start it with --host 0.0.0.0)' : ''}`);
  if (!server.tls && !isLoopback(host)) {
    log(
      'warning: plain WebSocket on a network interface. The team token or personal secrets, and any shared code cross the network unencrypted: ' +
        'pass --tls-cert and --tls-key, or keep the relay inside a VPN or behind a TLS proxy.',
    );
  }
  if (server.tls) {
    process.on('SIGHUP', () => {
      try {
        const reloaded = readTls(certPath, keyPath);
        server.reloadTls(reloaded);
        log(`TLS certificate and key read again: ${tlsValidity(reloaded.cert)}`);
      } catch (error) {
        log(`TLS certificate and key not reloaded, the old pair stays: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }
  // Last: who reads this line may send a SIGHUP, which would end a relay that does not expect one yet.
  if (tls) log(tlsValidity(tls.cert));

  const stop = () => {
    void server.close().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((error: unknown) => {
  console.error(`coop-server: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
