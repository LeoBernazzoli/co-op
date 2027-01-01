import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { sanitizeUser } from '@coop/protocol';
import { gitUserName, mainRemote, repoKey, settingsOnMain } from './git.ts';
import { FILE_NOT_VALID, INVITE_NOT_WHOLE, RELAY_NOT_CONFIRMED, REPOSITORY_FILE_NOT_VALID, SECRET_IN_ADDRESS, SECRET_IN_REPOSITORY, TOKEN_NOT_FOR_REPOSITORY } from './relay.ts';
import type { Repo } from './repo.ts';

declare const __COOP_BUILD__: string | undefined;
/** Identifies the code a daemon is running, so a hook from a newer plugin replaces an older daemon. */
export const BUILD: string = typeof __COOP_BUILD__ === 'string' ? __COOP_BUILD__ : 'dev';

export interface Config {
  /** WebSocket URL of the team's relay, or null when none is configured (the daemon then stays local). Safe to show. */
  server: string | null;
  /** Why no connection is tried: a secret was put in that address, only the repository gives it, or the invite or a settings file is broken. In fixed words, never what was set. */
  serverProblem: string | null;
  /** What is written in a settings file and does not count, and why; null when everything does. In fixed words too. */
  notApplied: string | null;
  /** The secret of a personal invite, or the team token. Read from the environment, or from the file the user keeps it in (see ownFile): it is never written to disk by coop. */
  token: string;
  /** How teammates' agents see this developer. */
  user: string;
  /** Whether the current prompt is shared as "what I am working on". */
  sharePrompt: boolean;
  /** Whether the agent's plan and task list are shared. */
  sharePlan: boolean;
  /**
   * Whether teammates' agents may read this checkout's unmerged version of the
   * files it changed. Off unless asked for: it is the one thing that sends code.
   */
  shareCode: boolean;
  /**
   * Whether this checkout may take a teammate's unmerged version of a file into
   * its working tree to build on it (`coop adopt`). On unless switched off.
   */
  adopt: boolean;
  /** What names this checkout's board (see `repoKey`): a session that finds another one, an origin set by now or a fork's project, starts a new daemon. */
  board: string | null;
}

/** First non-empty value among the given environment variables. */
function env(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

/** Plugin options arrive as CLAUDE_PLUGIN_OPTION_<KEY>; accept both spellings of the key. */
const option = (key: string): string | undefined =>
  env(`CLAUDE_PLUGIN_OPTION_${key.toUpperCase()}`, `CLAUDE_PLUGIN_OPTION_${key}`);

function parseSettings(text: string): Record<string, unknown> | null {
  const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
  return typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown> | null) : null;
}

const enabled = (value: string | undefined) => !['false', '0', 'no', 'off'].includes((value ?? 'true').toLowerCase());
const asked = (value: string | undefined) => ['true', '1', 'yes', 'on'].includes((value ?? '').toLowerCase());

/** Whether this process's own environment, or a plugin option in it, keeps the prompts of its session home. */
export const keepsPrompt = (): boolean => !enabled(env('COOP_SHARE_PROMPT') ?? option('share_prompt'));

/** Whether the project's main asks for code sharing: a branch or a pull request alone does not. */
async function sharedOnMain(root: string): Promise<boolean> {
  try {
    return parseSettings((await settingsOnMain(root, await mainRemote(root))) ?? '{}')?.shareCode === true;
  } catch {
    return false;
  }
}

/** An address on this machine: what is sent there does not leave it. */
function isLocal(address: string): boolean {
  try {
    return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(address).hostname);
  } catch {
    return false;
  }
}

/** Empty when there is no such file, null when it cannot be read as settings. Some Windows editors and PowerShell 5.1 put a byte order mark first, and PowerShell writes UTF-16LE. */
function readJson(path: string): Record<string, unknown> | null {
  try {
    const bytes = readFileSync(path);
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      if (bytes.length % 2 !== 0) return null;
      return parseSettings(bytes.subarray(2).toString('utf16le'));
    }
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return parseSettings(bytes.subarray(2).swap16().toString('utf16le'));
    return parseSettings(bytes.toString('utf8'));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : null;
  }
}

/**
 * The two halves of the line `coop-server invite` prints, `<address>#<secret>`; null for a team token, which may hold a #.
 * An address without its ws:// is still one: the secret must not go anywhere else. Quotes around the line are not part of it,
 * nor are the spaces and line breaks that a chat puts in it.
 */
function inviteOf(token: string | undefined): { address: string; secret: string } | null {
  const [, address, secret] = /^(.+)#([^#]*)$/.exec((token ?? '').replace(/\s/g, '').replace(/^(["'`“‘])(.*)["'`”’]$/, '$2')) ?? [];
  return address !== undefined && secret !== undefined && (address.includes('://') || /^[\w-]{43}$/.test(secret)) ? { address, secret } : null;
}

/** An address as it may be shown: without what follows a #, and not at all when it is something else, such as a token. */
function shownAddress(raw: string): string {
  const address = raw.split('#')[0]!.trim();
  return !raw || (/[.:/]/.test(address) && !/[\s\p{C}]/u.test(address)) ? address : '(not shown: it does not look like an address)';
}

/** The settings of each file under the names that do not count there: those of the other file, and their twins. */
const NOT_IN_OWN_FILE = { server: 'server_url', serverUrl: 'server_url', teamToken: 'team_token', displayName: 'display_name', sharePrompt: 'share_prompt', sharePlan: 'share_plan', shareCode: 'share_code' };
const NOT_IN_REPOSITORY_FILE = { server_url: 'server', serverUrl: 'server', share_code: 'shareCode' };

/** The four switches `~/.coop/config.json` has, and the words that count as on and off for them. */
const SWITCHES = ['share_prompt', 'share_plan', 'share_code', 'adopt'];
const ON = ['true', '1', 'yes', 'on'];
const OFF = ['false', '0', 'no', 'off'];

/** What is said of them, in these words only: anyone can write a `.coop.json` in a repository they get others to clone. */
const misnamed = (file: Record<string, unknown> | null, names: Record<string, string>, where: string): string[] =>
  Object.entries(names).flatMap(([wrong, right]) => (file && Object.hasOwn(file, wrong) && !Object.hasOwn(file, right) ? [`"${wrong}" in ${where} does not count: there it is called "${right}"`] : []));

/** How many letters, added, left out or changed, turn one name into the other. */
function edits(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length]!;
}

/** A name nearly one of the four switches and none of them: another case, `-` for `_`, a letter too many. It does not count, and that is said with the four names (#915). */
const nearly = (file: Record<string, unknown> | null, where: string): string[] => {
  const correct = SWITCHES.map((name) => name.replace(/_/g, ''));
  return Object.keys(file ?? {})
    .filter((key) => !SWITCHES.includes(key) && !Object.hasOwn(NOT_IN_OWN_FILE, key))
    .filter((key) => {
      const plain = key.toLowerCase().replace(/[^a-z0-9]/g, '');
      return correct.some((name) => edits(plain, name) <= 1);
    })
    .map((key) => `"${key}" in ${where} does not count: the settings are ${SWITCHES.map((name) => `"${name}"`).join(', ').replace(/, ([^,]*)$/, ' and $1')}`);
};

/** A switch set to something that is neither on nor off, and what it counts as. Never the value itself: the invite is in that file too (#915). */
const unclear = (file: Record<string, unknown> | null, where: string): string[] =>
  SWITCHES.flatMap((key) => {
    if (!file || !Object.hasOwn(file, key)) return [];
    const word = String(file[key] ?? '').trim().toLowerCase();
    if (!word || ON.includes(word) || OFF.includes(word)) return [];
    return [`"${key}" in ${where} is neither on nor off, so it counts as ${enabled(word) ? 'on' : 'off'}`];
  });

/**
 * `~/.coop/config.json`, which a user of an agent without plugin options (Codex, Cursor, Copilot, OpenCode, Droid, Antigravity, Amp, Cline, Devin, Junie, Kiro) makes: the same
 * keys. It counts for the relay it names, in its invite or else its `server_url`, and no other, so that its token never reaches the address
 * a repository's `.coop.json` gives. A setting switched off in it counts for every relay, and a file that cannot be read may hold one.
 */
function ownFile(server: string | undefined): { own: (key: string) => string | undefined; ignores: (key: string) => boolean; problem: string | null; unknown: string[] } {
  const file = readJson(join(homedir(), '.coop', 'config.json'));
  const read = (key: string) => String(file?.[key] ?? '').trim() || undefined;
  const named = inviteOf(read('team_token'))?.address ?? read('server_url');
  const counts = named && (!server || server === named);
  const own = (key: string) => {
    if (!/^(share_|adopt$)/.test(key)) return counts ? read(key) : undefined;
    if (!file) return 'false';
    return counts || !enabled(read(key)) ? read(key) : undefined;
  };
  return {
    own,
    ignores: (key) => read(key) !== undefined && own(key) === undefined,
    problem: !file ? FILE_NOT_VALID : read('team_token') && !named ? INVITE_NOT_WHOLE : null,
    unknown: [...misnamed(file, NOT_IN_OWN_FILE, '~/.coop/config.json'), ...nearly(file, '~/.coop/config.json'), ...unclear(file, '~/.coop/config.json')],
  };
}

/**
 * Precedence: COOP_* environment, then the plugin's options, then the user's own file, then `.coop.json`
 * committed at the repo root (the server URL, `shareCode` and `adopt`, so a team shares them by cloning).
 * An invite names its own relay: its secret goes there, whatever address is given elsewhere. A team token goes only to
 * an address of the user's own: anyone can write a `.coop.json` in a repository they get others to clone. For the same
 * reason nothing at all goes to an address that only it gives, unless it is on this machine, and its `shareCode`
 * counts only from the project's main and for who has set a relay.
 */
export async function resolveConfig(repo: Repo): Promise<Config> {
  const file = readJson(join(repo.root, '.coop.json'));
  const shared = file ?? {};
  const named = env('COOP_SERVER') ?? option('server_url');
  const given = env('COOP_TOKEN') ?? option('team_token');
  const { own, ignores, problem, unknown } = ownFile(inviteOf(given)?.address ?? named);
  const setting = (key: string) => option(key) ?? own(key);
  const token = given ?? own('team_token') ?? '';
  const invite = inviteOf(token);
  const personal = invite?.address ?? named ?? own('server_url');
  const address = personal ?? (typeof shared.server === 'string' ? shared.server.trim() : '');
  // Without its # an invite is only an address; without an address, only a secret, or the text it was to replace.
  const broken = invite ? !invite.secret || invite.address.includes('#') : token && (!address || /^wss?:\/\//.test(token));
  const serverProblem = invite && broken ? INVITE_NOT_WHOLE : address.includes('#') ? (personal ? SECRET_IN_ADDRESS : SECRET_IN_REPOSITORY) : broken ? INVITE_NOT_WHOLE : token ? (personal ? null : TOKEN_NOT_FOR_REPOSITORY) : (problem ?? (personal ? null : !file ? REPOSITORY_FILE_NOT_VALID : address && !isLocal(address) ? RELAY_NOT_CONFIRMED : null));
  const user =
    sanitizeUser(env('COOP_USER') ?? setting('display_name') ?? (await gitUserName(repo.root)) ?? '') ||
    sanitizeUser(userInfo().username) ||
    'someone';
  const share = env('COOP_SHARE_CODE') ?? setting('share_code');
  const teamAsks = share === undefined && shared.shareCode === true;
  const teamShares = teamAsks && Boolean(personal) && (await sharedOnMain(repo.root));
  const notApplied = [
    problem === FILE_NOT_VALID && serverProblem !== problem && `${FILE_NOT_VALID}. Until it is fixed, prompts, plans and code are not shared and coop adopt is off, unless the environment or a plugin option says otherwise`,
    !file && serverProblem !== REPOSITORY_FILE_NOT_VALID && REPOSITORY_FILE_NOT_VALID,
    teamAsks && !teamShares && '"shareCode": true in .coop.json counts only once it is on the main branch of the remote, and for who has set the relay in their own settings: your code is not shared',
    ((share === undefined && ignores('share_code')) || (!env('COOP_USER') && !option('display_name') && ignores('display_name'))) &&
      'share_code and display_name in ~/.coop/config.json count only for the relay which that file names, and this checkout uses another or none',
    ...unknown,
    ...misnamed(file, NOT_IN_REPOSITORY_FILE, '.coop.json'),
  ].filter(Boolean);
  return {
    server: shownAddress(address) || (serverProblem && "your team's relay"),
    serverProblem,
    notApplied: notApplied.join('; ') || null,
    token: invite?.secret ?? token,
    user,
    sharePrompt: enabled(env('COOP_SHARE_PROMPT') ?? setting('share_prompt')),
    sharePlan: enabled(env('COOP_SHARE_PLAN') ?? setting('share_plan')),
    // A team can switch it on for its repository in `.coop.json`; each developer's own setting wins.
    shareCode: teamShares || asked(share),
    adopt: file !== null && enabled(String(shared.adopt ?? 'true').trim()) && enabled(env('COOP_ADOPT') ?? setting('adopt')),
    board: await repoKey(repo.root),
  };
}

/**
 * A digest of resolved settings (never the values themselves: one of them is
 * the team token). A daemon keeps the settings it started with, so a session
 * that starts with other ones replaces it instead of inheriting a stale server,
 * token or name.
 */
export function settingsDigest(config: Config): string {
  // COOP_GRAPH is read by the daemon as it starts (codegraph.ts): it is one of these settings too.
  const graph = process.env.COOP_GRAPH?.trim() ?? '';
  // So is the Node.js it runs on, which may have been too old (#448), and what Node itself reads once, as it starts: which certificates are trusted, and the proxy the relay link goes through,
  // whose address counts only with that switch at 1. It can hold a password, so it is put in no message, file or log.
  const proxy = process.env.NODE_USE_ENV_PROXY === '1' ? ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy'] : [];
  const node = ['NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA', 'NODE_USE_ENV_PROXY', ...proxy].map((name) => process.env[name] ?? '');
  return createHash('sha256').update(JSON.stringify({ ...config, graph, node, version: process.version })).digest('hex').slice(0, 24);
}
