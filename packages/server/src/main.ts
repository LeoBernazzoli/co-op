import { mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_PORT } from '@coop/protocol';
import { startServer, type TlsFiles } from './server.ts';

const HELP = `coop-server: relay for co-op, the shared board between coding agents.

Usage: coop-server [options]

  --port <n>               Port to listen on (default ${DEFAULT_PORT}, 0 = any free port). Env: COOP_PORT
  --host <addr>            Interface to bind (default 127.0.0.1). Use 0.0.0.0 for a team. Env: COOP_HOST
  --token <secret>         Team token every client must present. Env: COOP_TOKEN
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

function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '::1' || host.startsWith('127.');
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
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

  const port = Number(values.port ?? process.env.COOP_PORT ?? DEFAULT_PORT);
  const host = values.host ?? process.env.COOP_HOST ?? '127.0.0.1';
  const token = values.token ?? process.env.COOP_TOKEN ?? '';
  const dbPath = values.db ?? process.env.COOP_DB ?? join(homedir(), '.coop', 'server.db');
  const ttlHours = Number(values['offline-ttl-hours'] ?? 12);
  const certPath = values['tls-cert'] ?? process.env.COOP_TLS_CERT ?? '';
  const keyPath = values['tls-key'] ?? process.env.COOP_TLS_KEY ?? '';

  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`bad --port: ${values.port}`);
  if (!Number.isFinite(ttlHours) || ttlHours <= 0) throw new Error('bad --offline-ttl-hours');
  if (!token && !isLoopback(host)) {
    throw new Error(`refusing to listen on ${host} without a team token: pass --token or set COOP_TOKEN`);
  }
  if (Boolean(certPath) !== Boolean(keyPath)) throw new Error('--tls-cert and --tls-key go together: pass both, or neither');
  const tls = certPath ? readTls(certPath, keyPath) : undefined;
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });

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
  console.log(`coop-server listening on ${scheme}://${host}:${server.port}${token ? '' : ' (no token: loopback only)'}`);
  if (!server.tls && !isLoopback(host)) {
    log(
      'warning: plain WebSocket on a network interface. The team token and any shared code cross the network unencrypted: ' +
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
