/**
 * Wire protocol shared by the relay server and the per-checkout daemon.
 * Everything that crosses the network is declared here.
 */

/** Stays as it is in all of 2.x: a relay refuses every other number. Fields and messages are only added, and must be safe to ignore (docs/guide.md, "Versions that work together"). */
export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 7667;

export const LIMITS = {
  maxLights: 500,
  maxAreas: 6,
  maxAreaLength: 80,
  maxSymbols: 24,
  maxSymbolLength: 120,
  maxWhatLength: 200,
  maxUserLength: 60,
  maxBranchLength: 120,
  maxPathLength: 400,
  /** Room for one file of `maxCodeBytes`, escaped as JSON. */
  maxMessageBytes: 1024 * 1024,
  /** The most source text one answer to a code request carries. */
  maxCodeBytes: 200 * 1024,
  /** The largest lock file compared: over `maxCodeBytes` only what changed in it travels, within `maxCodeBytes`. */
  maxLockBytes: 8 * 1024 * 1024,
  /** The largest other file compared, in the same way: agents edit it again and again, and each edit is tried. */
  maxEditedBytes: 1024 * 1024,
  /** The most text of the versions below a file that go with it (`under`). */
  maxUnderBytes: 400 * 1024,
  /** Reading a teammate's unmerged code is on request: a checkout may ask this many times per rolling hour. */
  /** Everyone else in a team of five, changing a file this checkout changes too every five seconds. */
  maxCodeRequestsPerHour: 3000,
  /** The most files of a teammate's unmerged work taken at a time: a third of what a 1.3 relay lets a checkout ask for in an hour. */
  maxAdopted: 200,
  /** The most commits of a branch that are named to the others, the newest ones. */
  maxCommits: 50,
  /** The most teammates one branch builds on at a time. All of them travel: a ring must not hide in one left out. */
  maxBuiltOn: 8,
  maxPlanText: 20_000,
  maxPlanTitle: 160,
  maxPlanTasks: 60,
  maxPlanNodes: 100,
  maxTaskLength: 200,
  maxNoteLength: 600,
  /** Agents talk "now and then": a checkout may send this many notes per rolling hour. */
  maxNotesPerHour: 12,
  noteTtlMs: 7 * 24 * 3_600_000,
  maxDecisionLength: 600,
  /** One more, and the oldest goes. */
  maxDecisionsPerRoom: 2000,
  /** Decisions are meant to be few and to last: a checkout may record this many per rolling hour. */
  maxDecisionsPerHour: 30,
  decisionTtlMs: 180 * 24 * 3_600_000,
} as const;

/**
 * A "light": one node of the code graph that differs from the main branch in
 * someone's checkout, or that someone's plan says is about to.
 */
export interface Light {
  /** Stable node id. For now the repo-relative POSIX path; later `path#Symbol`. */
  nodeId: string;
  path: string;
  /** `edit`: the node already differs from main. `intent`: a plan says it will. */
  kind: 'intent' | 'edit';
  /** Hints about what is changing inside the file: enclosing declarations from diff hunk headers. */
  areas: string[];
  /**
   * The declarations being changed, as the code graph names them (`Name`,
   * `Class.member`). Absent when the checkout could not tell: the whole file is then assumed.
   */
  symbols?: string[];
  /** When the node was last modified, epoch ms on the *server* clock. 0 when unknown. */
  touchedAt: number;
  /** The commit that made the file what it is there, one of the branch's `commits`. Absent with a change not committed, and from an older checkout or relay. */
  commit?: string;
  /** When that commit was made, if git wrote the file after it (a switch of branch, a new worktree): `touchedAt` tells versions apart, this how old the change is. */
  madeAt?: number;
  /** Of an `intent`: a short digest of the id of the session whose plan it is, which can carry it out in another checkout. Absent when a subagent wrote it, and from an older checkout or relay. */
  by?: string;
}

/** What one checkout (one daemon) publishes about itself. */
export interface PresenceUpdate {
  branch: string;
  /** What the developer asked their agent to do, truncated. Empty when sharing is off. */
  what: string;
  /** `what` keeps the task when a short prompt goes on with it. Absent from an older checkout or relay: each "yes" is then all of it. */
  keepsTask?: boolean;
  lights: Light[];
  /**
   * This checkout answers requests for its unmerged version of the files it
   * changed. Off unless its developer switched it on.
   */
  code?: boolean;
  /** Whose unmerged work this checkout's branch is built on, when it is. */
  builtOn?: BuiltOn;
  /**
   * The checkout this one is asking for files to build on at this moment. Said before the first is asked for:
   * the relay keeps the order, so of several checkouts closing a ring at once the last to say it sees all the others.
   * What it says next without this tells how that ended: it took nothing from a checkout that `builtOn` does not name (#639).
   */
  taking?: string;
  /**
   * The branch's own newest commits, the newest first: two checkouts that have one in common are compared from it,
   * not from where each left main. Absent when there are none, and from an older checkout or relay.
   */
  commits?: string[];
  /** Bumped by the client whenever the content changes. */
  version: number;
}

/**
 * A branch that builds on a teammate's unmerged version of some files: it
 * contains that version, and its own changes are made on top of it. `hash`
 * names the exact text that was taken, so that both sides merge against it.
 */
export interface BuiltOn {
  /** The checkout the files were taken from. */
  clientId: string;
  user: string;
  /** The branch that checkout was on when the newest of them were taken. Absent when unknown, and from an older checkout or relay. */
  branch?: string;
  files: { path: string; hash: string }[];
  /** The other teammates it is built on, when there are several. Checkouts and relays from before it see only the first. */
  also?: BuiltOn[];
}

export interface Presence extends PresenceUpdate {
  clientId: string;
  user: string;
  online: boolean;
  /** Server clock, epoch ms. */
  updatedAt: number;
  /** `user:branch`, set by the checkout that shows it while another online checkout has the same user; never sent. */
  as?: string;
}

export interface PlanTask {
  text: string;
  status: 'pending' | 'in_progress' | 'completed';
}

/** What an agent intends to do: its plan, its task list and the nodes the plan names. */
export interface PlanUpdate {
  title: string;
  /** The plan as written. Empty title and text mean "no plan". */
  text: string;
  tasks: PlanTask[];
  /** Node ids the plan mentions, as resolved in the author's checkout. */
  nodes: string[];
  version: number;
}

export interface PeerPlan extends PlanUpdate {
  clientId: string;
  user: string;
  updatedAt: number;
}

/** A short note from one checkout's agent (or developer) to another's. */
export interface Note {
  id: string;
  from: string;
  fromClientId: string;
  /** A user name, or `@all`. */
  to: string;
  /** The node the note is about, when there is one. */
  about: string;
  text: string;
  at: number;
}

/**
 * A choice already made about a piece of code, kept for whoever works on it
 * next: the team's memory, attached to the node it is about.
 */
export interface Decision {
  id: string;
  /** The node it is about: a repo-relative path, or `path#Symbol`. */
  node: string;
  text: string;
  author: string;
  authorClientId: string;
  /** The author's HEAD when it was recorded, so a reader can tell how much changed since. Empty when unknown. */
  commit: string;
  at: number;
}

/**
 * What one checkout asks another for: its current, unmerged version of
 * something it changed. `text`: the whole file. `diff`: the file's diff against
 * where its branch left main. `symbol`: one declaration. `adopt`: the whole
 * file, to build on: the asker's branch is going to contain it.
 */
export interface CodeRequest {
  id: string;
  path: string;
  /** Empty for the whole file. */
  symbol: string;
  want: 'text' | 'diff' | 'symbol' | 'adopt';
  /** With `adopt`: the asker can also take a deletion (a file that is gone in that version). */
  gone?: boolean;
  /**
   * With `adopt`: the asker, and the relay that let this through, know branches built on several others.
   * Without it a branch that is itself built on a teammate's gives nothing to build on.
   */
  stack?: boolean;
  /**
   * For a whole lock file: the commit of main the asker is on. A lock file too large to send can then come as
   * what changed in it (`delta`). An older checkout, and an older relay, leave it out: such a file is refused.
   */
  have?: string;
}

/** The answer. The relay passes it on and keeps nothing of it. */
export interface CodeReply {
  id: string;
  ok: boolean;
  /** Why not, in words an agent can pass on. */
  error: string;
  path: string;
  symbol: string;
  /** How the file stands there against main. */
  status: 'modified' | 'added' | 'deleted';
  /** The commit the sender's branch left main at. Empty when unknown. */
  base: string;
  /** Exactly as it is on the sender's disk: it is merged against, so nothing is cleaned out of it. */
  text: string;
  /** For a declaration: its lines in the sender's file. */
  lines: [number, number] | null;
  truncated: boolean;
  /** To `adopt`: the sender, and the relay, know branches built on several others. */
  stack?: boolean;
  /**
   * To `adopt`, for a file the sender changed on top of a teammate's version: the versions below it, the
   * lowest first, each made from the one before. Without them nobody can tell whose lines are on main.
   */
  under?: string[];
  /** `text` is not the file but what changed in it, and in the versions below it, since commit `from`; `hash` names the result. */
  delta?: { from: string; hash: string };
  /** The versions of the file that teammates took from the sender and that its branch of now does not have: whoever built on one shares main with this text, not that version (#360). */
  apart?: string[];
  /** Those that teammates took from another branch of the sender and that are on the main this one starts from, as they were or reworked: who built on them waits for no branch of the sender, only for `coop restack` (#529). */
  landed?: string[];
  /** Of the asker's own commits, as its board names them, the newest that the main this branch starts from has: until the asker fetches that main, nothing there tells. */
  merged?: string;
}

export type ClientMessage =
  /** `changes`: this checkout takes a teammate's presence or plan as what changed in it. `branch`: shown until its first presence. */
  | { t: 'hello'; v: number; room: string; token: string; clientId: string; user: string; changes?: boolean; branch?: string }
  | ({ t: 'presence' } & PresenceUpdate)
  /** "I was told `peerClientId` is working on `path` and I am editing it anyway." */
  | { t: 'overlap'; path: string; peerClientId: string }
  | ({ t: 'plan' } & PlanUpdate)
  | { t: 'note'; id: string; to: string; about: string; text: string }
  /** These notes reached an agent or a person here: stop redelivering them to this checkout. */
  | { t: 'ack'; ids: string[] }
  | { t: 'decide'; id: string; node: string; text: string; commit: string }
  | { t: 'undecide'; id: string }
  /** Ask the checkout `to` for its unmerged code. */
  | ({ t: 'code-request'; to: string } & CodeRequest)
  /** Answer the checkout `to`, which asked. */
  | ({ t: 'code-reply'; to: string } & CodeReply)
  /**
   * "Are you still there?", sent by a checkout that has heard nothing for a while: a link that died
   * without a word (a network change, a laptop that slept) shows only by an answer that never comes.
   * A relay from before it ignores the message, as it ignores any type it does not know.
   */
  | { t: 'ping' };

export type ServerMessage =
  /**
   * `now` is the server clock, so clients can translate timestamps between machines. `build`: the relay's own; `user`: the name
   * teammates see this checkout by, an invite's when there is one. One up to 1.4.1 says neither.
   */
  | { t: 'welcome'; peers: Presence[]; plans: PeerPlan[]; notes: Note[]; decisions: Decision[]; now: number; build?: string; user?: string }
  /** With `without`, only to a checkout that takes `changes`: the lights are the new and changed ones, and those of these node ids are out. */
  | { t: 'presence'; peer: Presence; without?: string[] }
  /** A peer's lights expired and were dropped. */
  | { t: 'gone'; clientId: string }
  | { t: 'overlap'; path: string; user: string; clientId: string; at: number }
  /** `sameText`, only to a checkout that takes `changes`: the text is the one it has, and is left out. */
  | { t: 'plan'; plan: PeerPlan; sameText?: true }
  | { t: 'note'; note: Note }
  /** Answer to a `note`: how many recipients are online right now, or why it was refused. */
  | { t: 'sent'; id: string; online: number; error?: string }
  | { t: 'decision'; decision: Decision }
  /** A decision was withdrawn. */
  | { t: 'undecided'; id: string }
  /** Answer to `decide` and `undecide`. */
  | { t: 'decided'; id: string; error?: string }
  | ({ t: 'code-request'; from: string; user: string } & CodeRequest)
  | ({ t: 'code-reply'; from: string; user: string } & CodeReply)
  /** Answer to `ping`. */
  | { t: 'pong' }
  /** `reason`: with the code `auth`, on a relay with invites: `unknown` or `removed`. */
  | { t: 'error'; code: string; message: string; reason?: string };

/**
 * Characters that do not show, those that turn the direction of the text included. Kept where they are part of
 * what is read: in an emoji, and one joiner after a letter of a script that needs them (Arabic, those of India).
 * shortcut: flags of regions (England's) and Mongolian variants lose theirs, keep them if someone misses them.
 */
const INVISIBLE =
  /(?!(?<=\p{Extended_Pictographic}\ufe0f?|\p{Emoji_Modifier})\u200d(?=\p{Extended_Pictographic})|(?<=\p{Extended_Pictographic})[\ufe0e\ufe0f]|\ufe0f(?=\u20e3)|(?<=(?![\p{Script=Latin}\p{Default_Ignorable_Code_Point}])[\p{L}\p{M}])[\u200c\u200d])[\p{Default_Ignorable_Code_Point}\ufff9-\ufffb]/gu;

/** Text from another machine without what does not show in it: it ends up inside an agent's context. Tabs and line breaks stay. */
export const visible = (value: string): string => value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(INVISIBLE, '');

/** The same on one line. */
export function text(value: unknown, max: number): string {
  return typeof value === 'string' ? visible(value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')).trim().slice(0, max) : '';
}

/** A path goes by its exact name, not as words to an agent. Reject rather than trim, truncate or replace a path with another name. */
export function pathText(value: unknown): string {
  return typeof value === 'string' && value.length <= LIMITS.maxPathLength && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value) && visible(value) === value ? value : '';
}

/** Clamp an untrusted presence update to the protocol limits. Returns null when it is malformed. */
export function sanitizePresenceUpdate(raw: unknown): PresenceUpdate | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.lights)) return null;
  const lights: Light[] = [];
  for (const item of r.lights.slice(0, LIMITS.maxLights)) {
    if (typeof item !== 'object' || item === null) continue;
    const l = item as Record<string, unknown>;
    const path = pathText(l.path);
    // Not a path inside the repository: nobody's checkout has such a file.
    if (path.split('/').some((part) => part === '' || part === '.' || part === '..')) continue;
    const symbols = (Array.isArray(l.symbols) ? l.symbols : [])
      .slice(0, LIMITS.maxSymbols)
      .map((s) => text(s, LIMITS.maxSymbolLength))
      .filter(Boolean);
    const by = validId(l.by);
    lights.push({
      nodeId: pathText(l.nodeId) || path,
      path,
      kind: l.kind === 'intent' ? 'intent' : 'edit',
      areas: (Array.isArray(l.areas) ? l.areas : [])
        .slice(0, LIMITS.maxAreas)
        .map((a) => text(a, LIMITS.maxAreaLength))
        .filter(Boolean),
      ...(symbols.length ? { symbols } : {}),
      touchedAt: typeof l.touchedAt === 'number' && Number.isFinite(l.touchedAt) ? Math.max(0, l.touchedAt) : 0,
      ...(isCommit(l.commit) ? { commit: l.commit } : {}),
      ...(Number.isSafeInteger(l.madeAt) ? { madeAt: Math.max(0, l.madeAt as number) } : {}),
      ...(by ? { by } : {}),
    });
  }
  const builtOn = sanitizeBuiltOn(r.builtOn);
  const taking = validId(r.taking);
  const commits = (Array.isArray(r.commits) ? r.commits : []).slice(0, LIMITS.maxCommits).filter(isCommit);
  return {
    branch: text(r.branch, LIMITS.maxBranchLength),
    what: text(r.what, LIMITS.maxWhatLength),
    ...(r.keepsTask === true ? { keepsTask: true } : {}),
    lights,
    ...(r.code === true ? { code: true } : {}),
    ...(builtOn ? { builtOn } : {}),
    ...(taking ? { taking } : {}),
    ...(commits.length ? { commits } : {}),
    version: Number.isSafeInteger(r.version) ? (r.version as number) : 0,
  };
}

/** The name of a snapshot: lowercase hex, as `snapshotHash` in the daemon makes it. */
export const isSnapshotHash = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{16,64}$/.test(value);

function sanitizeBuiltOn(raw: unknown, first = true): BuiltOn | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const clientId = validId(r.clientId);
  const files: BuiltOn['files'] = [];
  for (const item of (Array.isArray(r.files) ? r.files : []).slice(0, LIMITS.maxAdopted)) {
    if (typeof item !== 'object' || item === null) continue;
    const f = item as Record<string, unknown>;
    const path = pathText(f.path);
    if (path && isSnapshotHash(f.hash)) files.push({ path, hash: f.hash });
  }
  const also = (first && Array.isArray(r.also) ? r.also : [])
    .slice(0, LIMITS.maxBuiltOn - 1)
    .map((item) => sanitizeBuiltOn(item, false))
    .filter((item) => item !== null);
  const branch = text(r.branch, LIMITS.maxBranchLength);
  return clientId && files.length ? { clientId, user: text(r.user, LIMITS.maxUserLength), ...(branch ? { branch } : {}), files, ...(also.length ? { also } : {}) } : null;
}

export function sanitizeUser(raw: unknown): string {
  return text(raw, LIMITS.maxUserLength);
}

/** Like `text`, but keeps line breaks: plans are documents. */
function document(value: unknown, max: number): string {
  return typeof value === 'string' ? visible(value).slice(0, max) : '';
}

export function sanitizePlanUpdate(raw: unknown): PlanUpdate | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const tasks: PlanTask[] = [];
  for (const item of (Array.isArray(r.tasks) ? r.tasks : []).slice(0, LIMITS.maxPlanTasks)) {
    if (typeof item !== 'object' || item === null) continue;
    const t = item as Record<string, unknown>;
    const label = text(t.text, LIMITS.maxTaskLength);
    if (!label) continue;
    tasks.push({ text: label, status: t.status === 'completed' || t.status === 'in_progress' ? t.status : 'pending' });
  }
  return {
    title: text(r.title, LIMITS.maxPlanTitle),
    text: document(r.text, LIMITS.maxPlanText),
    tasks,
    nodes: (Array.isArray(r.nodes) ? r.nodes : [])
      .slice(0, LIMITS.maxPlanNodes)
      .map((n) => text(n, LIMITS.maxPathLength))
      .filter(Boolean),
    version: Number.isSafeInteger(r.version) ? (r.version as number) : 0,
  };
}

/** The user-written parts of a note, clamped. `to` keeps its case; matching is case-insensitive. */
export function sanitizeNoteFields(raw: unknown): { id: string; to: string; about: string; text: string } | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(r.id) ? r.id : '';
  const to = text(r.to, LIMITS.maxUserLength);
  const body = text(r.text, LIMITS.maxNoteLength);
  if (!id || !to || !body) return null;
  return { id, to, about: text(r.about, LIMITS.maxPathLength), text: body };
}

/** The user-written parts of a decision, clamped. */
export function sanitizeDecisionFields(raw: unknown): { id: string; node: string; text: string; commit: string } | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(r.id) ? r.id : '';
  const node = text(r.node, LIMITS.maxPathLength + LIMITS.maxSymbolLength + 1);
  const body = text(r.text, LIMITS.maxDecisionLength);
  if (!id || !node || !body) return null;
  return { id, node, text: body, commit: isCommit(r.commit) ? r.commit : '' };
}

const validId = (value: unknown): string => (typeof value === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(value) ? value : '');

/** When the change was made, as far as its checkout could tell. */
export const changedAt = (light: Pick<Light, 'madeAt' | 'touchedAt'>): number => light.madeAt ?? light.touchedAt;

const isCommit = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{7,64}$/.test(value);

export function sanitizeCodeRequest(raw: unknown): CodeRequest | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const id = validId(r.id);
  const path = pathText(r.path);
  if (!id || !path) return null;
  return { id, path, symbol: text(r.symbol, LIMITS.maxSymbolLength), want: r.want === 'diff' || r.want === 'symbol' || r.want === 'adopt' ? r.want : 'text', ...(r.gone === true ? { gone: true } : {}), ...(r.stack === true ? { stack: true } : {}), ...(isCommit(r.have) ? { have: r.have } : {}) };
}

export function sanitizeCodeReply(raw: unknown): CodeReply | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const id = validId(r.id);
  if (!id) return null;
  const path = pathText(r.path);
  // A reply without a path is allowed; a path that was given must not become another name.
  if (r.path && !path) return null;
  const lines = Array.isArray(r.lines) && r.lines.length === 2 && r.lines.every((n) => Number.isInteger(n) && (n as number) > 0) ? (r.lines as [number, number]) : null;
  // Source text is kept byte for byte, only capped: whoever shows it to an agent cleans it for display.
  const body = typeof r.text === 'string' ? r.text : '';
  const delta = typeof r.delta === 'object' && r.delta !== null ? (r.delta as Record<string, unknown>) : {};
  const under = (Array.isArray(r.under) ? r.under : []).filter((version): version is string => typeof version === 'string');
  const [apart, landed] = [r.apart, r.landed].map((some) => (Array.isArray(some) ? some : []).filter(isSnapshotHash).slice(0, LIMITS.maxAdopted)) as [string[], string[]];
  const fits = Buffer.byteLength(body) <= LIMITS.maxCodeBytes && under.reduce((sum, version) => sum + Buffer.byteLength(version), 0) <= LIMITS.maxUnderBytes;
  return {
    id,
    ok: r.ok === true && fits,
    error: fits ? text(r.error, 200) : 'the answer was too large',
    path,
    symbol: text(r.symbol, LIMITS.maxSymbolLength),
    status: r.status === 'added' || r.status === 'deleted' ? r.status : 'modified',
    base: isCommit(r.base) ? r.base : '',
    text: fits ? body : '',
    lines,
    truncated: r.truncated === true,
    ...(r.stack === true ? { stack: true } : {}),
    ...(fits && under.length ? { under } : {}),
    ...(isCommit(delta.from) && isSnapshotHash(delta.hash) ? { delta: { from: delta.from, hash: delta.hash } } : {}),
    ...(apart.length ? { apart } : {}),
    ...(landed.length ? { landed } : {}),
    ...(isCommit(r.merged) ? { merged: r.merged } : {}),
  };
}
