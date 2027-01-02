import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { homedir, networkInterfaces, userInfo } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

/** What a service is started with, as the options of the relay are written. */
export type ServiceSettings = Partial<Record<'port' | 'host' | 'db' | 'tls-cert' | 'tls-key' | 'offline-ttl-hours' | 'address', string>>;

const NAME = 'coop-server';
const LABEL = 'io.github.leobernazzoli.coop-server';
const folder = () => join(homedir(), '.coop');
const settingsPath = () => join(folder(), 'service.json');
/** The service runs a copy of its own: the file it was installed from may be a download that goes away. */
const programPath = () => join(folder(), 'coop-server.cjs');
const logPath = () => join(folder(), 'relay.log');

/** The service's file, where the platform looks for it. */
function servicePath(): string {
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
  if (process.platform === 'linux') return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user', `${NAME}.service`);
  throw new Error('install works on macOS and Linux. Here, start the relay with --host 0.0.0.0 --invited-only from a task of your own (on Windows, Task Scheduler, without its limit of 3 days)');
}

/** What the service was last installed with; empty when there is none. The other commands use it too. Some Windows editors put a byte order mark first. */
export function installedSettings(): ServiceSettings {
  const path = settingsPath();
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
  }
  // Never as if there were no file: the commands would work on another database than the relay's.
  if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) {
    throw new Error(`${path} is not valid JSON, or cannot be read. It holds the options the relay was installed with, and must look like { "port": "7667", "host": "0.0.0.0" }: correct it, or delete it and run \`install\` again with those options`);
  }
  return settings as ServiceSettings;
}

export function systemdUnit(command: string[]): string {
  // Within double quotes systemd still reads \, ", $ and %.
  const quoted = command.map((part) => `"${part.replace(/[\\"]/g, '\\$&').replace(/[$%]/g, '$&$&')}"`).join(' ');
  return `[Unit]
Description=co-op relay

[Service]
ExecStart=${quoted}
Restart=always
RestartSec=5
UMask=0077

[Install]
WantedBy=default.target
`;
}

export function launchdPlist(command: string[], log: string): string {
  const string = (text: string) => `<string>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${string(LABEL)}
  <key>ProgramArguments</key>
  <array>
${command.map((part) => `    ${string(part)}`).join('\n')}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>Umask</key>
  <integer>63</integer>
  <key>StandardOutPath</key>
  ${string(log)}
  <key>StandardErrorPath</key>
  ${string(log)}
</dict>
</plist>
`;
}

const isWildcard = (host: string): boolean => host === '0.0.0.0' || host === '::';

/** Where teammates reach the relay: as given, else worked out from this machine's network. Undefined when it cannot be. */
export function addressOf(settings: ServiceSettings, interfaces: typeof networkInterfaces = networkInterfaces): string | undefined {
  if (settings.address) return settings.address;
  // A certificate names a host, which only the person knows.
  if (!settings.host || settings['tls-cert']) return undefined;
  let host: string | undefined = settings.host;
  if (isWildcard(host)) {
    let list: ReturnType<typeof networkInterfaces>;
    try {
      list = interfaces();
    } catch {
      return undefined;
    }
    // Not the networks that containers and virtual machines have on this machine only.
    host = Object.entries(list)
      .filter(([name]) => !/^(docker|br-|veth|virbr|bridge|vmnet|vboxnet|podman|cni)/.test(name))
      .flatMap(([, addresses]) => addresses ?? [])
      .find((one) => one.family === 'IPv4' && !one.internal && !one.address.startsWith('169.254.'))?.address;
  }
  return host && `ws://${host.includes(':') ? `[${host}]` : host}:${settings.port}`;
}

const said = (error: unknown): string => String((error as { stderr?: unknown }).stderr ?? '').trim() || (error instanceof Error ? error.message : String(error));
function run(program: string, ...args: string[]): string {
  try {
    return execFileSync(program, args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
  } catch (error) {
    throw new Error(`${program} ${args.join(' ')} failed: ${said(error)}`);
  }
}
const attempt = (...command: [string, ...string[]]): boolean => {
  try {
    run(...command);
    return true;
  } catch {
    return false;
  }
};

/** Asked before anything is stopped or written. `show-environment` changes nothing, and only the user's own systemd can answer it. */
function requireSystemd(command: string, instead: string): void {
  try {
    run('systemctl', '--user', 'show-environment');
  } catch (error) {
    throw new Error(`${command} needs systemd on Linux, and here it does not answer this user (${(error as Error).message}). ${instead}`);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> {
  for (const deadline = Date.now() + timeoutMs; ; await sleep(200)) {
    if (await check()) return true;
    if (Date.now() > deadline) return false;
  }
}
export const answers = (host: string, port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect({ port, host: isWildcard(host) ? '127.0.0.1' : host, timeout: 2_000 }, () => done(true)).once('error', () => done(false)).once('timeout', () => done(false));
    const done = (yes: boolean) => {
      socket.destroy();
      resolve(yes);
    };
  });

/**
 * Why a relay could not listen there, as Node's error code; undefined when it could. Asked both ways: macOS lets one
 * program listen on every address and another on 127.0.0.1, on the same port. `own`: who answers there is the service itself.
 */
async function obstacle(host: string, port: number, own = false): Promise<string | undefined> {
  const code = await new Promise<string | undefined>((resolve) => {
    const server = createServer().once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
    server.listen(port, host, () => server.close(() => resolve(undefined)));
  });
  // A port that one may not have can be in use as well, and then that is what to say.
  return (code === undefined || code === 'EACCES') && !own && (await answers(host, port)) ? 'EADDRINUSE' : code;
}

const domain = () => `gui/${userInfo().uid}`;

function stop(): void {
  if (process.platform === 'darwin') attempt('launchctl', 'bootout', `${domain()}/${LABEL}`);
  else attempt('systemctl', '--user', 'disable', '--now', NAME);
}

/** Asked of the platform, not of the port: another program can have that. */
function runs(): boolean {
  if (process.platform === 'darwin') return attempt('launchctl', 'print', `${domain()}/${LABEL}`);
  // Not `is-active`: it says no while systemd waits to start the relay again.
  return !['inactive', 'failed'].includes(run('systemctl', '--user', 'show', '--property=ActiveState', '--value', NAME).trim());
}

async function start(file: string): Promise<void> {
  if (process.platform === 'darwin') {
    attempt('launchctl', 'enable', `${domain()}/${LABEL}`);
    // Right after a bootout launchd may still be busy with the old one.
    if (!(await until(() => attempt('launchctl', 'bootstrap', domain(), file), 5_000))) run('launchctl', 'bootstrap', domain(), file);
  } else {
    run('systemctl', '--user', 'daemon-reload');
    run('systemctl', '--user', 'enable', '--now', NAME);
  }
}

/**
 * The node on PATH when it is this one: a package manager keeps that name, and replaces the folder behind it.
 * Not fnm's name, which is made for one shell and goes away.
 */
function nodePath(): string {
  const names = (process.env.PATH ?? '').split(delimiter).map((dir) => join(dir, 'node'));
  return names.find((name) => name.startsWith('/') && !name.includes('/fnm_multishells/') && existsSync(name) && realpathSync(name) === realpathSync(process.execPath)) ?? process.execPath;
}

/** Makes the relay a service of this user, or replaces the one there is. `settings` are complete, their paths absolute. */
export async function install(settings: ServiceSettings & { host: string; port: string; db: string }): Promise<void> {
  const file = servicePath();
  if (process.platform === 'linux') requireSystemd('install', 'Start the relay with --host 0.0.0.0 --invited-only from a service of your own');
  const address = addressOf(settings);
  if (!address) throw new Error(`say where teammates reach the relay: --address ${settings['tls-cert'] ? 'wss' : 'ws'}://<this machine>:${settings.port}`);
  const command = [nodePath(), programPath(), '--invited-only'];
  for (const [name, value] of Object.entries(settings)) if (name !== 'address' && value) command.push(`--${name}`, value);
  if (command.some((part) => /[\u0000-\u001f]/.test(part))) throw new Error('a path with a line break or a control character cannot be put in a service');

  const installed = existsSync(file);
  const before = { ...settings, ...installedSettings() };
  const refused = (code: string) => {
    if (code === 'EADDRINUSE') return new Error(`port ${settings.port} is in use, perhaps by a relay started by hand: stop that first, or choose another --port, then run install again`);
    if (code === 'EACCES') return new Error(`this user may not listen on port ${settings.port}: the system keeps ports below 1024 for its administrator. Choose another --port, 1024 or above, then run install again`);
    if (code === 'EADDRNOTAVAIL' || code === 'ENOTFOUND') {
      return new Error(`--host ${settings.host} is not an address of this machine, so the relay cannot listen there. Run install again with --host 0.0.0.0, and with the address that teammates use as --address ${address}`);
    }
    return new Error(`the relay cannot listen on ${settings.host}, port ${settings.port} (${code}): choose another --host or --port, then run install again`);
  };
  // On the port it has now, the service itself is what answers: whether another program is there too shows once it is stopped.
  const own = installed && before.port === settings.port;
  const first = await obstacle(settings.host, Number(settings.port), own);
  if (first && !(own && first === 'EADDRINUSE')) throw refused(first);
  mkdirSync(folder(), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(file), { recursive: true });
  if (process.platform === 'darwin') {
    closeSync(openSync(logPath(), 'a', 0o600));
    chmodSync(logPath(), 0o600);
  }
  const log = process.platform === 'darwin' ? logPath() : `journalctl --user -u ${NAME}`;
  const unit = process.platform === 'darwin' ? launchdPlist(command, logPath()) : systemdUnit(command);
  const files = [programPath(), settingsPath()];
  // Most updates leave it as it is, and on a Mac its folder can have become root's.
  if (!installed || readFileSync(file, 'utf8') !== unit) files.push(file);
  const old = installed ? files.filter((path) => existsSync(path)) : [];
  const drop = (end: string) => files.forEach((path) => rmSync(path + end, { force: true }));
  try {
    // Written in full before the service is stopped: on a full disk it goes on as it was. Dropped first: a read-only copy cannot be written over.
    for (const end of ['.new', '.old']) drop(end);
    copyFileSync(realpathSync(process.argv[1]!), `${programPath()}.new`);
    writeFileSync(`${settingsPath()}.new`, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
    if (files.includes(file)) writeFileSync(`${file}.new`, unit);
  } catch (error) {
    drop('.new');
    throw error;
  }
  if (installed) stop();
  try {
    let code: string | undefined;
    // Only a port in use can come free.
    await until(async () => (code = await obstacle(settings.host, Number(settings.port))) !== 'EADDRINUSE', 5_000);
    if (code) throw refused(code);
    for (const path of old) renameSync(path, `${path}.old`);
    for (const path of files) renameSync(`${path}.new`, path);
    await start(file);
    if (!(await until(() => answers(settings.host, Number(settings.port)), 10_000))) throw new Error(`${installed ? 'the new relay' : `the service is installed (${file}) but the relay`} does not answer on port ${settings.port}: its log says why (${log})`);
  } catch (error) {
    if (!installed) throw error;
    try {
      stop();
      for (const path of old) if (existsSync(`${path}.old`)) renameSync(`${path}.old`, path);
      await start(file);
      if (!(await until(() => answers(before.host, Number(before.port)), 10_000))) throw new Error(`it does not answer on port ${before.port}: its log says why (${log})`);
    } catch (again) {
      const left = old.filter((path) => existsSync(`${path}.old`)).map((path) => `mv ${path}.old ${path} && `);
      throw new Error(`${said(error)}\nThe relay that ran before did not come back, and your team has none now: ${said(again)}\nOnce that is solved, start it again: ${left.join('')}node ${programPath()} install`);
    }
    throw new Error(`${said(error)}\nNothing was changed: the relay that ran before runs again.`);
  } finally {
    drop('.new');
  }
  drop('.old');

  // Without this a user's services on Linux stop at logout, and start at login only.
  const user = userInfo().username;
  const lingers = process.platform !== 'linux' || existsSync(`/var/lib/systemd/linger/${user}`) || attempt('loginctl', 'enable-linger');
  console.log(
    `The relay runs, and starts again by itself ${process.platform === 'linux' && lingers ? 'after a restart' : 'when you log in after a restart'}.\n\n` +
      `  address    ${address}\n  service    ${file}\n  program    ${programPath()}\n  settings   ${settingsPath()}\n  database   ${settings.db}\n  log        ${log}\n\n` +
      (lingers ? '' : `It stops when you log out. To keep it running, and start it without a login, run \`sudo loginctl enable-linger ${user}\` once.\n`) +
      (settings.address ? '' : `The address is this machine's now. If teammates reach it by another one, run install again with --address.\n`) +
      `Port ${settings.port} must be open to them in this machine's firewall.\n` +
      `Only people you invite get in: node ${programPath()} invite <name> --repo <url>`,
  );
}

/** Undoes `install`. The database and the log stay, and so does everything while the relay cannot be stopped. */
export async function uninstall(db: string): Promise<void> {
  const file = servicePath();
  if (!existsSync(file) && !existsSync(settingsPath())) throw new Error(`nothing to uninstall: there is no ${file}`);
  if (process.platform === 'linux') requireSystemd('uninstall', 'Nothing was changed, and a relay that runs goes on. After `su`, log in as this user instead, over ssh for example, then run uninstall again');
  stop();
  // What `stop` gives back does not tell: launchd also says no when there is nothing to stop, and can still be busy with it after a yes.
  if (!(await until(() => !runs(), 5_000))) {
    const byHand = process.platform === 'darwin' ? `launchctl bootout ${domain()}/${LABEL}` : `systemctl --user stop ${NAME}`;
    throw new Error(`the relay still runs, and nothing was removed. Stop it with \`${byHand}\`, which says why when it cannot, then run uninstall again`);
  }
  const gone = [file, settingsPath(), programPath()].filter((path) => existsSync(path));
  for (const path of gone) rmSync(path);
  if (process.platform === 'linux') attempt('systemctl', '--user', 'daemon-reload');
  console.log(`The relay was stopped, and does not start by itself any more. Removed:\n${gone.map((path) => `  ${path}\n`).join('')}Kept: the database, with who was invited: ${db}`);
}
