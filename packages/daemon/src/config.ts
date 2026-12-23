import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { sanitizeUser } from '@coop/protocol';
import { gitUserName, projectOf, type Project } from './git.ts';
import { FILE_NOT_VALID, INVITE_NOT_WHOLE, SECRET_IN_ADDRESS, SECRET_IN_REPOSITORY, TOKEN_NOT_FOR_REPOSITORY } from './relay.ts';
import type { Repo } from './repo.ts';

declare const __COOP_BUILD__: string | undefined;
/** Identifies the code a daemon is running, so a hook from a newer plugin replaces an older daemon. */
export const BUILD: string = typeof __COOP_BUILD__ === 'string' ? __COOP_BUILD__ : 'dev';

export interface Config {
  /** WebSocket URL of the team's relay, or null when none is configured (the daemon then stays local). Safe to show. */
  server: string | null;
  /** Why no connection is tried: a secret was put in that address, it is the repository's and there is a token, or the invite or the user's own file is broken. In fixed words, never what was set. */
  serverProblem: string | null;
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
  /** The project whose board this checkout is on instead of its own fork's: a session that finds another one starts a new daemon. */
  project: Project | null;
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

/** Empty when there is no such file, null when it cannot be read as settings. Some Windows editors put a byte order mark first. */
function readJson(path: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    return typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown> | null) : null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : null;
  }
}

/**
 * The two halves of the line `coop-server invite` prints, `<address>#<secret>`; null for a team token, which may hold a #.
 * An address without its ws:// is still one: the secret must not go anywhere else. Quotes around the line are not part of it.
 */
function inviteOf(token: string | undefined): { address: string; secret: string } | null {
  const [, address, secret] = /^(.+)#([^#]*)$/s.exec((token ?? '').replace(/^(["'`“‘])(.*)["'`”’]$/s, '$2')) ?? [];
  return address !== undefined && secret !== undefined && (address.includes('://') || /^[\w-]{43}$/.test(secret)) ? { address: address.trim(), secret: secret.trim() } : null;
}

/** An address as it may be shown: without what follows a #, and not at all when it is something else, such as a token. */
function shownAddress(raw: string): string {
  const address = raw.split('#')[0]!.trim();
  return !raw || (/[.:/]/.test(address) && !/[\s\p{C}]/u.test(address)) ? address : '(not shown: it does not look like an address)';
}

/**
 * `~/.coop/config.json`, which a user of an agent without plugin options (Codex, Cursor, Copilot, OpenCode, Droid, Antigravity, Amp, Cline) makes: the same
 * keys. It counts for the relay it names, in its invite or else its `server_url`, and no other, so that its token never reaches the address
 * a repository's `.coop.json` gives.
 */
function ownFile(server: string | undefined): { own: (key: string) => string | undefined; problem: string | null } {
  const file = readJson(join(homedir(), '.coop', 'config.json'));
  const read = (key: string) => String(file?.[key] ?? '').trim() || undefined;
  const named = inviteOf(read('team_token'))?.address ?? read('server_url');
  return {
    own: named && (!server || server === named) ? read : () => undefined,
    problem: !file ? FILE_NOT_VALID : read('team_token') && !named ? INVITE_NOT_WHOLE : null,
  };
}

/**
 * Precedence: COOP_* environment, then the plugin's options, then the user's own file, then `.coop.json`
 * committed at the repo root (the server URL, `shareCode` and `adopt`, so a team shares them by cloning).
 * An invite names its own relay: its secret goes there, whatever address is given elsewhere. A team token goes only to
 * an address of the user's own: anyone can write a `.coop.json` in a repository they get others to clone.
 */
export async function resolveConfig(repo: Repo): Promise<Config> {
  const shared = readJson(join(repo.root, '.coop.json')) ?? {};
  const named = env('COOP_SERVER') ?? option('server_url');
  const given = env('COOP_TOKEN') ?? option('team_token');
  const { own, problem } = ownFile(inviteOf(given)?.address ?? named);
  const setting = (key: string) => option(key) ?? own(key);
  const token = given ?? own('team_token') ?? '';
  const invite = inviteOf(token);
  const personal = invite?.address ?? named ?? own('server_url');
  const address = personal ?? (typeof shared.server === 'string' ? shared.server.trim() : '');
  // Without its # an invite is only an address; without an address, only a secret, or the text it was to replace.
  const broken = invite ? !invite.secret || invite.address.includes('#') : token && (!address || /^wss?:\/\//.test(token));
  const serverProblem = invite && broken ? INVITE_NOT_WHOLE : address.includes('#') ? (personal ? SECRET_IN_ADDRESS : SECRET_IN_REPOSITORY) : broken ? INVITE_NOT_WHOLE : token ? (personal ? null : TOKEN_NOT_FOR_REPOSITORY) : problem;
  const user =
    sanitizeUser(env('COOP_USER') ?? setting('display_name') ?? (await gitUserName(repo.root)) ?? '') ||
    sanitizeUser(userInfo().username) ||
    'someone';
  const enabled = (value: string | undefined) => !['false', '0', 'no', 'off'].includes((value ?? 'true').toLowerCase());
  const asked = (value: string | undefined) => ['true', '1', 'yes', 'on'].includes((value ?? '').toLowerCase());
  const share = env('COOP_SHARE_CODE') ?? setting('share_code');
  return {
    server: shownAddress(address) || (serverProblem && "your team's relay"),
    serverProblem,
    token: invite?.secret ?? token,
    user,
    sharePrompt: enabled(env('COOP_SHARE_PROMPT') ?? option('share_prompt')),
    sharePlan: enabled(env('COOP_SHARE_PLAN') ?? option('share_plan')),
    // A team can switch it on for a repository in `.coop.json`; each developer's own setting wins.
    shareCode: share === undefined ? shared.shareCode === true : asked(share),
    adopt: shared.adopt !== false && enabled(env('COOP_ADOPT') ?? setting('adopt')),
    project: await projectOf(repo.root),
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
  // So is NODE_EXTRA_CA_CERTS, read by Node itself once: it is how a relay's private certificate is trusted.
  const ca = process.env.NODE_EXTRA_CA_CERTS?.trim() ?? '';
  return createHash('sha256').update(JSON.stringify({ ...config, graph, ...(ca ? { ca } : {}) })).digest('hex').slice(0, 24);
}
