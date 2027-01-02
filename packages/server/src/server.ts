import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import {
  LIMITS,
  PROTOCOL_VERSION,
  sanitizeCodeReply,
  sanitizeCodeRequest,
  sanitizeDecisionFields,
  sanitizeNoteFields,
  sanitizePlanUpdate,
  sanitizePresenceUpdate,
  sanitizeUser,
  text,
  type ClientMessage,
  type BuiltOn,
  type Decision,
  type Note,
  type PeerPlan,
  type Presence,
  type ServerMessage,
} from '@coop/protocol';
import { holdDatabase, nameKey, openDatabase, People, refusal, secretHash } from './access.ts';

export interface ServerOptions {
  port: number;
  host: string;
  /**
   * Shared team secret: whoever has it gets in, under any name, and personal accesses are not used.
   * Empty: only who was invited gets in; where nobody ever was, anyone, which is only allowed on loopback.
   */
  token: string;
  /** Nobody gets in without an invite, also while nobody has one: such a relay can start, on a network too. */
  invitedOnly?: boolean;
  /** SQLite file, or `:memory:`. */
  dbPath: string;
  /** How long the lights of a disconnected checkout are kept: its changes are still unmerged. */
  offlineTtlMs: number;
  /** Certificate chain and private key, PEM: the relay then speaks `wss://`. Without them, plain `ws://`. */
  tls?: TlsFiles;
  log?: (line: string) => void;
}

export interface TlsFiles {
  cert: string | Buffer;
  key: string | Buffer;
}

export interface RunningServer {
  port: number;
  /** Whether it speaks `wss://`. */
  tls: boolean;
  /**
   * Swaps in a renewed certificate and key for new connections; open ones keep theirs.
   * Throws, keeping the old pair, when the pair does not load. Only on a relay started with TLS.
   */
  reloadTls(tls: TlsFiles): void;
  close(): Promise<void>;
}

declare const __COOP_BUILD__: string | undefined;
export const BUILD = typeof __COOP_BUILD__ === 'string' ? __COOP_BUILD__ : 'dev';

const HELLO_TIMEOUT_MS = 5_000;
const LIVENESS_MS = 30_000;
/** How often a running relay looks for people removed by a command. */
const REMOVED_MS = 1_000;
const MOVED = 'this repository has moved: update the remote in this clone';
const SWEEP_MS = 5 * 60_000;
const HOUR_MS = 3_600_000;
/** A checkout the relay does not know gets the notes to everyone of this long; the ones to its user, all that are kept. */
const NEWCOMER_NOTES_MS = 24 * HOUR_MS;
/** What may wait for a client that reads too slowly, or not at all. Past it the client is dropped: it comes back to a fresh board. */
const MAX_QUEUED_BYTES = 16 * 1024 * 1024;
/** Lights and plans taken from one connection a second. A checkout sends at most about five. */
const MAX_BOARD_PER_SECOND = 10;
/**
 * What one person can have on one board, connected or not yet expired. Far above real use: forty agents that each
 * take a new worktree every hour stay under the first, sixty checkouts that each changed 500 files under the second.
 */
const MAX_CHECKOUTS_PER_PERSON = 500;
const MAX_BYTES_PER_PERSON = 8 * 1024 * 1024;

type Row = Record<string, unknown>;

export function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '::1' || host.startsWith('127.');
}

/** The `built_on` column: whose work the branch is built on, with `taking` and `commits` next to it. */
const stackFromRow = (row: Row): Pick<Presence, 'builtOn' | 'taking' | 'commits'> => {
  if (typeof row.built_on !== 'string' || !row.built_on) return {};
  const { taking, commits, ...builtOn } = JSON.parse(row.built_on);
  return { ...(builtOn.clientId ? { builtOn } : {}), ...(taking ? { taking } : {}), ...(commits ? { commits } : {}) };
};

const presenceFromRow = (row: Row): Presence => ({
  clientId: row.client_id as string,
  user: row.user as string,
  branch: row.branch as string,
  what: row.what as string,
  lights: JSON.parse(row.lights as string),
  ...(row.code === 1 ? { code: true } : {}),
  ...stackFromRow(row),
  version: row.version as number,
  online: row.online === 1,
  updatedAt: row.updated_at as number,
});

const planFromRow = (row: Row): PeerPlan => ({
  clientId: row.client_id as string,
  user: row.user as string,
  title: row.title as string,
  text: row.text as string,
  tasks: JSON.parse(row.tasks as string),
  nodes: JSON.parse(row.nodes as string),
  version: row.version as number,
  updatedAt: row.updated_at as number,
});

const noteFromRow = (row: Row): Note => ({
  id: row.id as string,
  from: row.from_user as string,
  fromClientId: row.from_client as string,
  to: row.to_user as string,
  about: row.about as string,
  text: row.text as string,
  at: row.at as number,
});

const decisionFromRow = (row: Row): Decision => ({
  id: row.id as string,
  node: row.node as string,
  text: row.text as string,
  author: row.author as string,
  authorClientId: row.author_client as string,
  commit: row.commit_sha as string,
  at: row.at as number,
});

/** The team's board, on disk: who is touching what, what they plan, what was decided, and the notes between them. */
class Store {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    // The same rule for a note that waits as for one that is passed on: SQLite's lower() knows ASCII only.
    this.db.function('name_key', { deterministic: true }, (name) => nameKey(String(name)));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS presence (
        room TEXT NOT NULL,
        client_id TEXT NOT NULL,
        user TEXT NOT NULL,
        branch TEXT NOT NULL,
        what TEXT NOT NULL,
        lights TEXT NOT NULL,
        version INTEGER NOT NULL,
        online INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (room, client_id)
      );
      CREATE TABLE IF NOT EXISTS plan (
        room TEXT NOT NULL,
        client_id TEXT NOT NULL,
        user TEXT NOT NULL,
        title TEXT NOT NULL,
        text TEXT NOT NULL,
        tasks TEXT NOT NULL,
        nodes TEXT NOT NULL,
        version INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (room, client_id)
      );
      CREATE TABLE IF NOT EXISTS note (
        id TEXT PRIMARY KEY,
        room TEXT NOT NULL,
        from_user TEXT NOT NULL,
        from_client TEXT NOT NULL,
        to_user TEXT NOT NULL,
        about TEXT NOT NULL,
        text TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS delivery (
        note_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        PRIMARY KEY (note_id, client_id)
      );
      -- Checkouts taken off the board, by when: one that is back is not new for as long as notes are kept.
      CREATE TABLE IF NOT EXISTS left_board (
        room TEXT NOT NULL,
        client_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (room, client_id)
      );
      CREATE TABLE IF NOT EXISTS decision (
        id TEXT PRIMARY KEY,
        room TEXT NOT NULL,
        node TEXT NOT NULL,
        text TEXT NOT NULL,
        author TEXT NOT NULL,
        author_client TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS decision_room ON decision (room, at);
      -- Older relays stored numbers that node:sqlite does not read back.
      UPDATE presence SET version = 0 WHERE version NOT BETWEEN ${Number.MIN_SAFE_INTEGER} AND ${Number.MAX_SAFE_INTEGER};
      UPDATE plan SET version = 0 WHERE version NOT BETWEEN ${Number.MIN_SAFE_INTEGER} AND ${Number.MAX_SAFE_INTEGER};
    `);
    // Added after the first databases were created.
    if (!this.db.prepare('PRAGMA table_info(presence)').all().some((column) => column.name === 'code')) {
      this.db.exec('ALTER TABLE presence ADD COLUMN code INTEGER NOT NULL DEFAULT 0');
    }
    if (!this.db.prepare('PRAGMA table_info(presence)').all().some((column) => column.name === 'built_on')) {
      this.db.exec("ALTER TABLE presence ADD COLUMN built_on TEXT NOT NULL DEFAULT ''");
    }
  }

  /** Nobody is connected when the relay starts. */
  allOffline(): void {
    this.db.exec('UPDATE presence SET online = 0');
  }

  getPresence(room: string, clientId: string): Presence | null {
    const row = this.db.prepare('SELECT * FROM presence WHERE room = ? AND client_id = ?').get(room, clientId);
    return row ? presenceFromRow(row) : null;
  }

  listPresence(room: string): Presence[] {
    return this.db.prepare('SELECT * FROM presence WHERE room = ? ORDER BY user, client_id').all(room).map(presenceFromRow);
  }

  /** Who is on a board as connected. */
  online(): { room: string; peer: Presence }[] {
    return this.db.prepare('SELECT * FROM presence WHERE online = 1').all().map((row) => ({ room: row.room as string, peer: presenceFromRow(row) }));
  }

  upsertPresence(room: string, p: Presence): void {
    this.db
      .prepare(
        `INSERT INTO presence (room, client_id, user, branch, what, lights, version, online, updated_at, code, built_on)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (room, client_id) DO UPDATE SET
           user = excluded.user, branch = excluded.branch, what = excluded.what, lights = excluded.lights,
           version = excluded.version, online = excluded.online, updated_at = excluded.updated_at, code = excluded.code,
           built_on = excluded.built_on`,
      )
      .run(room, p.clientId, p.user, p.branch, p.what, JSON.stringify(p.lights), p.version, p.online ? 1 : 0, p.updatedAt, p.code ? 1 : 0, p.builtOn || p.taking || p.commits ? JSON.stringify({ ...p.builtOn, taking: p.taking, commits: p.commits }) : '');
  }

  /** Whether the person's other checkouts already are all that one person can have on this board. */
  isFull(room: string, user: string, clientId: string): boolean {
    const others = this.db
      .prepare(
        `SELECT count(*) AS checkouts, total(octet_length(p.lights) + octet_length(p.built_on)
           + ifnull(octet_length(l.text) + octet_length(l.tasks) + octet_length(l.nodes), 0)) AS bytes
         FROM presence p LEFT JOIN plan l USING (room, client_id) WHERE p.room = ? AND p.user = ? AND p.client_id != ?`,
      )
      .get(room, user, clientId) as { checkouts: number; bytes: number };
    return others.checkouts >= MAX_CHECKOUTS_PER_PERSON || others.bytes > MAX_BYTES_PER_PERSON;
  }

  /** Drop offline checkouts not seen since `cutoff`, with their plans. Returns what was dropped. */
  expirePresence(cutoff: number): { room: string; clientId: string }[] {
    const rows = this.db.prepare('SELECT room, client_id FROM presence WHERE online = 0 AND updated_at < ?').all(cutoff);
    for (const row of rows) {
      this.db.prepare('INSERT OR REPLACE INTO left_board (room, client_id, at) VALUES (?, ?, ?)').run(row.room as string, row.client_id as string, Date.now());
      this.db.prepare('DELETE FROM presence WHERE room = ? AND client_id = ?').run(row.room as string, row.client_id as string);
      this.db.prepare('DELETE FROM plan WHERE room = ? AND client_id = ?').run(row.room as string, row.client_id as string);
    }
    return rows.map((row) => ({ room: row.room as string, clientId: row.client_id as string }));
  }

  listPlans(room: string): PeerPlan[] {
    return this.db.prepare("SELECT * FROM plan WHERE room = ? AND (title != '' OR text != '') ORDER BY user").all(room).map(planFromRow);
  }

  planText(room: string, clientId: string): unknown {
    return this.db.prepare('SELECT text FROM plan WHERE room = ? AND client_id = ?').get(room, clientId)?.text;
  }

  upsertPlan(room: string, p: PeerPlan): void {
    this.db
      .prepare(
        `INSERT INTO plan (room, client_id, user, title, text, tasks, nodes, version, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (room, client_id) DO UPDATE SET
           user = excluded.user, title = excluded.title, text = excluded.text, tasks = excluded.tasks,
           nodes = excluded.nodes, version = excluded.version, updated_at = excluded.updated_at`,
      )
      .run(room, p.clientId, p.user, p.title, p.text, JSON.stringify(p.tasks), JSON.stringify(p.nodes), p.version, p.updatedAt);
  }

  /** False when a note with this id already exists. */
  addNote(room: string, n: Note): boolean {
    const result = this.db
      .prepare('INSERT OR IGNORE INTO note (id, room, from_user, from_client, to_user, about, text, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(n.id, room, n.from, n.fromClientId, n.to, n.about, n.text, n.at);
    return Number(result.changes) > 0;
  }

  /** Notes addressed to `user` (or to everyone) that this checkout has not acknowledged yet. */
  pendingNotes(room: string, user: string, clientId: string, since: number): Note[] {
    return this.db
      .prepare(
        `SELECT n.* FROM note n
         WHERE n.room = ? AND n.at >= ? AND n.from_client != ?
           AND (n.to_user = '@all' OR name_key(n.to_user) = name_key(?))
           AND NOT EXISTS (SELECT 1 FROM delivery d WHERE d.note_id = n.id AND d.client_id = ?)
         ORDER BY n.at`,
      )
      .all(room, since, clientId, user, clientId)
      .map(noteFromRow);
  }

  /** Whether a checkout that is not on the board was here before. By its notes too: older relays did not keep who left. */
  wasHere(room: string, clientId: string): boolean {
    return (
      this.db
        .prepare('SELECT 1 FROM left_board WHERE room = ? AND client_id = ? UNION ALL SELECT 1 FROM delivery d JOIN note n ON n.id = d.note_id WHERE n.room = ? AND d.client_id = ? LIMIT 1')
        .get(room, clientId, room, clientId) !== undefined
    );
  }

  /** Notes to everyone from before `cutoff` are not news to this checkout. */
  skipOldNotes(room: string, clientId: string, cutoff: number): void {
    this.db.prepare("INSERT OR IGNORE INTO delivery (note_id, client_id) SELECT id, ? FROM note WHERE room = ? AND to_user = '@all' AND at < ?").run(clientId, room, cutoff);
  }

  ack(room: string, clientId: string, ids: string[]): void {
    const insert = this.db.prepare('INSERT OR IGNORE INTO delivery (note_id, client_id) SELECT id, ? FROM note WHERE id = ? AND room = ?');
    for (const id of ids) insert.run(clientId, id, room);
  }

  expireNotes(cutoff: number): void {
    this.db.prepare('DELETE FROM delivery WHERE note_id IN (SELECT id FROM note WHERE at < ?)').run(cutoff);
    this.db.prepare('DELETE FROM note WHERE at < ?').run(cutoff);
    this.db.prepare('DELETE FROM left_board WHERE at < ?').run(cutoff);
  }

  listDecisions(room: string): Decision[] {
    return this.db.prepare('SELECT * FROM decision WHERE room = ? ORDER BY at LIMIT ?').all(room, LIMITS.maxDecisionsPerRoom).map(decisionFromRow);
  }

  /** Drops the oldest decisions past the most a room holds. Returns their ids. */
  trimDecisions(room: string): string[] {
    const rows = this.db.prepare('SELECT id FROM decision WHERE room = ? ORDER BY at DESC, rowid DESC LIMIT -1 OFFSET ?').all(room, LIMITS.maxDecisionsPerRoom);
    for (const row of rows) this.removeDecision(room, row.id as string);
    return rows.map((row) => row.id as string);
  }

  /** False when a decision with this id already exists. */
  addDecision(room: string, d: Decision): boolean {
    const result = this.db
      .prepare('INSERT OR IGNORE INTO decision (id, room, node, text, author, author_client, commit_sha, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(d.id, room, d.node, d.text, d.author, d.authorClientId, d.commit, d.at);
    return Number(result.changes) > 0;
  }

  removeDecision(room: string, id: string): boolean {
    return Number(this.db.prepare('DELETE FROM decision WHERE room = ? AND id = ?').run(room, id).changes) > 0;
  }

  /** Returns the rooms and ids dropped, so that connected checkouts forget them too. */
  expireDecisions(cutoff: number): { room: string; id: string }[] {
    const rows = this.db.prepare('SELECT room, id FROM decision WHERE at < ?').all(cutoff);
    this.db.prepare('DELETE FROM decision WHERE at < ?').run(cutoff);
    return rows.map((row) => ({ room: row.room as string, id: row.id as string }));
  }

  close(): void {
    this.db.close();
  }
}

function sameSecret(a: string, b: string): boolean {
  const digest = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(digest(a), digest(b));
}

interface Member {
  room: string;
  clientId: string;
  user: string;
  /** The hash of the personal secret it came in with; none on a relay with a team token, or open on loopback. */
  access?: string;
}

export async function startServer(options: ServerOptions): Promise<RunningServer> {
  const log = options.log ?? (() => {});
  const respond = (req: IncomingMessage, res: ServerResponse) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
    } else {
      res.writeHead(426, { 'content-type': 'text/plain' }).end('coop-server speaks WebSocket');
    }
  };
  // A certificate or key that does not load fails here, before anything is opened or listens.
  const secure = options.tls ? createTlsServer({ cert: options.tls.cert, key: options.tls.key }, respond) : null;
  const http = secure ?? createServer(respond);
  const db = openDatabase(options.dbPath);
  const held = holdDatabase(options.dbPath);
  const people = new People(db);
  const closed = () => options.invitedOnly || people.any();
  if (!options.token && !options.invitedOnly && !isLoopback(options.host) && people.list().length === 0) {
    db.close();
    held?.close();
    throw new Error(`refusing to listen on ${options.host} without a team token or anyone invited: run coop-server invite first (with the same --db), or set COOP_TOKEN`);
  }
  const store = new Store(db);
  /** room -> clientId -> live connection */
  const rooms = new Map<string, Map<string, { ws: WebSocket; user: string; access?: string; changes: boolean; asked: Map<string, string> }>>();
  const alive = new WeakSet<WebSocket>();
  /** `room|clientId` -> when its recent notes were sent, for the hourly limit. */
  const noteTimes = new Map<string, number[]>();
  const decisionTimes = new Map<string, number[]>();
  const codeTimes = new Map<string, number[]>();
  /** `code|name` -> when that refusal was last logged, and how many came since. As many as our codes times the people ever invited. */
  const refusals = new Map<string, { at: number; more: number }>();
  /**
   * One line an hour for the same code and person: a forgotten laptop tries again every half minute.
   * `name` is from the access table. Whoever is not in it is `someone unknown`: nothing they sent is written.
   */
  const logRefusal = (code: string, reason = '', name = 'someone unknown') => {
    const key = `${code}|${name}`;
    const last = refusals.get(key);
    const now = Date.now();
    if (last && now - last.at < HOUR_MS) return void last.more++;
    refusals.set(key, { at: now, more: 0 });
    log(`refused ${name}: ${code}${reason && ` (${reason})`}${last?.more ? `, and ${last.more} more since the last line like this` : ''}`);
  };

  const sendText = (ws: WebSocket, text: string) => {
    if (ws.readyState !== ws.OPEN) return;
    if (ws.bufferedAmount > MAX_QUEUED_BYTES) {
      log('dropped a client that does not read what it is sent');
      return ws.terminate();
    }
    ws.send(text);
  };
  const send = (ws: WebSocket, msg: ServerMessage) => sendText(ws, JSON.stringify(msg));
  /** `short`: the same, for those who take a message as what changed since the last one. */
  const broadcast = (room: string, msg: ServerMessage, exceptClientId?: string, short = msg) => {
    const text = JSON.stringify(msg);
    const shortText = short === msg ? text : JSON.stringify(short);
    for (const [clientId, peer] of rooms.get(room) ?? []) if (clientId !== exceptClientId) sendText(peer.ws, peer.changes ? shortText : text);
  };
  /** Every presence that is stored goes out this way: what changed is then told against what the others have. */
  const tellPresence = (room: string, peer: Presence, previous: Presence | null) => {
    store.upsertPresence(room, peer);
    if (!previous) return broadcast(room, { t: 'presence', peer }, peer.clientId);
    const before = new Map(previous.lights.map((light) => [light.nodeId, JSON.stringify(light)]));
    const lights = peer.lights.filter((light) => before.get(light.nodeId) !== JSON.stringify(light));
    for (const light of peer.lights) before.delete(light.nodeId);
    broadcast(room, { t: 'presence', peer }, peer.clientId, { t: 'presence', peer: { ...peer, lights }, without: [...before.keys()] });
  };

  /** One failure, such as a full disk, must not end the relay for everyone. */
  const guarded = (what: string, run: () => void) => () => {
    try {
      run();
    } catch (error) {
      log(`${what} failed: ${String(error)}`);
    }
  };

  const wss = new WebSocketServer({
    server: http,
    maxPayload: LIMITS.maxMessageBytes,
    // Browsers name the page that connects, and no co-op client is a page.
    verifyClient: ({ req }, done) => done(req.headers.origin === undefined, 403, 'coop-server takes no connections from web pages'),
  });
  // The HTTP server's errors come here too: one that nobody listens to ends the process.
  wss.on('error', (error) => {
    // One from before it listens is the caller's to tell.
    if (http.listening) log(`server error: ${error.message}`);
  });

  wss.on('connection', (ws) => {
    let member: Member | null = null;
    /** Whose access it came with, also when that is refused. */
    let name: string | undefined;
    alive.add(ws);
    ws.on('pong', () => alive.add(ws));
    let second = -Infinity;
    let said = 0;
    /** Its requests for code that wait for an answer: the id, and the checkout that was asked. */
    const asked = new Map<string, string>();
    /**
     * A client that says too much is read more slowly, so that its own connection holds it back:
     * nothing is lost or overtaken, and the others get their turn.
     */
    const slowDown = () => {
      // Not the clock of the day: set back an hour, it would keep them waiting for an hour.
      const now = performance.now();
      if (now - second >= 1_000) [second, said] = [now, 0];
      if (++said < MAX_BOARD_PER_SECOND || ws.isPaused) return;
      ws.pause();
      setTimeout(() => ws.resume(), second + 1_000 - now);
    };
    const helloTimer = setTimeout(() => ws.close(4001, 'hello timeout'), HELLO_TIMEOUT_MS);

    const fail = (code: string, message: string, reason?: string) => {
      logRefusal(code, reason, name);
      send(ws, { t: 'error', code, message, reason });
      ws.close(4000, code);
    };

    const full = (me: Pick<Member, 'room' | 'clientId' | 'user'>): boolean => {
      if (!store.isFull(me.room, me.user, me.clientId)) return false;
      fail(
        'checkouts',
        `you have as much on this board as one person can (${MAX_CHECKOUTS_PER_PERSON} checkouts, ${MAX_BYTES_PER_PERSON / 1024 / 1024} MB). ` +
          `Run coop stop in the checkouts you do not use: each leaves the board ${options.offlineTtlMs / HOUR_MS} hours after it disconnects`,
      );
      return true;
    };

    const onHello = (msg: Extract<ClientMessage, { t: 'hello' }>) => {
      const token = typeof msg.token === 'string' ? msg.token : '';
      const access = !options.token && closed() ? secretHash(token) : undefined;
      const person = access ? people.find(access) : null;
      // Known before anything is refused: the log then says whose plugin is old.
      name = person?.name;
      if (msg.v !== PROTOCOL_VERSION) return fail('version', `server speaks protocol ${PROTOCOL_VERSION}`);
      // Checked before anything can throw on it: each error is a line in the log, and this may be anyone.
      if (typeof msg.room !== 'string' || !/^[a-f0-9]{16,64}$/.test(msg.room)) return fail('room', 'bad room id');
      if (options.token && !sameSecret(token, options.token)) return fail('auth', 'wrong team token');
      const refused = access && refusal(person, msg.room);
      if (refused) return fail(...refused);
      if (people.moved(msg.room)) return fail('repository', MOVED);
      const user = person?.name ?? sanitizeUser(msg.user);
      if (typeof msg.clientId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(msg.clientId)) return fail('client', 'bad client id');
      if (!user) return fail('user', 'missing user name');
      if (full({ room: msg.room, clientId: msg.clientId, user })) return;
      if (person && !people.claim(msg.clientId, person.key)) return fail('client', "this checkout's id was first used with another person's access");
      if (access) people.seen([access]);
      clearTimeout(helloTimer);

      member = { room: msg.room, clientId: msg.clientId, user, access };
      let sockets = rooms.get(member.room);
      if (!sockets) rooms.set(member.room, (sockets = new Map()));
      sockets.get(member.clientId)?.ws.close(4002, 'replaced by a newer connection');
      sockets.set(member.clientId, { ws, user, access, changes: msg.changes === true, asked });

      const now = Date.now();
      const previous = store.getPresence(member.room, member.clientId);
      const presence: Presence = {
        clientId: member.clientId,
        user,
        branch: previous?.branch || text(msg.branch, LIMITS.maxBranchLength),
        what: previous?.what ?? '',
        lights: previous?.lights ?? [],
        ...(previous?.code ? { code: true } : {}),
        // Until it speaks again: a ring could close while the board has forgotten this.
        ...(previous?.builtOn ? { builtOn: previous.builtOn } : {}),
        version: previous?.version ?? 0,
        online: true,
        updatedAt: now,
      };
      if (!previous && !store.wasHere(member.room, member.clientId)) store.skipOldNotes(member.room, member.clientId, now - NEWCOMER_NOTES_MS);
      tellPresence(member.room, presence, previous);
      send(ws, {
        t: 'welcome',
        peers: store.listPresence(member.room).filter((p) => p.clientId !== presence.clientId),
        plans: store.listPlans(member.room).filter((p) => p.clientId !== presence.clientId),
        notes: store.pendingNotes(member.room, user, member.clientId, now - LIMITS.noteTtlMs),
        decisions: store.listDecisions(member.room),
        now,
        build: BUILD,
        user,
      });
      log(`join ${user} room=${member.room.slice(0, 8)} client=${member.clientId.slice(0, 8)}`);
    };

    const onNote = (me: Member, raw: unknown) => {
      const fields = sanitizeNoteFields(raw);
      const id = typeof (raw as { id?: unknown })?.id === 'string' ? (raw as { id: string }).id : '';
      if (!fields) return send(ws, { t: 'sent', id, online: 0, error: 'the note needs a recipient and some text' });

      const now = Date.now();
      const limitKey = `${me.room}|${me.clientId}`;
      const recent = (noteTimes.get(limitKey) ?? []).filter((at) => now - at < HOUR_MS);
      if (recent.length >= LIMITS.maxNotesPerHour) {
        noteTimes.set(limitKey, recent);
        return send(ws, {
          t: 'sent',
          id: fields.id,
          online: 0,
          error: `limit reached: ${LIMITS.maxNotesPerHour} notes per hour per checkout. Read the board (coop who, coop plan) instead of asking.`,
        });
      }

      const everyone = fields.to === '@all';
      // The same answer for a name that is invited to another repository only: one board does not learn who is on another.
      if (me.access && !everyone && !people.invitedTo(fields.to, me.room)) {
        return send(ws, { t: 'sent', id: fields.id, online: 0, error: `nobody called "${fields.to}" was invited to this repository` });
      }

      const note: Note = { ...fields, from: me.user, fromClientId: me.clientId, at: now };
      if (!store.addNote(me.room, note)) return send(ws, { t: 'sent', id: fields.id, online: 0, error: 'duplicate note id' });
      noteTimes.set(limitKey, [...recent, now]);

      let online = 0;
      for (const [clientId, peer] of rooms.get(me.room) ?? []) {
        if (clientId === me.clientId) continue;
        if (!everyone && nameKey(peer.user) !== nameKey(note.to)) continue;
        send(peer.ws, { t: 'note', note });
        online++;
      }
      send(ws, { t: 'sent', id: note.id, online });
    };

    const onDecide = (me: Member, raw: unknown) => {
      const fields = sanitizeDecisionFields(raw);
      const id = typeof (raw as { id?: unknown })?.id === 'string' ? (raw as { id: string }).id : '';
      if (!fields) return send(ws, { t: 'decided', id, error: 'a decision needs a node and some text' });

      const now = Date.now();
      const limitKey = `${me.room}|${me.clientId}`;
      const recent = (decisionTimes.get(limitKey) ?? []).filter((at) => now - at < HOUR_MS);
      if (recent.length >= LIMITS.maxDecisionsPerHour) {
        return send(ws, { t: 'decided', id: fields.id, error: `limit reached: ${LIMITS.maxDecisionsPerHour} decisions per hour per checkout. Record choices that last, not progress.` });
      }
      const decision: Decision = { ...fields, author: me.user, authorClientId: me.clientId, at: now };
      if (!store.addDecision(me.room, decision)) return send(ws, { t: 'decided', id: fields.id, error: 'duplicate decision id' });
      decisionTimes.set(limitKey, [...recent, now]);
      broadcast(me.room, { t: 'decision', decision });
      for (const old of store.trimDecisions(me.room)) broadcast(me.room, { t: 'undecided', id: old });
      send(ws, { t: 'decided', id: decision.id });
    };

    const onMessage = (data: RawData, isBinary: boolean) => {
      // Refused, replaced or removed: nothing it still sends counts while the connection closes.
      if (isBinary || ws.readyState !== ws.OPEN) return;
      // Its answer to a ping can wait behind what it sends.
      alive.add(ws);
      let msg: ClientMessage;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return fail('json', 'malformed message');
      }
      if (typeof msg !== 'object' || msg === null) return fail('json', 'malformed message');

      if (!member) {
        if (msg.t === 'hello') onHello(msg);
        else fail('hello', 'say hello first');
        return;
      }

      switch (msg.t) {
        case 'presence': {
          slowDown();
          const update = sanitizePresenceUpdate(msg);
          if (!update || full(member)) return;
          // Whose work it is built on is named by the relay too, not by whoever says so.
          const named = (on: BuiltOn): BuiltOn => ({ ...on, user: people.ownerOf(on.clientId) ?? 'someone', ...(on.also ? { also: on.also.map(named) } : {}) });
          if (member.access && update.builtOn) update.builtOn = named(update.builtOn);
          const presence: Presence = { ...update, clientId: member.clientId, user: member.user, online: true, updatedAt: Date.now() };
          tellPresence(member.room, presence, store.getPresence(member.room, member.clientId));
          break;
        }
        case 'overlap': {
          const peer = rooms.get(member.room)?.get(String(msg.peerClientId));
          const path = typeof msg.path === 'string' ? msg.path.slice(0, LIMITS.maxPathLength) : '';
          if (peer && path) send(peer.ws, { t: 'overlap', path, user: member.user, clientId: member.clientId, at: Date.now() });
          break;
        }
        case 'plan': {
          slowDown();
          const update = sanitizePlanUpdate(msg);
          if (!update || full(member)) return;
          const plan: PeerPlan = { ...update, clientId: member.clientId, user: member.user, updatedAt: Date.now() };
          const sameText = plan.text !== '' && plan.text === store.planText(member.room, member.clientId);
          store.upsertPlan(member.room, plan);
          broadcast(member.room, { t: 'plan', plan }, member.clientId, sameText ? { t: 'plan', plan: { ...plan, text: '' }, sameText } : undefined);
          break;
        }
        case 'note':
          onNote(member, msg);
          break;
        case 'decide':
          onDecide(member, msg);
          break;
        case 'code-request': {
          // Passed on to the one checkout it names, in the same room. Nothing of it is stored here.
          const request = sanitizeCodeRequest(msg);
          if (!request) break;
          const refuse = (error: string) =>
            send(ws, { t: 'code-reply', from: String(msg.to ?? ''), user: '', id: request.id, ok: false, error, path: request.path, symbol: request.symbol, status: 'modified', base: '', text: '', lines: null, truncated: false });
          const now = Date.now();
          const limitKey = `${member.room}|${member.clientId}`;
          const recent = (codeTimes.get(limitKey) ?? []).filter((at) => now - at < HOUR_MS);
          if (recent.length >= LIMITS.maxCodeRequestsPerHour) {
            refuse(`limit reached: ${LIMITS.maxCodeRequestsPerHour} code requests per hour per checkout`);
            break;
          }
          codeTimes.set(limitKey, [...recent, now]);
          const peer = rooms.get(member.room)?.get(String(msg.to));
          if (!peer || msg.to === member.clientId) refuse('that checkout is not connected right now');
          else {
            asked.set(request.id, String(msg.to));
            // Those never answered: no more than can be asked in an hour are kept.
            if (asked.size > LIMITS.maxCodeRequestsPerHour) asked.delete(asked.keys().next().value ?? '');
            send(peer.ws, { t: 'code-request', from: member.clientId, user: member.user, ...request });
          }
          break;
        }
        case 'code-reply': {
          const reply = sanitizeCodeReply(msg);
          const peer = rooms.get(member.room)?.get(String(msg.to));
          // One answer to each request, from the checkout that was asked.
          if (!reply || peer?.asked.get(reply.id) !== member.clientId) break;
          peer.asked.delete(reply.id);
          send(peer.ws, { t: 'code-reply', from: member.clientId, user: member.user, ...reply });
          break;
        }
        case 'undecide': {
          const id = typeof msg.id === 'string' ? msg.id : '';
          // Anyone on the team may withdraw a decision: the room is the trust boundary.
          if (id && store.removeDecision(member.room, id)) {
            broadcast(member.room, { t: 'undecided', id });
            send(ws, { t: 'decided', id });
          } else send(ws, { t: 'decided', id, error: 'no such decision' });
          break;
        }
        case 'ping':
          send(ws, { t: 'pong' });
          break;
        case 'ack':
          if (Array.isArray(msg.ids)) {
            store.ack(member.room, member.clientId, msg.ids.filter((id): id is string => typeof id === 'string').slice(0, 200));
          }
          break;
      }
    };
    ws.on('message', (data, isBinary) => {
      try {
        onMessage(data, isBinary);
      } catch (error) {
        log(`a message was not handled: ${String(error)}`);
        fail('message', 'this message could not be handled');
      }
    });

    ws.on('close', guarded('leaving the board', () => {
      clearTimeout(helloTimer);
      if (!member) return;
      const sockets = rooms.get(member.room);
      // A newer connection of the same checkout may already have taken the slot.
      if (sockets?.get(member.clientId)?.ws !== ws) return;
      sockets.delete(member.clientId);
      if (sockets.size === 0) rooms.delete(member.room);
      const previous = store.getPresence(member.room, member.clientId);
      if (previous) {
        const offline: Presence = { ...previous, online: false, updatedAt: Date.now() };
        tellPresence(member.room, offline, previous);
      }
      log(`leave ${member.user} room=${member.room.slice(0, 8)}`);
    }));

    ws.on('error', () => ws.terminate());
  });

  const liveness = setInterval(guarded('the liveness check', () => {
    for (const ws of wss.clients) {
      if (!alive.has(ws)) {
        ws.terminate();
        continue;
      }
      alive.delete(ws);
      ws.ping();
    }
    // Their leaving could not be written, as on a full disk: it is now, or they would stay on the board as connected.
    for (const { room, peer } of store.online()) if (!rooms.get(room)?.has(peer.clientId)) tellPresence(room, { ...peer, online: false, updatedAt: Date.now() }, peer);
    people.seen([...rooms.values()].flatMap((peers) => [...peers.values()].flatMap((peer) => peer.access || [])));
  }), LIVENESS_MS);

  // Kept until a check ends well: one that failed is made again, or a removed person would stay connected.
  let unchecked = false;
  const removed = setInterval(guarded('the check for removed people', () => {
    unchecked = people.changed() || unchecked;
    if (!unchecked) return;
    const checkInvites = !options.token && closed();
    for (const [room, peers] of rooms) {
      const moved = people.moved(room);
      if (!moved && !checkInvites) continue;
      for (const { ws, access } of peers.values()) {
        const refused = checkInvites ? refusal(access ? people.find(access) : null, room) : null;
        if (!refused && !moved) continue;
        if (refused) send(ws, { t: 'error', code: refused[0], message: refused[1], reason: refused[2] });
        else send(ws, { t: 'error', code: 'repository', message: MOVED });
        ws.close(4003, 'access removed');
        // One that does not answer the close is not left on the board as connected.
        setTimeout(() => ws.terminate(), 1_000).unref();
      }
    }
    unchecked = false;
  }), REMOVED_MS);

  const sweep = setInterval(guarded('the sweep', () => {
    const now = Date.now();
    for (const { room, clientId } of store.expirePresence(now - options.offlineTtlMs)) {
      broadcast(room, { t: 'gone', clientId });
    }
    store.expireNotes(now - LIMITS.noteTtlMs);
    for (const { room, id } of store.expireDecisions(now - LIMITS.decisionTtlMs)) broadcast(room, { t: 'undecided', id });
    for (const times of [noteTimes, decisionTimes, codeTimes]) for (const [key, at] of times) if (at.every((t) => now - t >= HOUR_MS)) times.delete(key);
  }), SWEEP_MS);

  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(options.port, options.host, () => resolve());
  });
  // Not before the port is ours: until then another relay may be running on this database.
  store.allOffline();
  log(
    options.token
      ? 'started with a team token: whoever has it reads and writes every board, names are not checked, and personal accesses (coop-server invite) are not used'
      : closed()
        ? 'only people who were invited get in, each under their own name'
        : 'no team token and nobody invited: anyone on this machine gets in, under any name',
  );

  return {
    port: (http.address() as AddressInfo).port,
    tls: secure !== null,
    reloadTls: (tls) => {
      if (!secure) throw new Error('this relay was started without TLS');
      secure.setSecureContext({ cert: tls.cert, key: tls.key });
    },
    close: async () => {
      clearInterval(liveness);
      clearInterval(sweep);
      clearInterval(removed);
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      // Not waited for: a connection that never finished its TLS handshake is in no list, and would hold it for minutes.
      http.close();
      http.closeAllConnections();
      store.close();
      held?.close();
    },
  };
}
