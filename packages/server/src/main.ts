import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_PORT } from '@coop/protocol';
import { openDatabase, People } from './access.ts';
import { isLoopback, startServer, type TlsFiles } from './server.ts';

const HELP = `coop-server: relay for co-op, the shared board between coding agents.

Usage: coop-server [options]                            start the relay
       coop-server invite <name> --repo <url> [--repo <url> ...] --address <ws(s)://host:port>
                                                        let a person in, on those repositories only: prints one
                                                        line, a secret to hand to them
       coop-server people                               who has an access
       coop-server remove <name>                        take it back: they are disconnected within seconds

The last three work on the relay's database (--db), while it runs or not. --address is where teammates reach
the relay (env: COOP_ADDRESS). A relay started with a team token does not use these accesses.

  --port <n>               Port to listen on (default ${DEFAULT_PORT}, 0 = any free port). Env: COOP_PORT
  --host <addr>            Interface to bind (default 127.0.0.1). Use 0.0.0.0 for a team. Env: COOP_HOST
  --token <secret>         One team token for everyone, instead of an access per person: names are then not checked.
                           Env: COOP_TOKEN
  --db <file>              SQLite file (default ~/.coop/server.db). Env: COOP_DB
  --tls-cert <file>        Certificate chain, PEM: speak wss:// instead of ws://. Env: COOP_TLS_CERT
  --tls-key <file>         Its private key, PEM. Env: COOP_TLS_KEY
                           Both files are read again on SIGHUP, for a renewed certificate.
  --offline-ttl-hours <n>  Keep a disconnected checkout's lights this long (default 12)
  --help
`;

/** Both files, read now: a renewed pair is read again on SIGHUP. */
function readTls(certPath: string, keyPath: string): TlsFiles {
  const read = (path: string, what: string) => {
    try {
      return readFileSync(path);
    } catch (error) {
      throw new Error(`cannot read the TLS ${what} ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  return { cert: read(certPath, 'certificate'), key: read(keyPath, 'key') };
}

/** Where teammates reach the relay: goes in front of the secret, as the first half of the invite. */
function relayAddress(raw: string): string {
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (!url || !/^wss?:$/.test(url.protocol) || url.username || url.password || raw.includes('#')) {
    throw new Error('say where teammates reach the relay: --address wss://relay.example.com:7667 (or ws://), or set COOP_ADDRESS');
  }
  return raw;
}

const time = (at: number): string => (at ? `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'never');

/** invite, people and remove. What is not the answer itself goes to stderr. */
function manage(command: string, names: string[], dbPath: string, repos: string[], address: string): void {
  if (!['invite', 'people', 'remove'].includes(command)) throw new Error(`unknown command ${command}: see --help`);
  if (names.length !== (command === 'people' ? 0 : 1)) {
    throw new Error(command === 'people' ? 'people takes no name' : `${command} takes one name, in quotes when it has spaces`);
  }
  const name = names[0] ?? '';
  if (command === 'invite') relayAddress(address);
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
          `In Codex: the whole line as team_token in ~/.coop/config.json.\n`,
      );
      console.log(`${address}#${made.secret}`);
    } else if (command === 'people') {
      const list = people.list();
      if (list.length === 0) console.error(`nobody has an access in ${dbPath}`);
      for (const one of list) console.log(`${one.name}\n  opens      ${one.repos.join('\n             ')}\n  created    ${time(one.created)}\n  last seen  ${time(one.lastSeen)}`);
    } else {
      if (!people.remove(name)) throw new Error(`nobody called ${name} has an access in ${dbPath}: see coop-server people`);
      console.log(`${name} was removed: a running relay disconnects them within seconds. What they left on the board stays as for anyone who leaves.`);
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
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    process.stdout.write(HELP);
    return;
  }

  const dbPath = values.db ?? process.env.COOP_DB ?? join(homedir(), '.coop', 'server.db');
  const [command, ...names] = positionals;
  if (command !== undefined) return manage(command, names, dbPath, values.repo ?? [], values.address ?? process.env.COOP_ADDRESS ?? '');
  if (values.repo || values.address) throw new Error('--repo and --address go with invite: see --help');

  const port = Number(values.port ?? process.env.COOP_PORT ?? DEFAULT_PORT);
  const host = values.host ?? process.env.COOP_HOST ?? '127.0.0.1';
  const token = values.token ?? process.env.COOP_TOKEN ?? '';
  const ttlHours = Number(values['offline-ttl-hours'] ?? 12);
  const certPath = values['tls-cert'] ?? process.env.COOP_TLS_CERT ?? '';
  const keyPath = values['tls-key'] ?? process.env.COOP_TLS_KEY ?? '';

  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`bad --port: ${values.port}`);
  if (!Number.isFinite(ttlHours) || ttlHours <= 0) throw new Error('bad --offline-ttl-hours');
  if (Boolean(certPath) !== Boolean(keyPath)) throw new Error('--tls-cert and --tls-key go together: pass both, or neither');
  const tls = certPath ? readTls(certPath, keyPath) : undefined;

  const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
  const server = await startServer({
    port,
    host,
    token,
    dbPath,
    offlineTtlMs: ttlHours * 3_600_000,
    tls,
    log,
  }).catch((error: unknown) => {
    // Node's own words for a pair that does not load are cryptic ("PEM routines::no start line").
    if (tls && error instanceof Error && /PEM|key|cert|asn1|x509/i.test(error.message)) {
      throw new Error(`the TLS certificate and key do not load as a pair: ${error.message}`);
    }
    throw error;
  });
  const scheme = server.tls ? 'wss' : 'ws';
  console.log(`coop-server listening on ${scheme}://${host}:${server.port}`);
  if (!server.tls && !isLoopback(host)) {
    log(
      'warning: plain WebSocket on a network interface. The team token or personal secrets, and any shared code cross the network unencrypted: ' +
        'pass --tls-cert and --tls-key, or keep the relay inside a VPN or behind a TLS proxy.',
    );
  }
  if (server.tls) {
    process.on('SIGHUP', () => {
      try {
        server.reloadTls(readTls(certPath, keyPath));
        log('TLS certificate and key read again');
      } catch (error) {
        log(`TLS certificate and key not reloaded, the old pair stays: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }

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
