import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_PORT } from '@coop/protocol';
import { startServer } from './server.ts';

const HELP = `coop-server: relay for co-op, the shared board between coding agents.

Usage: coop-server [options]

  --port <n>               Port to listen on (default ${DEFAULT_PORT}, 0 = any free port). Env: COOP_PORT
  --host <addr>            Interface to bind (default 127.0.0.1). Use 0.0.0.0 for a team. Env: COOP_HOST
  --token <secret>         Team token every client must present. Env: COOP_TOKEN
  --db <file>              SQLite file (default ~/.coop/server.db). Env: COOP_DB
  --offline-ttl-hours <n>  Keep a disconnected checkout's lights this long (default 12)
  --help
`;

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

  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`bad --port: ${values.port}`);
  if (!Number.isFinite(ttlHours) || ttlHours <= 0) throw new Error('bad --offline-ttl-hours');
  if (!token && !isLoopback(host)) {
    throw new Error(`refusing to listen on ${host} without a team token: pass --token or set COOP_TOKEN`);
  }
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });

  const server = await startServer({
    port,
    host,
    token,
    dbPath,
    offlineTtlMs: ttlHours * 3_600_000,
    log: (line) => console.log(`${new Date().toISOString()} ${line}`),
  });
  console.log(`coop-server listening on ws://${host}:${server.port}${token ? '' : ' (no token: loopback only)'}`);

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
