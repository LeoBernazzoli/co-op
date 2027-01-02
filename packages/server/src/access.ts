import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LIMITS } from '@coop/protocol';
import { bareAddress, roomFor, splitRemote, writtenAddress } from '../../daemon/src/git.ts';

/** Opens the relay's database, shared by a running relay and the commands. Only its owner can read it, also when an older relay made it. */
export function openDatabase(path: string): DatabaseSync {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, 'a', 0o600));
    // SQLite gives the files it adds next to it the mode of the database.
    for (const file of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(file)) chmodSync(file, 0o600);
  }
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
  return db;
}

/** Held by the relay that runs on this database: a second one splits the team in two, and shows everyone on the first as gone. The system lets go of it however that process ends. */
export function holdDatabase(path: string): DatabaseSync | null {
  if (path === ':memory:') return null;
  closeSync(openSync(`${path}-lock`, 'a', 0o600));
  const held = new DatabaseSync(`${path}-lock`);
  try {
    // For the one before it to finish, when a relay is started again.
    held.exec('PRAGMA busy_timeout = 5000; BEGIN EXCLUSIVE');
  } catch (error) {
    held.close();
    throw (error as { errcode?: number }).errcode === 5 ? new Error(`another relay already runs on ${path}: stop that one, or give this one a database of its own with --db`) : error;
  }
  return held;
}

/** What makes two spellings of a name one person. */
export const nameKey = (name: string): string => name.normalize('NFKC').toLowerCase();

/** The name as it is kept. Throws for one that teammates could not type, or could mistake for another. */
function personName(raw: string): string {
  const name = raw.trim().normalize('NFC');
  if (!name) throw new Error('the name is empty');
  if (name.length > LIMITS.maxUserLength) throw new Error(`the name is longer than ${LIMITS.maxUserLength} characters`);
  if (/^[@-]/.test(name)) throw new Error('a name cannot start with @ or -');
  if (/[\p{C}\p{Default_Ignorable_Code_Point}]|(?! )\p{Z}| {2}/u.test(name)) throw new Error('the name holds characters that do not show: control characters, invisible ones, or unusual spaces');
  return name;
}

/** An address a person could write: a host and a path, something with a scheme, or an scp-like `git@host:path`. */
const looksLikeAddress = (part: string): boolean => bareAddress(part) || part.includes(':');

/**
 * What an address on Azure DevOps names: a repository is `org/project/repo` (over ssh too, as `v3/org/project/repo`),
 * and `org/_git/repo` is the same repository that is written `org/repo/repo`. Its page in the browser is below that
 * (`org/project/_git/repo/pullrequest/12`), and a project or an organization alone names no repository: both are to be
 * refused, the page with the address to write instead. Null for an address of another host.
 */
function azureAddress(url: string): { write: string; page: boolean } | null {
  const remote = splitRemote(bareAddress(url) ? `https://${url}` : url);
  if (!remote) return null;
  const host = remote.host.toLowerCase();
  const known = ['dev.azure.com', 'ssh.dev.azure.com', 'vs-ssh.visualstudio.com'].includes(host);
  // An organization is named by the host of its own: `acme.visualstudio.com`.
  const organization = known ? undefined : /^([^.]+)\.visualstudio\.com$/.exec(host)?.[1];
  if (!known && !organization) return null;
  const parts = remote.path.replace(/\.git$/i, '').toLowerCase().split('/').filter((part) => part !== '');
  // An organization of its own is in the host, and over ssh the path starts with `v3`.
  const path = organization
    ? [organization, ...(parts[0] === 'defaultcollection' ? parts.slice(1) : parts)]
    : remote.ssh && parts[0] === 'v3'
      ? parts.slice(1)
      : parts;
  // `org/_git/repo` has the name of the repository twice: once as the project, once as the repository.
  const git = path.indexOf('_git');
  const [org, project, repo] = git === 1 ? [path[0], path[2], path[2]] : git === 2 ? [path[0], path[1], path[3]] : [path[0], path[1], path[2]];
  // What starts with `_` there is a page of the project: `_workitems/edit/12`.
  if (!org || !project || !repo || (git < 0 && !remote.ssh && repo.startsWith('_'))) return { write: '', page: false };
  return { write: `dev.azure.com/${org}/${project}/${repo}`, page: path.length !== (git === 2 ? 4 : 3) };
}

/** The board a `--repo` stands for, named as `coop status` names it. */
function boardOf(repo: string): string {
  const url = repo.trim();
  if (/^root:[0-9a-f]{40,64}$/.test(url)) return url;
  if (url.startsWith('root:')) throw new Error('--repo root: takes the whole hash of the first commit, as `git rev-list --max-parents=0 HEAD` prints it');
  const board = writtenAddress(url);
  const local = /^(\/|\\\\|[a-z]:[\\/])/i.test(board);
  // Two addresses in one --repo, with a comma, a space or both between them: each is a --repo of its own.
  if (!local && url.split(/[,\s]+/).filter(looksLikeAddress).length > 1) {
    throw new Error('--repo takes one repository: write --repo again for each of them');
  }
  // A whole `git clone ...` command, or an address in the curly quotes of a chat.
  // A space further on is fine: Azure DevOps has projects with one.
  const start = url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/:]/, 1)[0] ?? '';
  const noAddress = /\s/.test(start) || /^[\u2018-\u201f]|[\u2018-\u201f]$/.test(url);
  if (!local && (noAddress || !((bareAddress(url) || url.includes(':')) && /^[^/]+\/./.test(board)))) {
    throw new Error('--repo is not the address of a repository: write it as in `git remote get-url origin`, for example github.com/acme/shop');
  }
  if (!local && board.includes('*')) {
    throw new Error('--repo takes one repository: write --repo again for each of them');
  }
  const [host = '', ...path] = board.split('/');
  if (!local) {
    // On GitLab, on a server of one's own too, all that comes after /-/ is a page.
    const dash = path.indexOf('-');
    if (dash !== -1) {
      const repo = path.slice(0, dash);
      throw new Error(
        repo.length > 1
          ? `--repo is not the address of a repository: write ${[host, ...repo].join('/')}`
          : '--repo is not the address of a repository: write it as in `git remote get-url origin`, for example github.com/acme/shop',
      );
    }
    // On github.com, bitbucket.org and codeberg.org a repository is an owner and a name: no page below it, and no owner alone.
    if (['github.com', 'bitbucket.org', 'codeberg.org'].includes(host) && path.length !== 2) {
      throw new Error(
        path.length > 2
          ? `--repo is not the address of a repository: write ${host}/${path[0]}/${path[1]}`
          : '--repo is not the address of a repository: write it as in `git remote get-url origin`, for example github.com/acme/shop',
      );
    }
    // On gitlab.com a group can hold groups, so a repository has two parts or more, never an owner alone.
    if (host === 'gitlab.com' && path.length < 2) {
      throw new Error('--repo is not the address of a repository: write it as in `git remote get-url origin`, for example github.com/acme/shop');
    }
    // On Azure DevOps a page of a repository and a project of its own are refused, as on the hosts above.
    const azure = azureAddress(url);
    if (azure) {
      if (!azure.write) throw new Error('--repo is not the address of a repository: write it as in `git remote get-url origin`, for example github.com/acme/shop');
      if (azure.page) throw new Error(`--repo is not the address of a repository: write ${azure.write}`);
    }
    // On a Bitbucket Server a repository is `scm/project/repo` to git, and `projects/PROJECT/repos/cart` is its page in the browser.
    if ((path[0] === 'projects' || path[0] === 'users') && path[2] === 'repos' && path[3]) {
      throw new Error(`--repo is not the address of a repository: write ${host}/${path[0] === 'projects' ? path[1] : `~${path[1]}`}/${path[3]}`);
    }
    // On a host of one's own (GitHub Enterprise, Gitea, Forgejo), a PR, issue, tree or blob page sits below owner/repo.
    // A self-hosted GitLab can nest groups, so only those page shapes are refused (never path.length > 2).
    if (path.length >= 4 && ((['pull', 'pulls', 'issues'].includes(path[2] ?? '') && /^\d+$/.test(path[3] ?? '')) || ['tree', 'blob'].includes(path[2] ?? ''))) {
      throw new Error(`--repo is not the address of a repository: write ${host}/${path[0]}/${path[1]}`);
    }
  }
  return board;
}

const MOVED_ROOMS = 'CREATE TABLE IF NOT EXISTS moved_room (room TEXT PRIMARY KEY)';

/** The relay sees the board and its invites change together, even when it is running. */
export function moveRepo(db: DatabaseSync, oldAddress: string, newAddress: string): { from: string; to: string } {
  const from = boardOf(oldAddress);
  const to = boardOf(newAddress);
  const source = roomFor(from);
  const destination = roomFor(to);
  if (source === destination) throw new Error('the two addresses name the same repository');

  db.exec('BEGIN IMMEDIATE');
  try {
    // An invite can exist before the first start creates the board tables.
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((row) => row.name));
    let found = false;
    if (tables.has('access')) {
      const accounts = db.prepare(`
        UPDATE access SET repos = (
          SELECT json_group_array(DISTINCT CASE value WHEN ? THEN ? ELSE value END) FROM json_each(repos)
        ) WHERE EXISTS (SELECT 1 FROM json_each(repos) WHERE value = ?)
        RETURNING removed
      `).all(from, to, from);
      found = accounts.some((row) => !row.removed);
    }

    const byCheckout = ['presence', 'plan', 'left_board'];
    const byId = ['note', 'decision'];
    // If a checkout has already reached the destination, keep its work there.
    for (const table of byCheckout) {
      if (!tables.has(table)) continue;
      const duplicates = db.prepare(`DELETE FROM ${table} WHERE room = ? AND client_id IN (SELECT client_id FROM ${table} WHERE room = ?)`).run(source, destination);
      // The old sockets are going away. A checkout is online again when it connects at the new address.
      const moved = table === 'presence'
        ? db.prepare('UPDATE presence SET room = ?, online = 0, updated_at = CASE WHEN online THEN ? ELSE updated_at END WHERE room = ?').run(destination, Date.now(), source)
        : db.prepare(`UPDATE ${table} SET room = ? WHERE room = ?`).run(destination, source);
      if (duplicates.changes || moved.changes) found = true;
    }
    // Note and decision ids are unique across rooms. Delivery receipts and checkout owners use those ids or client ids alone.
    for (const table of byId) {
      if (tables.has(table) && db.prepare(`UPDATE ${table} SET room = ? WHERE room = ?`).run(destination, source).changes) found = true;
    }
    if (!found) throw new Error(`no board or invite for ${from}`);

    // A team token normally opens any address. Keep the old one closed, but allow moving back.
    db.exec(MOVED_ROOMS);
    db.prepare('DELETE FROM moved_room WHERE room = ?').run(destination);
    db.prepare('INSERT INTO moved_room (room) VALUES (?)').run(source);
    // A socket can still write between the move and the relay's next access check.
    // Block those inserts in SQLite itself, including the insert side of an upsert.
    for (const table of [...byCheckout, ...byId]) {
      if (tables.has(table)) {
        db.exec(`CREATE TRIGGER IF NOT EXISTS moved_${table} BEFORE INSERT ON ${table}
          WHEN EXISTS (SELECT 1 FROM moved_room WHERE room = NEW.room)
          BEGIN SELECT RAISE(ABORT, 'repository has moved'); END`);
      }
    }
    db.exec('COMMIT');
    return { from, to };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** The secret in what a client presents: the secret alone, or the whole line `invite` printed. */
export const secretHash = (token: string): string =>
  createHash('sha256').update(token.trim().slice(token.trim().lastIndexOf('#') + 1)).digest('hex');

export interface Person {
  key: string;
  name: string;
  /** The boards it opens. */
  repos: string[];
  created: number;
  /** 0: never. */
  lastSeen: number;
  removed: boolean;
}

/** Who may use the relay: one access per person. Only the hash of each secret is kept. */
export class People {
  private readonly db: DatabaseSync;
  private version: unknown;

  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      ${MOVED_ROOMS};
      -- A removed access stays as a row: its secret is told from an unknown one, and a relay that had people never opens to everyone.
      CREATE TABLE IF NOT EXISTS access (
        name_key TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        secret_hash TEXT NOT NULL UNIQUE,
        repos TEXT NOT NULL,
        created INTEGER NOT NULL,
        last_seen INTEGER NOT NULL DEFAULT 0,
        removed INTEGER NOT NULL DEFAULT 0
      );
      -- Whose checkout each client id is: the person who first used it.
      CREATE TABLE IF NOT EXISTS checkout (
        client_id TEXT PRIMARY KEY,
        name_key TEXT NOT NULL
      );
    `);
    this.changed();
  }

  moved(room: string): boolean {
    return this.db.prepare('SELECT 1 FROM moved_room WHERE room = ?').get(room) !== undefined;
  }

  private currentBoard(repo: string): string {
    const board = boardOf(repo);
    if (this.moved(roomFor(board))) throw new Error(`${board} has moved: use the new repository address`);
    return board;
  }

  /** Makes an access and returns its secret, which is kept nowhere. */
  invite(rawName: string, rawRepos: string[]): { name: string; repos: string[]; secret: string } {
    const name = personName(rawName);
    const repos = [...new Set(rawRepos.map((repo) => this.currentBoard(repo)))];
    if (repos.length === 0) throw new Error('say which repository it opens: --repo <url>, once for each');
    const secret = randomBytes(32).toString('base64url');
    const { changes } = this.db
      .prepare(
        `INSERT INTO access (name_key, name, secret_hash, repos, created) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (name_key) DO UPDATE SET name = excluded.name, secret_hash = excluded.secret_hash,
           repos = excluded.repos, created = excluded.created, last_seen = 0, removed = 0
         WHERE removed = 1`,
      )
      .run(nameKey(name), name, secretHash(secret), JSON.stringify(repos), Date.now());
    if (!Number(changes)) throw new Error(`${name} already has an access. For one more repository: \`allow\` in place of \`invite\`. For a new secret, or fewer repositories: \`remove\` first, then \`invite\` again with every --repo`);
    return { name, repos, secret };
  }

  /** Adds repositories to a person's access, whose secret stays. Null when nobody has that name. */
  allow(rawName: string, rawRepos: string[]): { name: string; repos: string[] } | null {
    const added = rawRepos.map((repo) => this.currentBoard(repo));
    if (added.length === 0) throw new Error('say which repository to add: --repo <url>, once for each');
    // One statement: two of these commands at the same time both count.
    const row = this.db
      .prepare('UPDATE access SET repos = (SELECT json_group_array(DISTINCT value) FROM (SELECT value FROM json_each(repos) UNION ALL SELECT value FROM json_each(?))) WHERE name_key = ? AND removed = 0 RETURNING *')
      .get(JSON.stringify(added), nameKey(rawName.trim()));
    return row ? personFromRow(row) : null;
  }

  /** False when nobody has that name. */
  remove(name: string): boolean {
    return Number(this.db.prepare('UPDATE access SET removed = 1 WHERE name_key = ? AND removed = 0').run(nameKey(name.trim())).changes) > 0;
  }

  list(): Person[] {
    return this.db.prepare('SELECT * FROM access WHERE removed = 0 ORDER BY name_key').all().map(personFromRow);
  }

  /** Whether anyone was ever invited: from then on nobody gets in without an access. */
  any(): boolean {
    return this.db.prepare('SELECT 1 FROM access LIMIT 1').get() !== undefined;
  }

  find(hash: string): Person | null {
    const row = this.db.prepare('SELECT * FROM access WHERE secret_hash = ?').get(hash);
    return row ? personFromRow(row) : null;
  }

  /** Whether someone of that name was invited to the room's repository. Also when they were removed since: the notes that wait for them stay theirs. */
  invitedTo(name: string, room: string): boolean {
    const row = this.db.prepare('SELECT * FROM access WHERE name_key = ?').get(nameKey(name.trim()));
    return row !== undefined && opens(personFromRow(row), room);
  }

  /** One statement for all of them: each commit waits for the disk, and the relay with it. */
  seen(hashes: string[]): void {
    this.db.prepare('UPDATE access SET last_seen = ? WHERE secret_hash IN (SELECT value FROM json_each(?))').run(Date.now(), JSON.stringify(hashes));
  }

  /**
   * Makes the checkout this person's, unless it is someone else's. One left by a removed person is
   * free once it is off the board, so that a developer invited under another name keeps their checkout.
   */
  claim(clientId: string, key: string): boolean {
    const taken = this.db
      .prepare(
        `SELECT 1 FROM checkout c JOIN access a USING (name_key) WHERE c.client_id = ? AND c.name_key != ?
           AND (a.removed = 0 OR EXISTS (SELECT 1 FROM presence p WHERE p.client_id = c.client_id))`,
      )
      .get(clientId, key);
    if (taken) return false;
    this.db.prepare('INSERT OR REPLACE INTO checkout (client_id, name_key) VALUES (?, ?)').run(clientId, key);
    return true;
  }

  /** The name of the person whose checkout this is. */
  ownerOf(clientId: string): string | undefined {
    return this.db.prepare('SELECT name FROM checkout JOIN access USING (name_key) WHERE client_id = ?').get(clientId)?.name as string | undefined;
  }

  /** Whether another process (a command) wrote to the database since the last call. */
  changed(): boolean {
    const before = this.version;
    this.version = this.db.prepare('PRAGMA data_version').get()?.data_version;
    return this.version !== before;
  }
}

const personFromRow = (row: Record<string, unknown>): Person => ({
  key: row.name_key as string,
  name: row.name as string,
  repos: JSON.parse(row.repos as string),
  created: row.created as number,
  lastSeen: row.last_seen as number,
  removed: row.removed === 1,
});

const opens = (person: Person, room: string): boolean => person.repos.some((repo) => roomFor(repo) === room);

/** Whether the access is one, still, and opens the room; else the refusal, as `fail` takes it. */
export function refusal(person: Person | null, room: string): [code: string, message: string, reason?: string] | null {
  if (!person) return ['auth', 'unknown access: this relay lets in who has a personal invite. Ask whoever runs it for one (coop-server invite)', 'unknown'];
  if (person.removed) return ['auth', 'this access was removed. Ask whoever runs the relay for a new invite (coop-server invite)', 'removed'];
  if (!opens(person, room)) return ['repository', 'this access does not open this repository. Ask whoever runs the relay to add it (coop-server allow --repo)'];
  return null;
}
