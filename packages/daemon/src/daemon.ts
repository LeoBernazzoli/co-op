/**
 * The per-checkout daemon.
 *
 * One runs for each working tree while agents are active in it. It works out
 * which files differ from the main branch ("lights"), captures the agent's
 * plan, publishes both to the relay, keeps a cache of everyone else's, and
 * answers the hook handlers and the CLI over a loopback HTTP port. Hooks
 * therefore never touch the network themselves.
 */
import { isUtf8 } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, appendFileSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import {
  LIMITS,
  PROTOCOL_VERSION,
  sanitizeCodeReply,
  sanitizeCodeRequest,
  sanitizeDecisionFields,
  sanitizePlanUpdate,
  sanitizePresenceUpdate,
  sanitizeUser,
  type CodeReply,
  type CodeRequest,
  changedAt as lastChange,
  text as cleanText,
  type Decision,
  type Light,
  type Note,
  type PeerPlan,
  type PlanTask,
  type BuiltOn,
  type Presence,
  type ServerMessage,
} from '@coop/protocol';
import { isAlive, ping, proofOf, readState, startingPid, type Origin } from './client.ts';
import { BUILD, resolveConfig, settingsDigest, type Config } from './config.ts';
import { TOP_LEVEL, isTestName, nodeId, rootSymbol, splitNodeId, symbolsAt, symbolsOverlap, type ImportInfo } from '@coop/graph/model';
import { besideScript, byNamespace, holdsModule, movesFreely, packageFolder, resolveAmong, rewrites } from '@coop/graph/resolve';
import { LocalGraph, loadAliases } from './codegraph.ts';
import {
  baseCommit,
  branchRefs,
  branchCommits,
  forkNote,
  headMark,
  headMoves,
  branchNow,
  attributesOf,
  branchOnDisk,
  broughtWhole,
  cameFrom,
  changedFiles,
  checkedOutAt,
  commitsMade,
  commitsSince,
  commitsUpTo,
  commonBase,
  diffBetween,
  fetchMain,
  fetchStart,
  fileAt,
  fileDiff,
  fileSteps,
  fileHunks,
  filesAt,
  findGit,
  gitResult,
  gitVersion,
  hasFilter,
  credentialShaped,
  hasUnmerged,
  headCommit,
  hiddenFiles,
  outsideSparse,
  hunksBetween,
  indexStamp,
  inTurn,
  isDetached,
  isIgnored,
  knownAt,
  knownFiles,
  leftOut,
  isHidden,
  isUnmerged,
  mainRef,
  MAX_GIT_AT_ONCE,
  generatedAttribute,
  mergeAttribute,
  merging,
  movedBetween,
  projectOf,
  readTogether,
  rebasedBranch,
  repoKey,
  resolveCommit,
  roomFor,
  secretFile,
  stillToCome,
  tooOldGit,
  trackedAs,
  treeDiff,
  treeStatus,
  startsElsewhere,
  trunkOf,
  untrackedFiles,
  withFilter,
  writtenSince,
  type FileHunks,
} from './git.ts';
import { pack, unpack } from './delta.ts';
import { byTurns, collision, dropLeftFolders, inMerge, lineEnds, mergeBranches, mergeFile, trialMerge, type Together, type Trial, type TrialConflict } from './merge.ts';
import { GONE, GONE_HASH, LANDED, Stack, type Adopted, type Served, alsoOwn, asFile, carries, goNeeds, importSpecifiers, holds, landedShare, landedScore, landedWhole, isUndone, onNewerMain, movedAway, ownLost, rustNeeds, siblingsOf, snapshotHash, textHash, tookOut, typeNeeds } from './stack.ts';
import { applyTaskCall, createdTaskId, isPlanFile, mentionedFiles, planTitle, tasksFromTodos, withoutSecret } from './plan.ts';
import {
  branchName,
  buildsOn,
  MAX_NOTES_SHOWN,
  describeNotes,
  gateEdit,
  gateWrote,
  gatePlan,
  followable,
  followableImports,
  hitsOn,
  newSessionState,
  noteDecisions,
  holdAbove,
  holdAdded,
  holdLeft,
  isTest,
  holdImports,
  isBinary,
  isLockFile,
  LEAVE_LINES,
  leftBranch,
  mainName,
  manifestsOf,
  mergeOrder,
  nameMain,
  noteBehind,
  noteMainMoved,
  noteClashes,
  noteEnds,
  noteImports,
  noteMoreFiles,
  noteMoved,
  noteNear,
  notePlan,
  notePushed,
  noteRead,
  noteStanding,
  noteTeam,
  aloneOf,
  noteTrial,
  noteUntried,
  fromName,
  personName,
  quoted,
  readable,
  safeName,
  SAVED,
  THEN,
  BESIDE,
  MAX_BESIDE,
  tasksOf,
  saysGenerated,
  amongCompared,
  generateAgain,
  sameName,
  shellName,
  shellPath,
  TRIAL_RULE,
  trialCount,
  UNLESS_CARRIED,
  waySplit,
  type BrokenImport,
  type Clash,
  type Added,
  type Unfit,
  type DecisionHit,
  type EditForecast,
  type Hit,
  type MergeTurn,
  type NearHit,
  type PlanOverlap,
  type SessionState,
  type TrialReport,
} from './policy.ts';
import { pushedBranches, pushedConflicts, type PushedBranch } from './pushed.ts';
import { NO_ANSWER, Relay } from './relay.ts';
import { duringConflict, duringMerge, duringRebase, needsGit, onMain, restack, type Checkout } from './restack.ts';
import { buildViewGraph, type ViewGraph, type ViewPerson } from './view.ts';
import { clientIdPath, clientPlacePath, findRepo, lockPath, logPath, makeStateDir, nameOnDisk, placeOf, repoRelative, stateDir, statePath, stoppedPath, type Repo } from './repo.ts';
import type { ToolCall } from './translate.ts';

const IDLE_EXIT_MS = 30 * 60_000;
const RESCAN_MS = 20_000;
const RESCAN_DEBOUNCE_MS = 200;
/** How long a daemon that ends waits for the relay to close its side: longer than the second for which the relay pauses a link that sends a lot. */
const RELAY_CLOSE_MS = 2_000;
/** How long a teammate's refusal to give a file is taken as their answer, while the file stays as it is. The tests wait less. */
const REFUSAL_MS = Number(process.env.COOP_REFUSAL_MS) || 10_000;
const NOTICE_TTL_MS = 60 * 60_000;
/** A plan lights its files only while the session that wrote it is still around. */
const INTENT_TTL_MS = 2 * 60 * 60_000;
/** A plan and a task survive a restart of the daemon (a plugin update, an idle exit) for this long. */
const REMEMBER_MS = 24 * 60 * 60_000;
const MAX_LOG_BYTES = 1024 * 1024;
const MAX_PLAN_FILE_BYTES = 256 * 1024;
/** Longer than the five seconds the relay waits for its database: what it then does is known here. */
const SEND_TIMEOUT_MS = 7_000;
const NOTE_HISTORY = 50;
/** The most news told one by one at one tool call of plans for files changed here, and of edits that go on there; the rest is counted, the plans by teammate. */
const MAX_SAME_NEWS = 4;
/** The most files a session is told about one by one within FILES_TOLD_MS, besides those it just edited; the others are counted, by teammate. */
const MAX_FILES_TOLD = 4;
const FILES_TOLD_MS = 5 * 60_000;
/** The most notes a session is given in full within that time; the others are counted. */
const MAX_NOTES_TOLD = 10;
/** How often the whole repository is looked at again for the code graph, besides when HEAD moves. */
const GRAPH_SYNC_MS = 5 * 60_000;
const MAX_GRAPH_LIST = 40;
/** A decision is no longer pushed to agents once its file has had this many commits: it is listed, flagged, instead. */
const STALE_AFTER_COMMITS = 30;
/** How many candidate decisions are checked against git at once. */
const MAX_DECISIONS_CHECKED = 6;

/** How long a teammate's checkout has to answer a request for its code. The tests wait less. */
const CODE_TIMEOUT_MS = Number(process.env.COOP_CODE_TIMEOUT_MS) || 5_000;
/** How long a tool call waits for a trial merge. A slower answer is not lost: it is said at the next call. The tests give slow machines longer. */
export const TRIAL_WAIT_MS = Number(process.env.COOP_TRIAL_WAIT_MS) || 1_200;
/** How long after it began to connect the daemon lets an edit wait for the relay's first word. */
const FIRST_BOARD_MS = Number(process.env.COOP_FIRST_BOARD_MS) || 500;
/** The same for a command: it has the time, and a wrong "nobody is here" is all it would say. */
const COMMAND_BOARD_MS = 3_000;
/** How long a daemon that is there and does not answer has before another takes its place. */
const STALLED_MS = 5_000;
const PING_MS = 500;
/** How many files `coop adopt` asks a teammate's checkout for at a time: each starts several git processes there, which its own hooks wait behind. */
const MAX_ASKED_AT_ONCE = 4;
/** A checkout that did not answer is not asked again for this long, unless it is heard from. */
const QUIET_AFTER_TIMEOUT_MS = 6 * CODE_TIMEOUT_MS;
/** How often a version that was not given is asked for again while their file stays as it is: after REFUSAL_MS, then twice as long each time. */
const MAX_ASKED_AGAIN = 5;
const TRIAL_DEBOUNCE_MS = 400;
/** An empty file counts as one that is being written for this long after it was emptied. */
const EMPTIED_MS = 3_000;
/** What a stop said about an edit counts as said for the edit that follows it within this long. */
const FOREWARNED_MS = 2 * 60_000;
/** How long an edit that is on disk can be ahead of the hook that says it went through. */
const EDIT_SAID_MS = 1_000;
/** How long the end of a turn may wait for a look at the working tree and trial merges against teammates' versions as they are then: less than the hook does (STOP_REQUEST_MS), or what it takes from the mail is lost. */
const STOP_WAIT_MS = 4_500;
const MAX_STOP_TRIALS = 12;
/** How far two machines' clocks, both set by the relay's, can be apart for a file still to count as older than the moment it was taken. */
const CLOCK_MARGIN_MS = 5_000;
/** A teammate who changed no file for this long is taken to be done: until then, their own end of turn is where what does not fit is told. */
const DONE_AFTER_MS = 60_000;
/** A session is kept from finishing at most this many times for each prompt: an agent can always end its turn. */
const MAX_STOP_HOLDS = 3;
/** Everyone else in a team of five. On a file more people share, whoever changed it last has every turn of TURN_MS, and the others take turns. */
const MAX_TRIAL_PEERS = 4;
const TURN_MS = Number(process.env.COOP_TURN_MS) || 60_000;
/** Bound the extra work per edit, even for one that imports hundreds of files. The end of a turn has time for MAX_STOP_TRIALS. */
const MAX_IMPORT_SOURCES = 3;
/** After a teammate took a file of this checkout to build on, this checkout does not build on theirs for this long, whatever their board says yet. */
const GAVE_RECENTLY_MS = 60_000;
const ADOPTED_CHECK_DEBOUNCE_MS = 600;
/**
 * Never written into a working tree from another machine: hidden files and directories, and what the agents co-op
 * supports read as instructions or settings outside of those (Amp's `AGENT.md`, Codex's override, Devin's `AGENTS.local.md`, Claude Code's
 * `REVIEW.md`, Antigravity's folders, OpenCode's settings).
 */
const NEVER_ADOPTED = /(^|\/)(\.[^/]+|CLAUDE(\.local)?\.md|AGENTS?(\.local)?\.md|AGENTS\.override\.md|GEMINI\.md|REVIEW\.md|_agents?|opencode\.jsonc?)(\/|$)/i;
/** What Windows takes for another file than it says: a stream (`a:b`), a short name (`GIT~1`), a dot or a space at the end. */
const OTHER_ON_WINDOWS = /:|~\d+(\.[^/.]{0,3})?(\/|$)|[. ](\/|$)/;
/** How many files of a teammate's are asked for when git is asked what a merge makes of all that both changed (#297). */
const MAX_TOGETHER = 100;
/** Why a file is not sent, as long as it stays as it is. Their checkout's own words come in quotes. */
const NEVER_SENT = / is (a binary file|not a regular file|behind a linked folder|too large \(\d+ KB\))"?$/;
/** Why a file that `withFilter` names is not sent. */
const FILTERED = 'a git filter (encryption, LFS) applies to ';
/** How much text of teammates' versions is kept in all, for one the largest lock files of all who have a turn on it. A large one that has no room beside those in use is not compared. */
const MAX_THEIR_BYTES = MAX_TRIAL_PEERS * LIMITS.maxLockBytes;
/** How much text of a teammate's, with the versions below it, one `coop adopt` takes. */
const MAX_ADOPTED_BYTES = 48 * 1024 * 1024;
/** Of all that a teammate changed, the most text that git is asked to merge with what changed here: past it, what it makes of a file that moved is not known. */
const MAX_TOGETHER_BYTES = 12 * 1024 * 1024;
const MAX_FILE_STEPS = 40;
/** The most lines that `coop merge-check` shows of a side of a conflict. */
export const MAX_CHECK_LINES = 40;
/** Of more changed files than the board holds, how many are asked when they were changed: about 50 ms. */
const MAX_TIMED = 10_000;
/** The most text of a large lock file's history that is read at once: within what one git answer may be. */
const MAX_STEPS_BYTES = 24 * 1024 * 1024;
/** That the relay's limit on code requests is reached is said this often. */
const LIMIT_SAID_MS = 60 * 60_000;

/** Tools that write no file: nothing to look for after them. */
const NO_WRITE_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'ToolSearch']);
export const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/** What Claude Code sends a hook on stdin (only the fields used here). */
export interface HookInput {
  hook_event_name?: string;
  session_id?: string;
  cwd?: string;
  tool_name?: string;
  tool_input?: { file_path?: unknown; notebook_path?: unknown; plan?: unknown; todos?: unknown } & Record<string, unknown>;
  tool_response?: unknown;
  /** Copilot's name for it. */
  tool_result?: unknown;
  prompt?: unknown;
  /** Set by the hook when the call does not say it, or is another agent's: what it amounts to (translate.ts). */
  calls?: ToolCall[];
  /** Set by the hook: which agent called, when what it can be told differs from Claude Code. */
  agent?: 'cursor' | 'copilot';
  /** Claude Code, on a subagent's call: which one. Its `session_id` is that of the session that started it. */
  agent_id?: unknown;
  /** Set by the hook when the same call may come twice: what tells it from the others. */
  call_id?: string;
  /** Set by the hook: the session works in another checkout, and only reads a file of this one. */
  visiting?: boolean;
  /** On Stop: the agent is already going on because a Stop hook held it. */
  stop_hook_active?: unknown;
  /** On SessionStart: startup, resume, fork, clear or compact. */
  source?: unknown;
  /** Codex, on a call that changes a file on another machine: that file is not in this checkout. */
  tool_target_is_remote?: unknown;
}

/** Whether the input of a hook after a call says that the call failed: Devin and Kiro in `tool_response`, Copilot in `tool_result`. What Cline, Amp, OpenCode and Antigravity say of it ends in their adapters. */
const hasFailed = (input: HookInput): boolean => {
  const [response, result] = [input.tool_response, input.tool_result] as [{ success?: unknown } | null | undefined, { result_type?: unknown } | null | undefined];
  return response?.success === false || (result?.result_type ?? 'success') !== 'success';
};

/** What the hook answers (only the fields used here). */
export interface HookOutput {
  hookSpecificOutput?: { hookEventName: string; permissionDecision?: string; permissionDecisionReason?: string; additionalContext?: string };
  decision?: string;
  reason?: string;
  systemMessage?: string;
}

export interface DaemonState {
  pid: number;
  port: number;
  secret: string;
  build: string;
  /** The checkout it serves (see placeOf); absent from an older version's daemon. */
  root?: string;
  /** It answers `GET /proof`; absent from an older version's daemon. */
  proves?: true;
}

export interface OwnPlan {
  title: string;
  text: string;
  tasks: PlanTask[];
  nodes: string[];
}

/** The link to the board, as the CLI words it. */
export type Link = Pick<BoardReport, 'server' | 'connected' | 'key' | 'relayProblem'>;

/** Everything the CLI shows: this checkout's view of the shared board. */
export interface BoardReport {
  build: string;
  /** This checkout's own id on the board: what a teammate's `builtOn` names when it means here. */
  clientId: string;
  user: string;
  branch: string;
  server: string | null;
  connected: boolean;
  /** What names the board: `host/org/repo` (the project's, for a fork it lists), `root:<first commit>` without an origin, null when there is neither. */
  key: string | null;
  /** Why the relay link is down, when known: "it refused the connection: wrong team token". */
  relayProblem: string | null;
  /** What is written in a settings file and does not count, and why. */
  notApplied: string | null;
  /** What the settings files switched off since this daemon began, by its key in them. */
  switchedOff: string[];
  /** What the git found is too old for, and what to do; null when it is not. */
  oldGit: string | null;
  /** The version of the relay last connected to, as `1.4.1`; null when it did not say one. */
  relayVersion: string | null;
  /** Server clock now, to turn timestamps into "N min ago". */
  now: number;
  own: Light[];
  ownPlan: OwnPlan | null;
  peers: Presence[];
  /** The order to merge the branches in that are built on one another: see `mergeOrder`. Empty when none is, or without a connection. */
  mergeOrder: MergeTurn[];
  plans: PeerPlan[];
  /** Recently received notes, newest last. `shown` = already delivered to an agent here. */
  notes: (Note & { shown: boolean })[];
  graph: GraphState;
  /** How many decisions the team has recorded for this repository. */
  decisions: number;
  /** Whether this checkout answers teammates' requests for its unmerged code. */
  shareCode: boolean;
}

/** Everything the local web page shows. */
export interface ViewState extends ViewGraph {
  build: string;
  /** The checkout's folder name. */
  repo: string;
  user: string;
  branch: string;
  server: string | null;
  connected: boolean;
  relayProblem: string | null;
  now: number;
  graph: GraphState;
  /** This checkout first. */
  people: ViewPerson[];
  decisions: ListedDecision[];
  notes: BoardReport['notes'];
}

/** Where the code graph of this checkout stands. */
export interface GraphState {
  /** False while it is loading, and for good when it is switched off or could not be loaded. */
  available: boolean;
  loading: boolean;
  indexed: number;
  total: number;
  /** Source files past the limit on how many are read, not in `total`. */
  leftOut: number;
  indexing: boolean;
}

/** Someone's light on a node, as `coop graph` shows it. */
export interface GraphActivity {
  user: string;
  branch: string;
  kind: Light['kind'];
  touchedAt: number;
  online: boolean;
  own: boolean;
  symbols: string[];
}

export interface GraphNode {
  id: string;
  path: string;
  /** Empty for a file. */
  symbol: string;
  kind: string;
  /** A file of a kind that is not read: nothing is known of what it declares or uses. */
  unread?: true;
  lines: [number, number] | null;
  exported: boolean;
  /** A file's declarations. */
  declares: { name: string; kind: string; lines: [number, number]; changing: GraphActivity[] }[];
  uses: string[];
  usedBy: string[];
  changing: GraphActivity[];
  /** Changes one step away: to something this uses, or to something that uses it. */
  near: { id: string; relation: 'uses' | 'usedBy'; activity: GraphActivity }[];
  /** Users whose plan names this file. */
  plans: string[];
  /** Decisions recorded about this node. */
  decisions: ListedDecision[];
}

/** A decision as the CLI lists it, with what this checkout can tell about its age. */
export interface ListedDecision extends Decision {
  /** Commits to its file since it was recorded; null when unknown. */
  changes: number | null;
  /** The declaration it is about is no longer in its file. */
  gone: boolean;
  /** Its file is not in this checkout: deleted, or not here yet. */
  noFile: boolean;
}

export interface DecisionsReport extends Link {
  now: number;
  /** The node the question was narrowed to, when one was given. */
  node: string | null;
  error?: string;
  /** The newest first. */
  decisions: ListedDecision[];
  /** How many older ones are left out. */
  more: number;
}

export interface DecideResult {
  ok: boolean;
  node?: string;
  id?: string;
  /** What was decided about the same code before, and no session here was told. */
  before?: string;
  error?: string;
}

export interface GraphReport extends GraphState {
  now: number;
  query: string;
  matches: string[];
  /** Nothing is called `query`: the matches only contain it. */
  part: boolean;
  node: GraphNode | null;
}

/** A teammate's unmerged code, as `coop show` prints it. */
export interface ShowResult {
  ok: boolean;
  error?: string;
  user: string;
  branch: string;
  path: string;
  symbol: string;
  /** The text is a diff against where their branch left main. */
  diff: boolean;
  status: CodeReply['status'];
  /** Of a file they deleted: where a file of that name is on their branch, if there is one. */
  movedTo?: string | null;
  text: string;
  lines: [number, number] | null;
  truncated: boolean;
}

export interface MergeCheckFile {
  path: string;
  user: string;
  /** Why this file could not be tried. */
  error?: string;
  whole?: Trial['whole'];
  split?: Trial['split'];
  /** With `split`, or for a file that a tool writes: what to do about it. */
  way?: string;
  /** Each conflict, with the declarations of this checkout's file it falls in. */
  conflicts: (TrialConflict & { symbols: string[] })[];
  first?: string | undefined;
  /** What has to be done before git merges it as cleanly: see `Trial.behind`. */
  once?: string | undefined;
}

/** What `coop merge-check` prints: a trial merge of this checkout's files with teammates' unmerged versions. */
export interface MergeCheckReport {
  /** Why nothing was tried, when nothing was. */
  note?: string;
  /** Why nothing could be tried: there is no connection, or nobody of that name. */
  error?: string;
  files: MergeCheckFile[];
  /** Files that merge cleanly and are not in `files`, because there are too many. Not `left`, which up to 1.4 meant files not tried. */
  clean?: number;
}

export interface SendResult {
  ok: boolean;
  online: number;
  /** Of a note to `user:branch`: the user, whose checkouts all get it. */
  of?: string;
  error?: string;
}

/** What `coop adopt` did, or why it did nothing: it is all or nothing. */
export interface AdoptResult {
  ok: boolean;
  error?: string;
  user: string;
  branch: string;
  files: {
    path: string;
    /** `taken`: their version as it is. `merged`: with this checkout's changes. `same`: it was that already. `kept`: they have nothing newer. */
    /** `deleted`: they deleted it, and so it is here now. `orphan`: they deleted it, this checkout changed it: left as it is. */
    /** `gone`: this checkout deleted or moved it: it stays deleted, built on their version. */
    state: 'taken' | 'merged' | 'same' | 'kept' | 'deleted' | 'orphan' | 'gone' | 'replaced';
    /** Not on main: a file of theirs. */
    added: boolean;
    /** The file taken that imports it; empty for a file that was named. */
    because: string;
    /** How many lines that this checkout had written, and that are in no commit, went because theirs no longer has them, and the git blob with the file as it was here. */
    yours?: { lines: number; blob: string };
  }[];
  /** Files of theirs that the files taken import and that could not be taken, with why. `waits`: for this one, and it is taken when named. */
  skipped: { path: string; why: string; waits?: string }[];
  /** Files taken that use names of a file that is here from another teammate, and has not those names. */
  lacking: { path: string; source: string; names: string[] }[];
  /** Files taken that import a file which this branch deleted or moved. */
  lost: { path: string; source: string }[];
  /** Files of the newer main that their branch starts from, without which what was taken does not build here. There may be others. */
  newer: string[];
  /**
   * Why nothing was taken: this checkout's version of these does not merge with theirs. `count` 0: git finds no conflict, and has lines twice.
   * `unfetched`: main has lines of theirs, and the newest commit of their branch is not in this repository to tell whether a pull request of theirs brought them.
   */
  conflicts: { path: string; count: number; upstream?: boolean; unfetched?: boolean }[];
  /** Files they changed that go with the files taken by name, and were not taken. */
  related: string[];
  /** Whose unmerged work their branch is itself built on, and how many files of it are not in this tree. */
  below: { user: string; missing: number }[];
}

/** What `coop diff` prints: this branch's own change, without the teammate's work it is built on. */
export interface OwnDiff {
  ok: boolean;
  error?: string;
  branch: string;
  /** Whose unmerged work the branch is built on, and how many files of it; null when nobody's. */
  builtOn: { user: string; files: number } | null;
  diff: string;
  /** Files of this checkout that git does not track yet: `git diff` never shows those. */
  added: string[];
}

/** What `coop stack` prints: what this branch is built on, and who builds on it. */
export interface StackReport {
  branch: string;
  /** Whether this checkout may build on a teammate's unmerged work at all. */
  adopt: boolean;
  /** `left`: the branch they are on now, with nothing in it that was taken here: `branch` is then the one it was taken from. */
  builtOn: { clientId: string; user: string; branch: string; left?: string; online: boolean; files: { path: string; hash: string; at: number; branch: string; added: boolean; changed: boolean }[]; on: string[] } | null;
  /** The same for the other teammates it is built on. */
  also: NonNullable<StackReport['builtOn']>[];
  /** `over`: it was, and their board no longer says so. They restacked, or theirs was merged first, which only a restack here makes merge. */
  builders: { clientId: string; user: string; over: boolean; files: { path: string; hash: string }[] }[];
}

interface LocalSession extends SessionState {
  id: string;
  prompt: string;
  promptAt: number;
  lastSeen: number;
  /** It changed a file here, itself or through a subagent. */
  edited?: true;
  /** How many times this session was kept from finishing to hear something, since the last prompt. */
  holds: number;
  /** When its context began; 0 for one that goes on from an earlier one. */
  began: number;
  /** When its last call that can write came to an end: see `changedSince`. */
  calledAt: number;
  /** Cursor and Copilot: what the agent could not be told yet, and what held the last turn. */
  later?: string[];
  followup?: string;
  /** When it was last told of a file by itself: see MAX_FILES_TOLD. */
  filesTold?: number[];
  /** And given a note: see MAX_NOTES_TOLD. */
  notesTold?: number[];
  /** See `Notice.again`: the state each topic was last told in. */
  toldLast?: Map<string, string>;
  /** What it last heard of a trial: `Notice.tried`, the state by what it is of. */
  heard?: Map<string, string>;
  /** The `clientId|path` of each conflict it was told to leave to that teammate: `Notice.goOn`. At the end of its turn it is its own. */
  left?: Set<string>;
  /** Edits whose check before them nobody has heard yet: the declarations they touch, by path. */
  unheard?: Map<string, string[] | null>;
  /** Its subagents, by `agent_id`. Each has a context of its own, so what one was told no other knows. */
  subagents?: Map<string, LocalSession>;
  isSubagent?: true;
  /** It came after a `/clear`. */
  cleared?: true;
}

interface Notice {
  id: string;
  text: string;
  at: number;
  /** Worth keeping an agent from finishing for: news it would otherwise end its work without. */
  hold: boolean;
  /** Their newer version of a file taken from them: see `noteMoved`. */
  moved?: { peerId: string; path: string; merges: boolean };
  /** Said in place of `text` to a session that heard the last one on this `topic` in the same `state`. */
  again?: { topic: string; state: string; text: string };
  /** Of a conflict on lines that both wrote, for the one of the two that goes on: said in place of `text` while that teammate is at work too. */
  goOn?: string;
  /**
   * Of a trial: the branch here, the teammate and the file, and a digest of what does not merge, '' when that ended. Back on that branch, a session is not told the same again (#343).
   * Of a file taken from them that moved: the version that was taken, and whether theirs still merges (#1052).
   */
  tried?: { of: string; state: string };
  /** Of a conflict that is only between main and their version: told, and for as long as it holds, but no turn waits for it (#385). */
  main?: boolean;
  first?: string | undefined;
  /** Of a plan: `Light.by`. */
  by?: string | undefined;
  /** Of a plan: the files it names, as long as they are on that teammate's board. */
  planned?: string[];
}

/**
 * Only one daemon per checkout. The lock file settles races between hooks that
 * start at the same moment; a lock older than the grace period with no daemon
 * answering is a leftover from a crash and is taken over. The one that has it
 * keeps it young by taking it again.
 */
function acquireLock(repo: Repo): boolean {
  const path = lockPath(repo);
  const noRoom = (error: unknown) => ['ENOSPC', 'EDQUOT'].includes((error as NodeJS.ErrnoException).code ?? '');
  const take = (flag: 'wx' | 'w'): true => {
    try {
      writeFileSync(path, String(process.pid), { flag });
      return true;
    } catch (error) {
      // Left there empty, it would pass for a daemon that is starting.
      if (noRoom(error)) rmSync(path, { force: true });
      throw error;
    }
  };
  try {
    return take('wx');
  } catch (error) {
    if (noRoom(error)) throw error;
    return [null, process.pid].includes(startingPid(repo)) && take('w');
  }
}

/**
 * This checkout's id on the board. Found in a folder other than the one it was made
 * for (a copy, or a checkout that moved), it gives another id, always the same one
 * for that folder: two checkouts with one id would take the link from each other.
 */
function loadClientId(repo: Repo, place: string): string {
  let id = '';
  try {
    id = readFileSync(clientIdPath(repo), 'utf8').trim();
  } catch {
    // First run in this checkout.
  }
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
    id = randomBytes(12).toString('hex');
    writeFileSync(clientIdPath(repo), id, { mode: 0o600 });
    writeFileSync(clientPlacePath(repo), place, { mode: 0o600 });
    return id;
  }
  try {
    const madeFor = readFileSync(clientPlacePath(repo), 'utf8');
    return madeFor === place ? id : createHash('sha256').update(`${id}:${place}`).digest('hex').slice(0, 24);
  } catch {
    // An id made by an older version, which did not note the folder: it is taken to belong here.
    writeFileSync(clientPlacePath(repo), place, { mode: 0o600 });
    return id;
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Claude Code also fires UserPromptSubmit for turns it starts itself, with a
 * tagged block as the "prompt" (`<task-notification>` when a background command
 * ends). Those are not the user's words and must not be shared as their task.
 */
export const isSystemPrompt = (prompt: string): boolean => /^\s*<[a-z]+(-[a-z]+)+>/.test(prompt);

export async function runDaemon(repo: Repo, origin: Origin): Promise<void> {
  makeStateDir(repo);
  // The temporary folder can be another user's or computer's (sudo, a container given the host's TMPDIR): without one no edit would be tried.
  try {
    mkdirSync(tmpdir(), { recursive: true });
    accessSync(tmpdir(), constants.W_OK);
  } catch {
    process.env[process.platform === 'win32' ? 'TEMP' : 'TMPDIR'] = stateDir(repo);
  }
  // One that ends before it serves leaves no lock behind: the next would take it for a daemon that is starting.
  const unlock = (): void => {
    if (startingPid(repo) === process.pid) rmSync(lockPath(repo), { force: true });
  };
  process.on('exit', unlock);
  // A healthy daemon may already serve this checkout (its lock is old, so the lock alone cannot tell). One that is alive and silent
  // may only be slow: it is asked for STALLED_MS, counted and not by the clock, which goes on while the computer sleeps.
  for (let silent = PING_MS; ; silent += PING_MS) {
    if (!acquireLock(repo)) return;
    const asked = Date.now();
    if (await ping(repo, PING_MS)) return;
    // Refused at once: its process id is another program's by now.
    if (Date.now() - asked < 450 || silent >= STALLED_MS || !isAlive(readState(repo)?.pid)) break;
  }
  // Several may have found the same old lock at once: the last that wrote has it.
  if (!acquireLock(repo)) return;
  // Left by a git that was killed: only this daemon writes these, and with a lock beside them never again.
  for (const name of ['base.index', 'restack.index', 'scan.index.new']) rmSync(join(stateDir(repo), `${name}.lock`), { force: true });
  // Left by a daemon that was killed while it wrote: as large as the code it had read.
  rmSync(join(stateDir(repo), 'graph.jsonl.new'), { force: true });
  void dropLeftFolders();

  const log = (line: string) => {
    try {
      appendFileSync(logPath(repo), `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
    } catch {
      // Logging must never take the daemon down.
    }
  };
  try {
    if (statSync(logPath(repo)).size > MAX_LOG_BYTES) writeFileSync(logPath(repo), '');
  } catch {
    // No log yet.
  }

  const secret = randomBytes(24).toString('hex');
  /** The settings this daemon runs with, as a digest once read: a session that starts with others replaces it. */
  let settings: string | null = null;
  /** What is said of the git this daemon started with, when it is too old. */
  let oldGit: string | null = null;
  /** Given to the web page: it opens the read-only routes and nothing else. */
  const viewKey = randomBytes(18).toString('hex');
  const place = placeOf(repo);
  let clientId = loadClientId(repo, place);
  const idFile = (): string | null => {
    try {
      return readFileSync(clientIdPath(repo), 'utf8');
    } catch {
      return null;
    }
  };
  let idAtStart = idFile();
  const sessions = new Map<string, LocalSession>();
  const peers = new Map<string, Presence>();
  const plans = new Map<string, PeerPlan>();
  const deletedAt = new Map<string, number>();
  let notices: Notice[] = [];
  const noticeIds = new Set<string>();
  /** Notes received and not yet shown to an agent in this checkout. */
  let inbox: Note[] = [];
  const noteHistory: (Note & { shown: boolean })[] = [];
  /** Every note received by this process. */
  const noteIds = new Set<string>();
  const awaitingSent = new Map<string, (result: SendResult) => void>();
  /** The team's recorded decisions, by id. Kept while the relay is down: they do not go stale in minutes. */
  const decisions = new Map<string, Decision>();
  const awaitingDecided = new Map<string, (error?: string) => void>();
  const changesSince = new Map<string, number | null>();
  /** Requests for a teammate's code that are waiting for their answer. */
  const awaitingCode = new Map<string, { from: string; done: (reply: CodeReply) => void; late?: true; lost?: () => void }>();
  /** Answers made up here because none came: never kept. */
  const unanswered = new WeakSet<CodeReply>();
  /** A teammate's version of a file, kept until their light on it says it changed. Key: `clientId|path`. */
  const theirVersions = new Map<string, { touchedAt: number; reply: CodeReply; at: number; on: string; used: number }>();
  const fetching = new Map<string, Promise<CodeReply>>();
  let lastLock: { key: string; text: Promise<string | null> } | null = null;
  /** The last answer about a large lock file: what changed in it, by where from and to what. */
  let lastPacked: { key: string; text: Promise<string> } | null = null;
  const quietUntil = new Map<string, number>();
  /** Files whose version was asked for and not given, by clientId, then path. `again`: how often they were asked for again. */
  const missed = new Map<string, Map<string, { touchedAt: number; again: number }>>();
  const askAgainTimers = new Map<string, NodeJS.Timeout>();
  const askingAgain = new Set<string>();
  /** How many conflicts the agents here were last told about, by `clientId|path`. `branch`: theirs. `on`: the one here, '' for none. `ours`: how many of them as there for what was changed here, when that was not all. `text`: the file here that was tried. `names`: of one that both took away, where it was. `state`: of the last notice of it, `Notice.tried`. `was`: `ours`, as an earlier daemon left it. */
  const toldTrial = new Map<string, { count: number; branch: string; on: string; ours?: number; text?: string; places?: number; whole?: TrialReport['whole']; names?: string; state?: string; was?: number }>();
  /** The trials that hang on what git takes for moved, by `clientId|path`: where the merge has the file, '' when git does not carry it over or could not be asked. */
  const moving = new Map<string, string>();
  /** What a stop said an edit would lead to, by `clientId|path`: not repeated to `s`, which it stopped, when that edit lands. `from` and `to`: the file here before and after it. */
  const forewarned = new Map<string, { s: LocalSession; count: number; at: number; from: string; to: string }>();
  /** Both sides' state at the last trial, by `clientId|path`: the same state is not tried twice. */
  const triedAt = new Map<string, string>();
  const trialTimers = new Map<string, NodeJS.Timeout>();
  /** On a file more teammates share than are tried at once: whose turn it is, since when, and when each last had one. */
  const turns = new Map<string, { at: number; ids: string[]; had: Map<string, number> }>();
  const ownTouched = new Map<string, number>();
  /** Of a changed file whose times are whole seconds: when it was written, the hash of what was in it then, and how many versions it had since with the same one. */
  const coarse = new Map<string, { modified: number; hash: string; more: number }>();
  /** The last trial asked for of each file. */
  const trialQueues = new Map<string, Promise<void>>();
  let limitSaidAt = 0;
  let trialSeq = 0;
  /** When the scan that `own` is from began. */
  let scannedAt = 0;
  let head: string | null = null;
  let config: Config | null = null;
  let relay: Relay | null = null;
  /** What names this repository's board: see BoardReport. */
  let key: string | null = null;
  let relayVersion: string | null = null;
  /** The name teammates see this checkout by, once the relay said it: with an invite, not the one in the settings. */
  let knownAs = '';
  const ownName = (): string | undefined => knownAs || config?.user;
  /** serverClock - localClock, learnt at each welcome. */
  let clockOffset = 0;
  /** `rebasing`: see TreeStatus. Teammates are told that name, for what it changed is not all there until the rebase ends. */
  let own: { branch: string; rebasing: string | null; lights: Light[] } = { branch: '', rebasing: null, lights: [] };
  /** Of the changed files, those that are as they were taken on another branch here: nobody's change, and never sent (`answerCode`). */
  let asTaken: ReadonlySet<string> = new Set();
  /** Files that git has as deleted here, as of the last look. */
  let ownGone: ReadonlySet<string> = new Set();
  /** What this branch took from a teammate to build on, and what it gave. */
  const stack = new Stack(repo, log);
  /** `text`: null for a file that is deleted. */
  const isAsTaken = (branch: string, path: string, text: string | null): boolean => stack.takenAnywhere(branch, path).some(({ baseHash }) => baseHash === (text === null ? GONE_HASH : textHash(text)));
  /** The commit this checkout's own changes are measured against: where it left main, with what the branch builds on. */
  let ownBase: string | null = null;
  /** The commit of main this branch is on, as of the last scan. */
  let ownFork: string | null = null;
  /** The ref of main, as of the last scan. */
  let ownMain: string | null = null;
  /** `Trunk.cutFrom`, as of then. */
  let cutFrom: string | undefined;
  /** The branch's own commits, as of the last scan, and the range they were read from. */
  let ownCommits: Awaited<ReturnType<typeof branchCommits>> & { range: string } = { range: '', commits: [], last: new Map() };
  /** What `commitsMade` found, and the branch and the commit it was asked for. */
  let made: { at: string; commits: Map<string, string> } = { at: '', commits: new Map() };
  /** The last commits of main this branch has, and the one it left main at, which they were read from. */
  let mainCommits: { fork: string | null; commits: Set<string> } = { fork: null, commits: new Set() };
  /** What `startsElsewhere` said of the commits teammates' branches started at, with the branches of this clone as they were then. */
  let startedAtOf = { refs: '', known: new Map<string, Promise<boolean>>() };
  /** Teammates whose branch has what this one's is not to get, or starts at a commit that no fetch brings: they are not to be built on here. */
  const notToBuildOn = new Set<string>();
  /** What commits made of a file, by range and path: see `sharedBase`. */
  const fileStepsOf = new Map<string, ReturnType<typeof fileSteps>>();
  /** Commits seen in a teammate's version of a file: still theirs when they rewrite those lines later. */
  const seenIn = new Set<string>();
  /** Whether main has all that this branch did to a file up to a commit: see `sharedBase`. */
  const allOnMain = new Map<string, boolean>();
  /** Whether a version of theirs is all on main, by the commits here it was compared with: a hook asks git once. */
  const landedOn = new WeakMap<CodeReply, { on: string; here: boolean }>();
  /** Versions of theirs that merge once their branch has main in it: a merge can leave the file as it was. */
  const waitsForMain = new WeakSet<CodeReply>();
  /** Files taken that were not on main when last looked at, by `fork|version`: every scan asks, and for a large lock file that is 50 ms. */
  const notLanded = new Map<string, string>();
  /** The branch and the commit for which `Stack.cameIn` was last looked at. */
  let settledAt = '';
  /** The same for `Stack.follow`. */
  let followedAt = '';
  /** Whether a file taken was as on main when last looked at, by path and version, and what that holds for. */
  const undoneAt = new Map<string, { key: string; is: boolean; at: string; head: string | null; guess: boolean; proof: boolean; text: string | null }>();
  /** The teammate's checkout this one is taking files from at this moment. */
  let adopting: string | null = null;
  /** The relay link went down since that began: what the board said meanwhile may be missing. */
  let lostLink = false;
  /** When a teammate last took a file of this checkout to build on, by their checkout. */
  const gaveAt = new Map<string, number>();
  /** Of those, whose board has yet to say how it ended (`taking`): the branch they took it for, and what `gaveAt` said before. */
  const takers = new Map<string, { branch: string; before: number }>();
  const adoptedChecks = new Map<string, NodeJS.Timeout>();
  let version = 0;
  let lastPublished = '';
  /** `begun`: the files it names that have been changed since it was written. Once merged they are not planned any more. `goesOnIn`: see `goOnWithPlan`. */
  type LocalPlan = OwnPlan & { at: number; sessionId: string; goesOnIn?: string; isSubagent?: boolean; symbols: Map<string, string[]>; begun: Set<string> };
  let ownPlan: LocalPlan | null = null;
  /** The code graph of this checkout; null until loaded, and for good when it cannot be. */
  let code: LocalGraph | null = null;
  let graphLoading = true;
  let graphLoad: Promise<void> | null = null;
  /** Until when an edit waits for the code to be read: what it uses is not known before. 0 until that began. */
  let graphUntil = 0;
  /** Reads the whole code, so only once a board or a command needs it. Until it is there, and if it cannot load, lights are per file. */
  const loadGraph = (): void => {
    graphUntil ||= Date.now() + TRIAL_WAIT_MS;
    graphLoad ??= LocalGraph.load(repo, log).then(async (loaded) => {
      // Not left to the look at the files, which an edit would wait for too.
      await loaded?.sync().catch((error) => log(`could not list the code: ${String(error)}`));
      code = loaded;
      graphLoading = false;
      if (loaded) void rescan();
    });
  };
  let graphHead: string | null = null;
  let graphSyncedAt = 0;
  let planVersion = 0;
  let lastPlanPublished = '';
  /** Minutes this process ran since the last request of an agent or a command. Counted, not read from the clock: a sleep of the computer is not idleness. */
  let idleMinutes = 0;

  const serverNow = () => Date.now() + clockOffset;

  // ---- what outlives this process ------------------------------------------------------------

  /**
   * The plan and each session's task are kept in the checkout's git directory, so
   * that a daemon started again in the middle of someone's work does not publish
   * "no plan" over a plan that still holds. Only while they are shared: the next
   * daemon can have other settings.
   */
  const memoryPath = join(stateDir(repo), 'memory.json');
  /** Each session's task list, by task id, when it is built one call at a time. Apart from the session, which may be resumed after its end (#415). */
  const lists = new Map<string, Map<string, PlanTask>>();
  const remember = (): void => {
    // Saved once the settings are read, and not over what a daemon that took this checkout over knows by now.
    if (!config || !isOurs()) return;
    const { sharePrompt, sharePlan } = config;
    try {
      const saved = {
        root: place,
        shared: 2,
        plan: ownPlan && sharePlan ? { ...ownPlan, symbols: [...ownPlan.symbols], begun: [...ownPlan.begun] } : null,
        tasks: sharePlan ? [...lists].slice(-50).map(([id, tasks]) => [id, [...tasks]]) : [],
        // Of one that was killed, no end is ever heard.
        sessions: [...sessions].filter(([, s]) => Date.now() - s.lastSeen < REMEMBER_MS).map(([id, s]) => {
          // What it was told and stopped for once is not said again. While some of it still waits for the agent (`later`), all of it is: twice is better than never.
          const last = <T>(of: Iterable<T> = []): T[] => (s.later?.length ? [] : [...of].slice(-200));
          // In a large team there are many tasks, and they leave first.
          const isTask = (key: string) => Number(key.startsWith('known|'));
          const told = last([...s.seen].filter((key) => SAVED.test(key)).sort((a, b) => isTask(b) - isTask(a)));
          return { id, prompt: sharePrompt ? s.prompt : '', promptAt: s.promptAt, lastSeen: s.lastSeen, told, heard: last(s.heard), left: last(s.left), pendingAck: last(s.pendingAck) };
        }).filter((s) => s.prompt || s.told.length || s.heard.length).slice(-50),
        conflicts: [...toldTrial].filter(([, told]) => told.text).slice(-200),
        // The relay may not know yet that these were read, and would send them again as new.
        notes: [...noteIds].filter((id) => !inbox.some((note) => note.id === id)).slice(-200),
      };
      writeFileSync(memoryPath, JSON.stringify(saved), { mode: 0o600 });
    } catch (error) {
      log(`could not save the plan: ${String(error)}`);
    }
  };
  const recall = (): void => {
    try {
      const saved = JSON.parse(readFileSync(memoryPath, 'utf8')) as { root?: unknown; shared?: unknown; notes?: string[]; plan?: Record<string, unknown> | null; tasks?: [string, [string, PlanTask][]][]; sessions?: Record<string, unknown>[]; conflicts?: [string, { count: number; branch: string; on: string; text: string; ours?: number; was?: number }][] };
      // Copied along with the folder: the plan and the tasks are another checkout's. Without `shared`, 1.4.1 or earlier wrote it, by other rules.
      if (saved.root !== place || !saved.shared) return;
      // Older than the rest may be: a note waits for a week.
      for (const id of saved.notes ?? []) noteIds.add(id);
      if (Date.now() - statSync(memoryPath).mtimeMs > REMEMBER_MS) return;
      // Without the 2, 2.0.2 or earlier wrote it, also from a plan file with a git filter: of the plan only the tasks are told again (#489).
      if (saved.plan && saved.shared !== 2) saved.plan = { tasks: saved.plan.tasks, at: saved.plan.at, sessionId: saved.plan.sessionId };
      for (const item of Array.isArray(saved.sessions) ? saved.sessions.slice(-50) : []) {
        if (typeof item.id !== 'string' || typeof item.prompt !== 'string') continue;
        // Not there when 2.0.9 or earlier wrote it.
        const list = (kept: unknown): never[] => (Array.isArray(kept) ? (kept as never[]) : []);
        sessions.set(item.id, { ...newSessionState(), seen: new Set(list(item.told)), heard: new Map(list(item.heard)), left: new Set(list(item.left)), pendingAck: new Set(list(item.pendingAck)), id: item.id, prompt: item.prompt.slice(0, LIMITS.maxWhatLength), promptAt: Number(item.promptAt) || 0, lastSeen: Number(item.lastSeen) || 0, holds: 0, began: 0, calledAt: Date.now() });
        // Where 2.0.0 had them.
        if (Array.isArray(item.tasks) && item.tasks.length) lists.set(item.id, new Map(item.tasks as [string, PlanTask][]));
      }
      for (const [id, tasks] of saved.tasks ?? []) lists.set(id, new Map(tasks));
      // For their end to be told (#477). One that still stands is told again: `ours` is then more than what was told.
      for (const [key, told] of saved.conflicts ?? []) toldTrial.set(key, { ...told, ours: -1, was: told.ours === -1 ? told.was : told.ours });
      const plan = saved.plan ? sanitizePlanUpdate(saved.plan) : null;
      if (plan && saved.plan && (plan.title || plan.text || plan.tasks.length)) {
        const symbols = new Map<string, string[]>();
        for (const pair of Array.isArray(saved.plan.symbols) ? saved.plan.symbols : []) {
          if (Array.isArray(pair) && typeof pair[0] === 'string' && Array.isArray(pair[1])) symbols.set(pair[0], pair[1].filter((name): name is string => typeof name === 'string'));
        }
        ownPlan = { title: plan.title, text: plan.text, tasks: plan.tasks, nodes: plan.nodes, symbols, begun: new Set(Array.isArray(saved.plan.begun) ? saved.plan.begun : []), at: Number(saved.plan.at) || Date.now(), sessionId: String(saved.plan.sessionId ?? ''), isSubagent: saved.plan.isSubagent === true };
        if (typeof saved.plan.goesOnIn === 'string') ownPlan.goesOnIn = saved.plan.goesOnIn;
        // Up to 1.6 the tasks were saved without their ids, which count from 1, nor whose they are: '' until one goes on with them.
        if (!saved.tasks && !lists.size) lists.set('', new Map(plan.tasks.map((task, i) => [String(i + 1), task])));
      }
    } catch {
      // Nothing saved, or not readable: start empty.
    }
  };

  const session = (id: string): LocalSession => {
    let s = sessions.get(id);
    if (!s) sessions.set(id, (s = { ...newSessionState(), id, prompt: '', promptAt: 0, lastSeen: 0, holds: 0, began: Date.now(), calledAt: Date.now() }));
    s.lastSeen = Date.now();
    return s;
  };

  /** What a subagent was told, apart from its session: old news and who is on the team are the session's to know. */
  const subagent = (s: LocalSession, id: string): LocalSession => {
    let one = s.subagents?.get(id);
    if (!one) {
      const seen = new Set(['team', ...[...s.seen].filter((key) => key.startsWith('notice|'))]);
      one = { ...s, ...newSessionState(), began: Date.now(), seen, unheard: undefined, filesTold: undefined, toldLast: undefined, heard: new Map(s.heard), subagents: undefined, isSubagent: true };
      (s.subagents ??= new Map()).set(id, one);
    }
    return one;
  };

  /** The prompt of the session that last changed a file, and the branch it did that on. */
  let lastTask = { branch: '', what: '' };
  /** "What this checkout is working on": the prompts of the sessions still in use, those that changed files first, then the most recent. With none in use, what its unmerged changes were for. */
  const currentWhat = (): string => {
    if (!config?.sharePrompt) return '';
    const inUse = [...sessions.values()].filter((s) => s.prompt && Date.now() - s.lastSeen <= IDLE_EXIT_MS);
    const [first, ...others] = inUse.sort((a, b) => Number(!!b.edited) - Number(!!a.edited) || b.promptAt - a.promptAt);
    // shortcut: a teammate is not told which session changed what, and of a fourth one nothing; a prompt with each light if that is ever needed.
    const rest = others.slice(0, 2).map((s) => BESIDE + s.prompt.slice(0, MAX_BESIDE)).join('');
    if (!first) return lastTask.branch === own.branch && own.lights.some((light) => light.kind === 'edit') ? lastTask.what : '';
    return first.prompt.slice(0, LIMITS.maxWhatLength - rest.length) + rest;
  };

  /** What the others are told of whose unmerged work this branch is built on. */
  const ownBuiltOn = (): BuiltOn | undefined => {
    const taken = stack.told(own.branch);
    const changed = new Set(own.lights.map((light) => light.path));
    const [first, ...also] = [...new Set(taken.map((item) => item.from))].map((from) => {
      // Those changed here first: a relay or a teammate up to 1.5.0 reads no more than 40, and only of these does it try a merge.
      const files = taken.filter((item) => item.from === from).sort((a, b) => Number(changed.has(b.path)) - Number(changed.has(a.path)));
      const newest = [...files].sort((a, b) => b.at - a.at)[0];
      // Changes made on main itself: their owner has yet to make the branch that will be merged.
      const branch = ownMain?.endsWith(`/${newest?.branch}`) ? '' : (newest?.branch ?? '');
      return { clientId: from, user: asSent(newest?.user ?? ''), branch, files: files.map(({ path, hash }) => ({ path, hash })) };
    });
    return first && { ...first, ...(also.length ? { also } : {}) };
  };

  const publish = () => {
    if (!relay?.connected) return;
    const builtOn = ownBuiltOn();
    let update = { branch: own.rebasing ?? own.branch, what: currentWhat(), keepsTask: true, lights: own.lights.filter(({ kind, path }) => kind !== 'edit' || !asTaken.has(path)), ...(config?.shareCode ? { code: true } : {}), ...(builtOn ? { builtOn } : {}), ...(adopting ? { taking: adopting } : {}), ...(ownCommits.commits.length ? { commits: ownCommits.commits } : {}) };
    let body = JSON.stringify(update);
    // Too large for the relay: first without the declarations (the whole files are then assumed), then with fewer files.
    const tooLarge = () => Buffer.byteLength(body) > LIMITS.maxMessageBytes - 1024;
    if (tooLarge()) body = JSON.stringify((update = { ...update, lights: update.lights.map(({ symbols: _, ...light }) => light) }));
    while (tooLarge() && update.lights.length) body = JSON.stringify((update = { ...update, lights: update.lights.slice(0, update.lights.length >> 1) }));
    if (body === lastPublished) return;
    if (relay.send({ t: 'presence', ...update, version: ++version })) lastPublished = body;
  };

  const publishPlan = () => {
    if (!relay?.connected) return;
    // With sharing off an empty plan is sent: the relay may still keep one from when it was on.
    const update: OwnPlan = ownPlan && config?.sharePlan
      ? { title: ownPlan.title || (ownPlan.tasks.length ? 'Task list' : ''), text: ownPlan.text, tasks: ownPlan.tasks, nodes: ownPlan.nodes }
      : { title: '', text: '', tasks: [], nodes: [] };
    const body = JSON.stringify(update);
    if (body === lastPlanPublished) return;
    if (relay.send({ t: 'plan', ...update, version: ++planVersion })) lastPlanPublished = body;
  };

  const switchedOff: string[] = [];
  /** A session starts that uses the daemon it finds, settings and all: what the settings files switch off by now is off. Only a new daemon switches it on again. */
  const readAgain = async (): Promise<void> => {
    // Still being read for the first time.
    if (!config) return;
    const now = await resolveConfig(repo);
    const before = switchedOff.length;
    for (const [name, key] of [['sharePrompt', 'share_prompt'], ['sharePlan', 'share_plan'], ['shareCode', 'share_code'], ['adopt', 'adopt']] as const) {
      if (!config[name] || now[name]) continue;
      config[name] = false;
      switchedOff.push(key);
    }
    config.notApplied = now.notApplied;
    settings = settingsDigest(config);
    if (switchedOff.length === before) return;
    log(`switched off by the settings files: ${switchedOff.slice(before).join(', ')}`);
    remember();
    // Takes back what the relay has; the scan, the planned changes among the lights.
    publish();
    publishPlan();
    void rescan();
  };

  // ---- lights: what differs from main in this checkout, and what the plan says will -----------

  /**
   * Files an agent here wrote: they keep their place on the board beside a big untracked folder, and are compared when they are large (`readOwn`).
   * shortcut: not known after a restart, until the next edit; save it if large files are guessed about too often.
   */
  const written = new Set<string>();
  /** Of these, the ones whose edit went through, or that were taken. After one that was stopped, refused or failed, what is on disk can still be a build's: it is not given to a teammate. */
  const edited = new Set<string>();
  // A large file that no agent edited is mostly what a build writes: a conflict there is no one's to solve, and would keep `coop adopt` from the rest.
  const largest = (path: string, by = written): number => (isLockFile(path) ? LIMITS.maxLockBytes : by.has(path) ? LIMITS.maxEditedBytes : LIMITS.maxCodeBytes);
  let wasCut = false;
  /** The names last held back from the board, each file's with its path: see `withFilter`. */
  let heldBack = new Set<string>();
  /** The scan that is running, and the one that will start when it ends. */
  let scan: Promise<void> | null = null;
  let scanNext: Promise<void> | null = null;
  let scanTimer: NodeJS.Timeout | null = null;

  const doerOf = (plan: LocalPlan): string => plan.goesOnIn ?? plan.sessionId;
  /** Its session began it and has done all its tasks: what is left was only named. A new task brings it back. */
  const isDone = (plan: LocalPlan): boolean => {
    const tasks = [...(lists.get(doerOf(plan))?.values() ?? [])];
    return plan.begun.size > 0 && tasks.length > 0 && tasks.every((task) => task.status === 'completed');
  };

  /** Files the plan names and that nobody here has changed since. They stop glowing when the planning session is gone. */
  const intentLights = (edited: Set<string>): Light[] => {
    if (!ownPlan) return [];
    const { begun, nodes } = ownPlan;
    const at = Math.round(ownPlan.at + clockOffset);
    // A file last changed before the plan was written holds the work before it, not the plan's.
    // shortcut: a planned change that is undone, or a checkout or rebase that writes the file, also counts as begun; tie it to the branch if warnings are missed.
    const begins = nodes.filter((node) => (ownTouched.get(node) ?? 0) >= at && !begun.has(node));
    for (const node of begins) begun.add(node);
    if (begins.length) remember();
    if (!config?.sharePlan) return [];
    const doer = sessions.get(doerOf(ownPlan));
    if (!doer || Date.now() - doer.lastSeen > INTENT_TTL_MS || isDone(ownPlan)) return [];
    const named = ownPlan.symbols;
    // A subagent's plan is news to its session and to the others of it.
    const by = ownPlan.isSubagent ? undefined : planner(ownPlan.sessionId);
    return nodes
      .filter((node) => !edited.has(node) && !begun.has(node))
      .map((node) => ({ nodeId: node, path: node, kind: 'intent', areas: [], ...(named.has(node) ? { symbols: named.get(node) } : {}), touchedAt: at, by }));
  };

  /**
   * Look at the working tree again. Whoever asks while a scan is running is
   * answered by a scan that starts after they asked: what they then read is
   * never older than their question.
   */
  const rescan = (calm = false): Promise<void> => {
    if (!scan) {
      scan = scanOnce(calm).finally(() => {
        scan = null;
      });
      return scan;
    }
    scanNext ??= scan.then(() => {
      scanNext = null;
      return rescan();
    });
    return scanNext;
  };

  /** Changed and adopted files that a sparse checkout keeps off the disk, as HEAD has them. */
  let hidden = new Map<string, string | null>();
  let hiddenKey = '';
  /**
   * Whether git may be writing the files: those on disk can be of two branches then. Its lock is empty until they are written:
   * one with the index in it is of a commit that waits for its message or its hooks. A git that a hook runs has a lock of its own, `index.lock.lock`.
   * A switch of branch moves HEAD last, and locks that too.
   * shortcut: an empty lock older than a minute counts as left behind by a git that ended, raise it if a checkout that takes longer is met.
   */
  const gitWrites = (): boolean =>
    readdirSync(repo.gitDir).some((name) => {
      const lock = /index.*\.lock$|^HEAD\.lock$/.test(name) && statSync(join(repo.gitDir, name), { throwIfNoEntry: false });
      return lock && (lock.size === 0 || name === 'HEAD.lock') && Date.now() - lock.mtimeMs < 60_000;
    });
  /** While this stays, so does what git says of a filter on these files; null while git may be writing them. A sparse checkout can have the rules in the index alone. */
  const rulesOf = (paths: string[]): string | null =>
    gitWrites() ? null : `${attributesOf(repo.root, paths)}|${existsSync(join(repo.gitDir, 'info', 'sparse-checkout')) ? indexStamp(repo.gitDir) : ''}`;
  let lookAgain: NodeJS.Timeout | null = null;
  const lookSoon = (): void => {
    lookAgain ??= setTimeout(() => {
      lookAgain = null;
      void rescan();
    }, 1_000);
  };
  /** Asked at every scan: git's other signs that nothing changed are the same after `git sparse-checkout set`, which writes the index. */
  const findHidden = async (paths: string[]): Promise<void> => {
    const missing = [...new Set(paths)].filter((path) => !existsSync(join(repo.root, path))).sort();
    const key = [head, missing.length ? indexStamp(repo.gitDir) : '', ...missing].join('\0');
    if (key === hiddenKey) return;
    const away = await hiddenFiles(repo.root, missing);
    // Not answered: as it was, and asked again at the next scan.
    if (!away) return;
    hidden = new Map(await Promise.all(away.map(async (path) => [path, await fileAt(repo.root, 'HEAD', path)] as const)));
    hiddenKey = key;
  };
  /** The last scan's answer from `git diff`, and what it holds for. */
  let diffed: { key: string; files: string[]; gone: Set<string>; away: string[]; hunks: Map<string, FileHunks> } | null = null;

  /** Another one each time HEAD moves, which in the reftable format is a new list of tables. Without a reflog, only when the branch is another one. */
  const headStamp = (): string => {
    const [log, tables] = ['logs/HEAD', 'reftable/tables.list'].map((name) => statSync(join(repo.gitDir, name), { throwIfNoEntry: false }));
    return [branchOnDisk(repo.gitDir), log?.size, tables?.ino, tables?.mtimeMs].join('|');
  };
  let looks = 0;
  const lookAtHead = (): { nr: number; on: string } => ({ nr: ++looks, on: headStamp() });
  /** The look that `ownCommits` is of. */
  let looked = { nr: 0, on: '' };
  let beingRead: { key: string; found: Promise<[typeof ownCommits, typeof made, typeof mainCommits]> } | null = null;
  /** `look`: the one that gave `at`. What an earlier one gave does not replace what a later one did. */
  const readCommits = async (fork: string | null, at: string | null, look: typeof looked): Promise<void> => {
    const range = `${fork}..${at}`;
    const branch = branchOnDisk(repo.gitDir);
    // The end of a rebase moves the branch, and leaves HEAD at the same commit.
    const tip = `${rebasedBranch(repo.gitDir)}|${branch}@${at}`;
    const key = `${range}|${tip}`;
    // The scan and the teammates who ask meanwhile wait for the same answer.
    if (beingRead?.key !== key) {
      // Both or neither: beside this branch's commits, one made on the branch that was left would pass for one that was replaced.
      const found = Promise.all([
        range === ownCommits.range ? ownCommits : fork && at && fork !== at ? branchCommits(repo.root, fork, at).then((found) => ({ range, ...found })) : { range, commits: [], last: new Map() },
        tip === made.at ? made : commitsMade(repo.root, branch, fork).then((commits) => ({ at: tip, commits })),
        fork === mainCommits.fork ? mainCommits : fork ? commitsUpTo(repo.root, fork).then((commits) => ({ fork, commits })) : { fork, commits: new Set<string>() },
      ]).finally(() => {
        if (beingRead?.found === found) beingRead = null;
      });
      beingRead = { key, found };
    }
    const read = await beingRead.found;
    if (look.nr < looked.nr) return;
    looked = look;
    [ownCommits, made, mainCommits] = read;
  };
  let readingCommits: { on: string; fork: Promise<string | null> } | null = null;
  /**
   * The same for a hook: a commit or a pull since the last scan is one a teammate may have too. Gives the base commit,
   * looked up once for all who ask at the same time: many files are tried, and asked for, at once. Who asks after HEAD
   * moved gets another answer than who asked before.
   */
  const freshCommits = (): Promise<string | null> => {
    if (readingCommits?.on === headStamp()) return readingCommits.fork;
    const look = lookAtHead();
    const now = headCommit(repo.root);
    const fork = Promise.all([trunkOf(repo.root, now).then((trunk) => trunk?.base ?? null), now])
      .then(([base, at]) => readCommits(base, at, look).then(() => base))
      .finally(() => {
        if (readingCommits?.fork === fork) readingCommits = null;
      });
    readingCommits = { on: look.on, fork };
    return fork;
  };

  /** What main moved from one of its commits to another, as last asked. */
  let mainMoved: { on: string; now?: Map<string, string> } = { on: '', now: new Map() };
  /** Whether main moved `path` to where they change it. Not when they share code and their board has the old name too: they moved it themselves, and the two versions are tried. */
  const changesMoved = ({ code, lights }: Presence, path: string): boolean => {
    const there = mainMoved.now?.get(path);
    const has = (name: string) => lights.some((light) => light.kind === 'edit' && light.path === name);
    return there !== undefined && has(there) && !(code && has(path));
  };
  /** Of `away`, files changed here that main has no more: tells that main moved one to where a teammate changes it (#622). Asked once for each main, one git at a time, and no hook waits for it. */
  const noteAway = async (fork: string, tip: string, away: string[]): Promise<void> => {
    // One merge of main ends it for every file and teammate: said once, until then. Git is asked of each main all the same, for what `takeMail` leaves out.
    const id = `${behindId()}|moved`;
    if (![...peers.values()].some(({ lights }) => lights.some(({ kind }) => kind === 'edit')) || !mainMoved.now) return;
    const on = `${fork}..${tip}`;
    if (mainMoved.on !== on) {
      mainMoved = { on };
      mainMoved.now = await movedBetween(repo.root, fork, tip);
    }
    const both = away.flatMap((path) => {
      const peer = [...peers.values()].find((one) => changesMoved(one, path));
      return peer ? [{ path, peer }] : [];
    });
    const [first] = both;
    if (first && id === `${behindId()}|moved`) addNotice(id, noteMainMoved(first.path, mainMoved.now?.get(first.path) as string, fromName(first.peer), both.length - 1, mergeMain()));
  };

  /** `changed`: what main changed from `from` to `tip`. `files`: those of them that are changed here too, each as it is here, and whether main has all of that. */
  let squashed = { from: '', tip: '', changed: new Set<string>(), files: new Map<string, { text: string; all: boolean }>() };
  let lookingForSquashed = Promise.resolve();
  /**
   * Work that was squashed onto a main that had changed the same file is not there as it is here. All of it is when main has each line added here, and none taken out,
   * and a merge would change nothing there. One git for all files, and only when one of them or main changed. Where main changed the same lines since, git stops: they stay unmerged.
   */
  const lookForSquashed = async (from: string, tip: string, paths: string[]): Promise<void> => {
    const last = squashed.from === from ? squashed : null;
    // A partial clone would download the files.
    const changed = last?.tip === tip ? last.changed : new Set((await leftOut(repo.root)) ? [] : (await gitResult(repo.root, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', from, tip])).stdout.split('\0'));
    const files: typeof squashed.files = new Map();
    const fresh: { path: string; text: string }[] = [];
    for (const path of paths.filter((path) => changed.has(path))) {
      const mine = readOwn(path);
      if ('error' in mine || mine.text === null) continue;
      const known = last?.files.get(path);
      const text = textOf(mine);
      if (last?.tip === tip && known?.text === text) files.set(path, known);
      else files.set(path, { text, all: false }), fresh.push({ path, text: mine.text });
    }
    const [ours, main] = [new Map<string, string>(), new Map<string, string | null>()];
    for await (const { path, text } of readTogether(repo.root, [from, tip], fresh)) {
      const [before = null, now = null] = await Promise.all([from, tip].map((commit) => fileAt(repo.root, commit, path)));
      if (landedScore(before, text, now) === 1) ours.set(path, text), main.set(path, now);
    }
    const merged = ours.size ? await mergeBranches(repo.root, { parents: [from], files: ours }, { parents: [tip], files: new Map() }) : undefined;
    for (const [path, now] of main) if (merged && !merged.conflicts.has(path) && merged.files.get(path) === now) (files.get(path) as { all: boolean }).all = true;
    const news = new Set([...files.keys(), ...(last?.files.keys() ?? [])]);
    squashed = { from, tip, changed, files };
    if ([...news].some((path) => !!files.get(path)?.all !== !!last?.files.get(path)?.all)) void rescan();
  };

  /** What `pushedBranches` found, for the `refs` of a scan and the main branch then, `ref` at `tip` (#314). */
  let pushed: { refs: string; ref: string; tip: string; branches: PushedBranch[] } = { refs: '', ref: '', tip: '', branches: [] };
  const lookAtPushed = async (refs: string | null, { ref, tip }: { ref: string | null; tip: string | null }): Promise<void> => {
    if (!refs || !ref || !tip || (refs === pushed.refs && ref === pushed.ref)) return;
    // Main was fetched: work that conflicted may be on it (#409).
    if (tip !== pushed.tip) for (const key of toldTrial.keys()) queueTrial(key.slice(key.indexOf('|') + 1));
    const next = (pushed = { refs, ref, tip, branches: [] as PushedBranch[] });
    next.branches = await pushedBranches(repo.root, ref, tip, refs).catch((error) => (log(`could not look at the pushed branches: ${String(error)}`), []));
  };
  /** The pushed branches that `path`, just edited, does not merge with: what to say of them, with what marks the file as told, once per session. */
  const besidePushed = async (s: LocalSession, path: string): Promise<[string, string][]> => {
    const { refs, ref, tip: main, branches } = pushed;
    const taken = stack.adopted(own.branch);
    const key = `pushed|${path}`;
    // One that a teammate is on is told from the board while they are online, and so is one that this branch took files of.
    const live = ({ name, tip }: PushedBranch) => taken.some((item) => item.branch === name) || [...peers.values()].some((peer) => peer.online && (peer.branch === name || peer.commits?.some((commit) => tip.startsWith(commit))));
    // shortcut: of the branches that changed this file only the first are tried, take turns as `onTurn` does if that is ever too few.
    const beside = s.seen.has(key) ? [] : branches.filter((branch) => branch.files.includes(path) && !live(branch)).slice(0, MAX_TRIAL_PEERS);
    const mine = beside.length ? readOwn(path) : { text: null };
    // While that very branch may be coming in, or with a teammate's lines in the file, the conflict is not this side's.
    if ('error' in mine || mine.text === null || merging(repo.root).length || taken.some((item) => item.path === path)) return [];
    const { text } = mine;
    const tried = await Promise.all(beside.map(async (branch) => ({ ...branch, conflicts: await pushedConflicts(repo.root, path, text, main, branch) })));
    const [newest, ...others] = tried.filter(({ conflicts }) => conflicts.length);
    // Something was fetched since the scan: it may have landed.
    return newest && (await branchRefs(repo.root)) === refs ? [[key, notePushed(path, ref.replace('refs/remotes/', ''), newest, others)]] : [];
  };

  /** Whether this process still is the daemon of the checkout it was started in. */
  const isOurs = (): boolean => readState(repo)?.pid === process.pid;
  /** Another daemon has this checkout, or it is gone. */
  const leave = (): void => {
    // Removed (`git worktree remove`) or moved, maybe with another in its place: there is no work of this one any more. A disk that is not mounted takes the folder around it too.
    // Windows can leave a removed worktree's folder behind, empty: its git directory is gone while the main clone's is there.
    const gone = !existsSync(repo.root) || (existsSync(repo.gitDir) ? idFile() !== idAtStart : dirname(repo.gitDir) !== repo.root && basename(dirname(repo.gitDir)) === 'worktrees' && existsSync(dirname(dirname(repo.gitDir))));
    if (existsSync(dirname(repo.root)) && gone) {
      own = { ...own, lights: [] };
      ownPlan = null;
      publish();
      publishPlan();
    }
    shutdown(true);
  };

  /** `again`: how often more when git writes the files meanwhile. */
  const scanOnce = async (calm: boolean, again = 3): Promise<void> => {
    const started = Date.now();
    try {
      if (!isOurs()) return leave();
      const index = indexStamp(repo.gitDir);
      const look = lookAtHead();
      // A switch of branch writes the files before it moves HEAD. What is read meanwhile is of two branches, and a teammate would hear that a conflict is gone (#477).
      const between = (): boolean => gitWrites() || headStamp() !== look.on;
      const later = (): Promise<void> | void => (again > 0 ? sleep(100).then(() => scanOnce(calm, again - 1)) : lookSoon());
      const asked = treeStatus(repo.root, calm);
      const refs = branchRefs(repo.root);
      const [{ branch, rebasing, head: at, untracked: listed, state }, trunk] = await Promise.all([asked, trunkOf(repo.root, asked.then((status) => status.head), refs)]);
      const fork = trunk?.base ?? null;
      head = at;
      if (!isDetached(branch)) await stack.arrive(branch);
      if (fork && at && fork !== at && !rebasing && !isDetached(branch) && followedAt !== `${branch}|${at}`) {
        await stack.follow(branch, fork, at, () => readCommits(fork, at, look).then(() => ownCommits.last));
        followedAt = `${branch}|${at}`;
      }
      // A merge can still be aborted, and a rebase given up: what they bring counts as landed once they end.
      if (fork && !rebasing && !merging(repo.root).length) await settleLanded(branch, fork);
      const recorded = stack.recorded(branch).map((item) => item.path);
      await findHidden([...recorded, ...(diffed?.files ?? [])]);
      const undone = fork ? await undoneFiles(branch, fork, rebasing !== null) : null;
      if (between()) return later();
      if (undone) stack.setUndone(branch, ...undone);
      // What the branch builds on is not this checkout's change: it is measured from there.
      const base = fork ? await stack.effectiveBase(branch, fork) : fork;
      ownBase = base;
      ownFork = fork;
      ownMain = trunk?.ref ?? null;
      cutFrom = trunk?.cutFrom;
      nameMain(ownMain);
      // Beside the differences: the lights wait for both (#503). Until then nobody handles a failure, which would end the daemon.
      const reading = readCommits(fork, at, look);
      reading.catch(() => {});
      const moved = trunk?.tip && trunk.tip !== fork ? trunk.tip : null;
      // Of a main that moved on since, what was found holds until the next answer.
      const landed = new Set(moved && squashed.from === fork ? [...squashed.files].flatMap(([path, { text, all }]) => (all && textOf(readOwn(path)) === text ? path : [])) : []);
      // Nothing changed since the last scan, by git's own signs: neither did the differences.
      const key = `${base}\n${trunk?.tip}\n${state}\n${[...landed]}`;
      const known = diffed?.key === key ? diffed : null;
      let tracked = known || !base ? { files: [], gone: [], added: [] } : await changedFiles(repo.root, base);
      // One that is gone since the last look may have been moved after git said what is new, or got its new name in the index after git said what is gone,
      // as `git mv` does: if anything changed meanwhile both are asked again, or it would pass for deleted (#627).
      let [untracked, latest] = [listed, state];
      for (const settled = new Set(ownGone); base && tracked?.gone.some((path) => !settled.has(path)); ) {
        for (const path of tracked.gone) settled.add(path);
        const later = await treeStatus(repo.root);
        untracked = later.untracked;
        if (later.state === latest) break;
        latest = later.state;
        tracked = await changedFiles(repo.root, base);
      }
      // Not "nothing changed": the board stays as it was.
      if (base && !known && !tracked) throw new Error('git diff failed');
      // Of the files changed here only: what else main changed is not read, which a partial clone would download.
      const unlanded = moved && tracked?.files.length ? await changedFiles(repo.root, moved, tracked.files) : null;
      // Those that main had when this branch left it, and has no more.
      const away = known?.away ?? unlanded?.added.filter((path) => tracked?.files.includes(path) && !tracked.added.includes(path)) ?? [];
      const taken = stack.adopted(branch);
      if (unlanded && fork && moved) {
        const paths = unlanded.files.filter((path) => !taken.some((item) => item.path === path));
        lookingForSquashed = lookingForSquashed.then(() => lookForSquashed(fork, moved, paths)).catch((error) => log(`could not look for landed work: ${String(error)}`));
        // First on the board and then not, it would be tried by every teammate each time a session starts here.
        if (branch !== own.branch) await lookingForSquashed;
        if (branch !== own.branch && again > 0 && [...squashed.files.values()].filter(({ all }) => all).length > landed.size) return scanOnce(calm, again - 1);
      }
      // A file that is as main has it by now holds nothing unmerged, whatever this branch's history says: it was squashed, or main was rewritten.
      const mine = unlanded && new Set([...unlanded.files.filter((path) => !landed.has(path)), ...untracked, ...taken.map((item) => item.path)]);
      // One that main has no more either stays when this branch moved it, and changed it there or to another place than main: to git that is one file, and without the old name nobody could tell (#623).
      const [left, there] = [tracked?.gone.filter((path) => mine && !mine.has(path)) ?? [], tracked?.added.filter((path) => mine?.has(path)) ?? []];
      if (base && left.length && there.length) for (const path of (await movedBetween(repo.root, base, null, [...left, ...there])).keys()) mine?.add(path);
      // One moved with git not told of it goes by its name.
      const names = new Set(left.length ? untracked.map((path) => basename(path)) : []);
      for (const path of left) if (names.has(basename(path))) mine?.add(path);
      let files = known?.files ?? [...new Set([...(tracked?.files ?? []), ...untracked.sort()])].filter((path) => !mine || mine.has(path));
      // Deleted to git. What is on disk there all the same is ignored, or behind a link: nothing is told of it.
      const gone = known?.gone ?? new Set(tracked?.gone);
      for (const path of untracked) gone.delete(path);
      const cut = files.length > LIMITS.maxLights;
      if (cut) {
        if (!wasCut) log(`${files.length} changed files, and the board holds ${LIMITS.maxLights}: of those no teammate changed too, untracked ones no agent wrote are left out first, then the ones changed longest ago`);
        // Which files an agent wrote is not known after a restart: when they were changed is.
        // shortcut: past MAX_TIMED files their order stays that of their names, raise it if such a repository misses files.
        const loose = new Set(untracked);
        // Only what two people changed can conflict.
        const shared = new Set([...peers.values()].flatMap(({ lights }) => lights.map((light) => light.path)));
        const rank = (path: string) => (shared.has(path) ? -1 : written.has(path) ? 0 : loose.has(path) ? 2 : 1);
        const timed = files.sort((a, b) => rank(a) - rank(b)).slice(0, MAX_TIMED);
        const changedAt = new Map(timed.map((path) => [path, statSync(join(repo.root, path), { throwIfNoEntry: false })?.mtimeMs ?? 0]));
        files = timed.sort((a, b) => rank(a) - rank(b) || (changedAt.get(b) as number) - (changedAt.get(a) as number)).slice(0, LIMITS.maxLights);
      }
      wasCut = cut;
      const { hunks: read, complete } = known ? { hunks: known.hunks, complete: true } : base ? await fileHunks(repo.root, base, files) : { hunks: new Map<string, FileHunks>(), complete: true };
      if (!known) await findHidden([...recorded, ...files]);
      // Not when git wrote the files meanwhile, or still does: the status is of one branch then, and the differences may be of another (#338). Nor when they are of two moments.
      diffed = tracked && complete && !cut && latest === state && !existsSync(join(repo.gitDir, 'index.lock')) && indexStamp(repo.gitDir) === index ? { key, files, gone, away, hunks: read } : null;
      const hunks = new Map(read);
      if (taken.length > 0) {
        // A file of theirs that git does not track here yet: git would call it deleted, so it is compared by hand.
        const loose = new Set(untracked);
        for (const item of taken) {
          if (!loose.has(item.path) || item.baseHash === GONE_HASH) continue;
          const disk = readOwn(item.path);
          if ('error' in disk || disk.text === null) continue;
          hunks.delete(item.path);
          if (snapshotHash(disk.text) === item.baseHash) files = files.filter((path) => path !== item.path);
          else {
            const changed = await hunksBetween(repo.root, stack.snapshotPath(item.baseHash), join(repo.root, item.path));
            if (changed) hunks.set(item.path, changed);
          }
        }
      }
      const others = files.filter((path) => !taken.some((item) => item.path === path) && stack.takenAnywhere(branch, path).length);
      const same = others.filter((path) => {
        const disk = gone.has(path) ? { text: null } : readOwn(path);
        return 'text' in disk && isAsTaken(branch, path, disk.text);
      });
      // What they deleted may be a file they moved, to one that was changed here since: only with both on the board does git carry others' edits over.
      const mayBeMoved = same.some((path) => gone.has(path)) && (same.length < others.length || same.every((path) => gone.has(path)));
      const unchanged = new Set(same.filter((path) => !mayBeMoved || !(gone.has(path) || stack.takenAnywhere(branch, path).some(({ added }) => added))));
      const watched = [...files, ...(ownPlan?.nodes ?? [])];
      const rules = rulesOf(watched);
      // Of a file with a git filter only the path is told. Of one new on the board that is asked while its names are looked up: neither counts unless `rules` stays as it is (#503).
      const added = new Set(files.filter((path) => !ownTouched.has(path) && code?.isSupported(path)));
      const asking = withFilter(repo.root, [...added]);
      asking.catch(() => {});
      const symbols = new Map<string, string[]>();
      if (code) {
        // A commit, a pull or a branch switch changes files that are not in the diff: look at everything again.
        if (head !== graphHead || Date.now() - graphSyncedAt > GRAPH_SYNC_MS) {
          graphHead = head;
          graphSyncedAt = Date.now();
          await code.sync(untracked);
        }
        const graph = code;
        const loose = new Set(untracked);
        const name = async (path: string) => {
          // git did not say where it differs: the whole file is assumed.
          if (!loose.has(path) && !hunks.has(path)) return;
          if (gone.has(path) ? existsSync(join(repo.root, path)) : !isInside(path)) return;
          const names = await graph.changedSymbols(path, base, hunks.get(path));
          if (names) symbols.set(path, names);
        };
        // A few at a time: each may start a git, and all at once would keep a hook's waiting.
        for (let i = 0; i < files.length; i += MAX_GIT_AT_ONCE) await Promise.all(files.slice(i, i + MAX_GIT_AT_ONCE).map(name));
      }
      await reading;
      if (between()) return later();
      const now = Date.now();
      const lights: Light[] = files.map((path) => {
        // The file's own mtime says when it was last worked on, whoever did it:
        // an agent's Edit, a shell command, or the developer's editor.
        let modified: number;
        try {
          if (gone.has(path)) throw new Error('deleted');
          const stat = statSync(join(repo.root, path));
          modified = stat.mtimeMs;
          deletedAt.delete(path);
          // Teammates ask for a file again when its time changes. A disk that keeps whole seconds (FAT, HFS+, sshfs) gives two versions within one the same.
          if (modified % 1000 === 0 && stat.ctimeMs % 1000 === 0) {
            const [last, hash] = [coarse.get(path), textOf(readOwn(path))];
            const more = last?.modified === modified ? last.more + Number(last.hash !== hash) : 0;
            coarse.set(path, { modified, hash, more });
            modified += more;
          }
        } catch {
          const committed = hidden.has(path) ? ownCommits.last.get(path)?.at : undefined;
          modified = committed ?? deletedAt.get(path) ?? now;
          if (!committed) deletedAt.set(path, modified);
        }
        // What leaves the machine about a changed file: its path and, where the code graph reads it,
        // the names of the declarations that changed (never one shaped like a key or a token). git's
        // own hint above each change is never sent: it is the nearest line that starts with a letter,
        // which can be a sentence in a comment or a string, and no filter on it is airtight. Of a file
        // whose name says it holds secrets, only the path is told (the whole file is then assumed).
        const secret = secretFile(path);
        const all = secret ? [] : (symbols.get(path) ?? []);
        const named = all.filter((name) => !credentialShaped(name));
        // A list cut at its limit is known by its length: with a name held back it would pass for a complete one.
        const names = named.length && (named.length === all.length || all.length < LIMITS.maxSymbols) ? named : undefined;
        const areas: string[] = [];
        // git status lists the file when it differs from HEAD.
        const last = state.includes(` ${path}\0`) ? undefined : ownCommits.last.get(path);
        return { nodeId: path, path, kind: 'edit', areas, ...(names ? { symbols: names } : {}), touchedAt: Math.round(modified + clockOffset), ...(last ? { commit: last.commit, ...(last.at < modified ? { madeAt: Math.round(last.at + clockOffset) } : {}) } : {}) };
      });
      for (const path of deletedAt.keys()) if (!files.includes(path)) deletedAt.delete(path);
      // A file changed here by any means (a shell command, the developer's editor) is tried against teammates' versions.
      // Also one that is new here: they may have changed it first, and then no word of theirs is coming.
      const changed = lights.filter((light) => ownTouched.get(light.path) !== light.touchedAt);
      for (const light of changed) ownTouched.set(light.path, light.touchedAt);
      for (const path of ownTouched.keys()) {
        if (files.includes(path)) continue;
        ownTouched.delete(path);
        coarse.delete(path);
        // Nothing of this checkout is left there to go over. A rebase takes a file off the board for a moment only.
        if (!rebasing) notices = notices.filter((n) => !n.id.startsWith(`overlap|${path}|`));
      }
      for (const path of turns.keys()) if (!files.includes(path)) turns.delete(path);
      lights.push(...intentLights(new Set(files.filter((path) => !unchanged.has(path)))));
      // Of the others it is asked only for names neither on the board nor held back already: a scan is to cost little.
      const named = ({ path, symbols }: Light): string => `${path}\0${symbols}`;
      const told = new Set([...own.lights.map(named), ...heldBack]);
      const fresh = lights.filter((light) => light.symbols && !told.has(named(light)));
      // The lines git gives are of the version it has: on one marked to be left alone they would name what is only on this disk.
      const [early, late, unseen] = await Promise.all([asking, withFilter(repo.root, fresh.map(({ path }) => path).filter((path) => !added.has(path))), hiddenFiles(repo.root, fresh.map(({ path }) => path).filter((path) => existsSync(join(repo.root, path))))]);
      // The names may be of another branch than the one git answered for, or of a new file that is being taken away.
      const changing = rules === null || rulesOf(watched) !== rules;
      const filtered = changing ? null : early && late && unseen && [...early, ...late, ...unseen];
      heldBack = new Set(lights.filter((light) => filtered?.includes(light.path) || heldBack.has(named(light))).map(named));
      for (const light of lights) if (heldBack.has(named(light))) delete light.symbols;
      const unsettled = fresh.filter(({ path }) => changing || (!existsSync(join(repo.root, path)) && untracked.includes(path)));
      // Not known either when git failed: asked again at the next look.
      for (const light of filtered ? unsettled : fresh) delete light.symbols;
      if (unsettled.length) lookSoon();
      const switched = branch !== own.branch;
      const rebased = own.rebasing !== null && !rebasing;
      own = { branch, rebasing, lights: lights.slice(0, LIMITS.maxLights) };
      asTaken = unchanged;
      ownGone = gone;
      scannedAt = started;
      forgetEnded();
      // Only now: a trial does nothing for a file that is not on the board yet, and git can take longer than it waits (#498).
      for (const { path } of rebased ? lights : changed) queueTrial(path);
      queueMoved();
      // What teammates' boards say about this branch could not be read before the branch was known.
      if (switched) for (const peer of peers.values()) {
        noteBuilder(peer);
        noteTakenBack(peer);
      }
      // Nor whether what it took has moved since (#350). What was found on another branch is about the version that one took. While they are offline nothing can be looked for again.
      if (switched) for (const { from, path } of stack.adopted(branch)) {
        if (peers.get(from)?.online) forgetTaken(from, path);
        queueAdoptedCheck(from, path);
      }
      publish();
      if (fork && moved && away.length) void noteAway(fork, moved, away);
      if (trunk) void lookAtPushed(await refs, trunk);
    } catch (error) {
      log(`rescan failed: ${String(error)}`);
      if (!isOurs()) leave();
    }
  };

  const scheduleRescan = () => {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      void rescan();
    }, RESCAN_DEBOUNCE_MS);
  };

  // ---- this checkout's plan ------------------------------------------------------------------

  /** `file`: where the agent wrote it. Of one with a git filter, nothing is told. */
  const setPlanText = async ({ id: sessionId, isSubagent }: LocalSession, text: string, file: unknown): Promise<void> => {
    const at = typeof file === 'string' ? findRepo(file) : null;
    const name = at && repoRelative(at, file as string);
    if (name && (await withFilter(at.root, [name]))?.length !== 0) return;
    const clean = withoutSecret(text).slice(0, LIMITS.maxPlanText);
    // Files the plan names, plus the files of the declarations it names in code spans.
    const symbols = code?.namedIn(clean) ?? new Map<string, string[]>();
    const nodes = [...new Set([...mentionedFiles(clean, await knownFiles(repo.root)), ...symbols.keys()])].sort().slice(0, LIMITS.maxPlanNodes);
    // A task list that is all done was the last plan's. One still open stays: a plan file is written again while the work goes on.
    const open = (tasks: PlanTask[]) => tasks.some((task) => task.status !== 'completed');
    if (!open([...(lists.get(sessionId)?.values() ?? [])])) lists.delete(sessionId);
    const tasks = ownPlan && open(ownPlan.tasks) ? ownPlan.tasks : [];
    ownPlan = { title: planTitle(clean), text: clean, tasks, nodes, symbols, begun: new Set(), at: Date.now(), sessionId, isSubagent };
    remember();
    publishPlan();
    // The look puts the plan's files on the board; whether to stop the plan does not depend on it.
    await Promise.race([rescan(), sleep(TRIAL_WAIT_MS)]);
  };

  /**
   * `/clear`, which Claude Code can also do when a plan is accepted, gives the session another id. Whether it goes on with
   * the plan or with something else shows in a prompt that holds the plan, or in an edit of a file the plan has yet to change.
   */
  const goOnWithPlan = (sessionId: string, prompt: string, edits: string[]): void => {
    if (!sessions.get(sessionId)?.cleared || !ownPlan?.text.trim() || sessions.has(doerOf(ownPlan))) return;
    const { text, nodes, begun } = ownPlan;
    if (!withoutSecret(prompt).includes(text.trim()) && (isDone(ownPlan) || !edits.some((path) => nodes.includes(path) && !begun.has(path)))) return;
    ownPlan.goesOnIn = sessionId;
    remember();
  };

  const setPlanTasks = (sessionId: string, tasks: PlanTask[]): void => {
    ownPlan = ownPlan ? { ...ownPlan, tasks } : { title: '', text: '', tasks, nodes: [], symbols: new Map(), begun: new Set(), at: Date.now(), sessionId };
    remember();
    publishPlan();
  };

  // ---- relay ---------------------------------------------------------------------------------

  const addNotice = (id: string, text: string, hold = false, more: Pick<Notice, 'moved' | 'again' | 'goOn' | 'tried' | 'main' | 'by' | 'planned'> = {}) => {
    if (noticeIds.has(id)) return;
    noticeIds.add(id);
    notices.push({ id, text, at: Date.now(), hold, ...more });
  };

  const wasTold = (n: Notice): boolean => [...sessions.values()].some((s) => [s, ...(s.subagents?.values() ?? [])].some((one) => one.seen.has(`notice|${n.id}`)));

  /** What was queued about a file taken from a teammate is not so any more. Said again if it is once more. */
  const forgetTaken = (peerId: string, path: string): boolean => {
    const old = notices.filter((n) => n.id.startsWith(`taken|${peerId}|${path}|`));
    for (const n of old) noticeIds.delete(n.id);
    notices = notices.filter((n) => !old.includes(n));
    return old.length > 0;
  };

  /** Names that are shown in another form than the relay knows them by: see `personName`. */
  const namesSent = new Map<string, string>();
  const person = (raw: unknown): string => {
    const sent = sanitizeUser(raw);
    const name = personName(sent);
    if (name !== sent) namesSent.set(name.toLowerCase(), sent);
    return name;
  };
  const asSent = (name: string): string => namesSent.get(name.trim().toLowerCase()) ?? name;
  const named = (on: BuiltOn): BuiltOn => ({ ...on, user: person(on.user), ...(on.branch ? { branch: branchName(on.branch) } : {}), ...(on.also ? { also: on.also.map(named) } : {}) });

  /** Tells the checkouts of one user apart by branch, for as long as the name alone could mean another one that is online. */
  const nameApart = (user: string): void => {
    const same = [...peers.values()].filter((peer) => peer.user.toLowerCase() === user.toLowerCase());
    for (const peer of same) {
      if (same.some((other) => other !== peer && other.online)) peer.as = `${peer.user}:${peer.branch}`;
      else delete peer.as;
    }
  };

  /** `--from` as it was given: a user name, or `user:branch`. `@maya` is maya, unless somebody has the @ in their name. */
  const whose = (raw: unknown): string => {
    const name = cleanText(raw, LIMITS.maxUserLength + 1 + LIMITS.maxBranchLength);
    return name.startsWith('@') && !called(name).length ? name.slice(1) : name;
  };
  const nobodyCalled = (from: string): string => `nobody called ${from} is on the board (coop who lists who is)`;

  /** The checkouts `--from` names: a user's, or with `user:branch` the one on that branch. A user name can hold a colon, a branch cannot. */
  const called = (from: string): Presence[] => {
    const of = (user: string) => [...peers.values()].filter((peer) => peer.user.toLowerCase() === personName(sanitizeUser(user)).toLowerCase());
    const colon = from.lastIndexOf(':');
    // Past this length a name is cut, and what is left could be the user's alone.
    const exact = colon < LIMITS.maxUserLength ? of(from) : [];
    if (exact.length || colon < 0) return exact;
    const branch = branchName(cleanText(from.slice(colon + 1), LIMITS.maxBranchLength));
    return of(from.slice(0, colon)).filter((peer) => peer.branch === branch);
  };

  /** Whose work a branch is built on. The branch is the one it was taken from: that checkout may have gone on to another. */
  const builtOnName = (on: BuiltOn): string => {
    const peer = peers.get(on.clientId);
    return peer?.as && on.branch ? `${peer.user}:${on.branch}` : fromName(peer ?? on);
  };

  /** The checkout to take code from: the one that is online and changed `path` (any file, without one). Or why there is none, or no telling which. */
  const checkoutFrom = (from: string, path?: string): Presence | string => {
    const changed = (peer: Presence) => changesOf(peer).some((light) => light.kind === 'edit' && (!path || light.path === path));
    const named = from ? called(from) : [...peers.values()].filter(changed);
    if (named.length === 0) return from ? nobodyCalled(from) : `no teammate has unmerged changes${path ? ` to ${safeName(path)}` : ''}`;
    const forms = (those: Presence[]) => [...new Set(those.map((peer) => shellName(fromName(peer))))].sort();
    if (new Set(named.map((peer) => peer.user.toLowerCase())).size > 1) return `several teammates are changing ${path ? safeName(path) : 'files'}; say whose version: --from ${forms(named).join(' | ')}`;
    const ready = named.filter((peer) => peer.online && changed(peer));
    if (ready.length > 1) {
      const have = `${ready[0]?.user} has ${ready.length} checkouts with unmerged changes${path ? ` to ${safeName(path)}` : ''}`;
      return forms(ready).length > 1
        ? `${have}; say which: --from ${forms(ready).join(' | ')}`
        : `${have} on a branch called ${ready[0]?.branch}, and coop cannot tell them apart: ask them to rename the branch of one`;
    }
    return [...named].sort((a, b) => Number(changed(b)) - Number(changed(a)) || Number(isPassed(a)) - Number(isPassed(b)) || Number(b.online) - Number(a.online))[0] as Presence;
  };

  /** A conflict that ended, in a file that is undone here too: made again on both sides it is news, whether or not a session was told that it ended. In the middle of a rebase the file is only away. */
  const forgetEnded = (): void => {
    if (own.rebasing) return;
    const standing = new Set([...toldTrial.keys()].map((key) => `${own.branch}|${key}`));
    for (const s of sessions.values()) for (const { heard } of [s, ...(s.subagents?.values() ?? [])]) for (const of of heard?.keys() ?? []) {
      if (of.startsWith(`${own.branch}|`) && !standing.has(of) && !own.lights.some((light) => light.kind === 'edit' && of.endsWith(`|${light.path}`))) heard?.delete(of);
    }
  };

  /** What was said about a file they no longer have changes in no longer holds. On another branch, or in the middle of a rebase, that says nothing. */
  const noteTakenBack = (peer: Presence, previous = peer): void => {
    // What changed here is not known yet: asked at the end of the first scan.
    if (!own.branch) return;
    const edits = ({ lights }: { lights: Light[] }) => new Map(lights.filter((l) => l.kind === 'edit').map((l) => [l.path, l.touchedAt]));
    const [mine, theirs] = [edits(own), edits(peer)];
    for (const [key, told] of toldTrial) {
      const [id, ...rest] = key.split('|');
      const path = rest.join('|');
      // Renamed, or made with the changes in it (`git switch -c`): the work that was told is on the new branch. What was committed stays on the old one too.
      if (id === peer.clientId && previous.branch === told.branch && !isDetached(peer.branch) && previous.lights.some((l) => l.kind === 'edit' && l.path === path && !l.commit && l.touchedAt === theirs.get(path))) told.branch = peer.branch;
      if (id === peer.clientId && (told.branch === peer.branch || isDetached(told.branch)) && !theirs.has(path)) {
        toldTrial.delete(key);
        triedAt.delete(key);
        // Taken back, landed, or committed and the worktree removed: their board looks the same, and only the first is all good news.
        if (!endsUntold(key) && told.count > 0 && told.branch === peer.branch && mine.has(path)) {
          addNotice(`trial|${key}|${++trialSeq}`, `coop: ${peer.user}'s checkout on ${peer.branch} no longer has the changes to ${safeName(path)} that yours conflicted with. That conflict is gone, unless they went to ${mainName} or are only put aside, on a branch or in a stash: then your branch meets it at the merge.`, false, { tried: { of: `${told.on}|${key}`, state: '' } });
        }
      }
    }
    forgetEnded();
  };

  const acceptPeer = (raw: Presence): void => {
    if (!raw || raw.clientId === clientId) return;
    // Never trust what comes off the wire, even from our own server.
    const update = sanitizePresenceUpdate(raw);
    const user = person(raw.user);
    if (!update || !user || typeof raw.clientId !== 'string') return;
    const peer: Presence = { ...update, branch: branchName(update.branch), ...(update.builtOn ? { builtOn: named(update.builtOn) } : {}), clientId: raw.clientId, user, online: raw.online === true, updatedAt: Number(raw.updatedAt) || 0 };
    const previous = peers.get(peer.clientId);
    peers.set(peer.clientId, peer);
    // Their own first word since they were given files to build on (one that the relay repeats has the version of the last): not built on this branch, they
    // took none (#639). On another branch by now, or with a daemon that started again and counts from 1, they may have.
    const taker = takers.get(peer.clientId);
    if (taker && previous && peer.taking !== clientId && peer.version !== previous.version) {
      takers.delete(peer.clientId);
      if (peer.version > previous.version && peer.branch === taker.branch && !buildsOn(peer).some((on) => on.clientId === clientId)) gaveAt.set(peer.clientId, taker.before);
    }
    if (previous && previous.user !== user) nameApart(previous.user);
    nameApart(user);

    // Their copy of a file this checkout changed too has moved: try the merge again, in the background.
    const theirs = new Map(peer.lights.filter((l) => l.kind === 'edit').map((l) => [l.path, l.touchedAt]));
    // What they built on landed: each of their files comes from a newer main, also one that stayed as it was (#409).
    if (previous && buildsOn(peer).length < buildsOn(previous).length) for (const path of theirs.keys()) theirVersions.delete(`${peer.clientId}|${path}`);
    if (peer.online && peer.code) {
      for (const light of own.lights) {
        if (light.kind !== 'edit' || !theirs.has(light.path)) continue;
        const before = previous?.lights.find((l) => l.kind === 'edit' && l.path === light.path)?.touchedAt;
        // At their next commit a file told as conflicting is asked for again: now, so that no edit waits for it (#409).
        const committed = previous?.commits?.[0] !== peer.commits?.[0] && toldTrial.has(`${peer.clientId}|${light.path}`);
        if (before !== theirs.get(light.path) || !previous?.code || committed) queueTrial(light.path, true);
      }
      queueMoved();
    }
    if (peer.online) {
      // Back: what changed here while they were away was not tried.
      const back = previous?.online === false;
      if (back) missed.set(peer.clientId, new Map([...theirs].map(([path, touchedAt]) => [path, { touchedAt, again: 0 }])));
      heardFrom(peer.clientId, back);
    }
    const mine = new Set(own.lights.filter((l) => l.kind === 'edit').map((l) => l.path));
    const undone = previous?.branch === peer.branch ? previous.lights.filter((l) => l.kind === 'edit' && !theirs.has(l.path)) : [];
    notices = notices.filter((n) => !undone.some((l) => n.id.startsWith(`overlap|${l.path}|${peer.clientId}|`)));
    noteTakenBack(peer, previous);

    const planText = (paths: string[]): string => {
      const shown = paths.slice(0, 6).map(safeName).join(', ') + (paths.length > 6 ? ` and ${paths.length - 6} more` : '');
      return `coop: ${fromName(peer)} plans to change ${shown}, where you have unmerged changes. Their plan: coop plan ${shellName(peer.user)}`;
    };
    // A file that left their board, by a merge, a change of plan or the end of the session, is not planned for whoever has not heard of it yet. If nobody has, it is news when it comes back.
    const onBoard = new Set(peer.lights.map((l) => l.path));
    for (const n of notices) {
      if (!n.planned || !n.id.startsWith(`intent|${peer.clientId}|`)) continue;
      const left = n.planned.filter((path) => onBoard.has(path));
      if (left.length === n.planned.length) continue;
      if (!wasTold(n)) for (const id of [n.id, ...n.planned.filter((path) => !onBoard.has(path)).map((path) => `intent|${peer.clientId}|${n.by}|${path}`)]) noticeIds.delete(id);
      Object.assign(n, { planned: left, text: planText(left) });
    }
    notices = notices.filter((n) => n.planned?.length !== 0);

    // Someone now plans to change files this checkout already has unmerged work in: say so once.
    // By file: a plan of theirs that is carried out, or grows, is not news again for the rest of it. The plan of another session there is.
    const by = peer.lights.find((l) => l.kind === 'intent')?.by;
    const about = `intent|${peer.clientId}|${by}|`;
    const planned = peer.lights.filter((l) => l.kind === 'intent' && mine.has(l.path) && !noticeIds.has(about + l.path)).map((l) => l.path);
    if (planned.length > 0) {
      for (const path of planned) noticeIds.add(about + path);
      addNotice(`${about}${planned.length}|${planned.join(',')}`, planText(planned), false, { by, planned });
    }

    noteBuilder(peer);
    // A file this branch is built on moved, or is no longer unmerged, on their side.
    if (peer.online) {
      for (const item of stack.adopted(own.branch)) {
        if (item.from !== peer.clientId) continue;
        const before = previous?.lights.find((l) => l.kind === 'edit' && l.path === item.path)?.touchedAt;
        if (!previous || before !== theirs.get(item.path)) queueAdoptedCheck(peer.clientId, item.path);
      }
    }
  };

  /**
   * Whether the branch of checkout `start` is built on that of `target`, through any number of others: the one
   * directly on top of it, or null. One that is taking files at this moment counts, except `start` from `target`:
   * of two that take from each other `answerCode` lets one through. `gave`: so does one that this checkout just gave
   * a file to, whose board may not say so yet.
   */
  const pathTo = (start: string, target: string, gave = false): Presence | null => {
    const queue = [start];
    for (const id of queue) {
      const peer = peers.get(id);
      if (!peer) continue;
      const on = buildsOn(peer).map((item) => item.clientId);
      if (peer.online && peer.taking && !(id === start && peer.taking === target)) on.push(peer.taking);
      if (on.includes(target) || (gave && Date.now() - (gaveAt.get(id) ?? 0) < GAVE_RECENTLY_MS)) return peer;
      queue.push(...on.filter((next) => !queue.includes(next)));
    }
    return null;
  };

  /** The branch git named before the relay was joined, and the commit it left main at: until the first scan ends, a tool call goes by them. */
  let startedOn = '';
  let startedAt: string | null = null;
  /** What this branch took of `path`. Before the first scan has looked, nothing if main came in since, or if git has put the file back as it was. */
  const takenAt = (path: string): Adopted[] => {
    const taken = stack.adopted(own.branch || startedOn).filter((item) => item.path === path);
    if (own.branch || !taken.length) return taken;
    const disk = readOwn(path);
    const now = 'text' in disk && disk.text !== null ? textHash(disk.text) : null;
    return taken.filter((item) => item.fork === startedAt && [item, ...item.before].every(({ was }) => was !== now));
  };

  /** Whose versions of `path` this checkout's copy contains, the one it was taken from first, with each version. */
  const within = (path: string): { clientId: string; hash: string }[] => {
    const [item, ...beside] = takenAt(path);
    if (!item) return [];
    const found = [{ clientId: item.from, hash: item.hash }];
    for (const hash of [...item.under].reverse()) {
      const above = peers.get(found.at(-1)?.clientId ?? '');
      const next = above && buildsOn(above).find((on) => on.files.some((file) => file.path === path));
      if (!next || next.clientId === clientId) break;
      found.push({ clientId: next.clientId, hash });
    }
    return [...found, ...beside.map(({ from, hash }) => ({ clientId: from, hash }))];
  };

  /** Their board says their branch is built on files of this checkout: remember which versions, and say it here once. */
  const noteBuilder = (peer: Presence): void => {
    const mine = buildsOn(peer).find((on) => on.clientId === clientId);
    if (!mine || !own.branch) return;
    const had = new Set(stack.builders(own.branch).flatMap((item) => (item.to === peer.clientId && item.branch === peer.branch ? item.path : [])));
    let news = stack.confirm(own.branch, peer.clientId, mine.files, peer.branch);
    // Confirmed in an earlier run of the daemon does not mean that an agent heard it: the first time in this run, all of it is said.
    const told = `builder|${peer.clientId}`;
    if (!noticeIds.has(told)) news = stack.builders(own.branch).filter((item) => item.to === peer.clientId && mine.files.some((file) => file.path === item.path)).map((item) => item.path);
    const user = fromName(peer);
    const order = stack.adopted(own.branch).length ? `merged before ${user}'s, and after the one it is built on` : `merged before ${user}'s`;
    // That they took a newer version of a file is no news while what was said of it still stands.
    if (notices.some((n) => n.again?.topic === told && n.again.state === order && isCurrent(n))) news = news.filter((path) => !had.has(path));
    if (news.length === 0) return;
    noticeIds.add(told);
    const shown = news.slice(0, 4).map(safeName).join(', ') + (news.length > 4 ? ` and ${news.length - 4} more` : '');
    addNotice(
      `builder|${peer.clientId}|${news.join(',')}`,
      `coop: ${user} now builds on your unmerged version of ${shown}: their branch contains that code of yours, with their changes on top. ` +
        `Keep working as you were; edits you make there are tried against their version, and their agent is told when yours moves. ` +
        `Your branch is ${order} (then they run coop restack); say so in your final answer. ` +
        `That is about ${user} only: a stop about another teammate's work still counts, and you can still build on another teammate.`,
      false,
      { again: { topic: told, state: order, text: `coop: ${user} now builds on your unmerged version of ${shown} too.` } },
    );
  };

  const acceptPlan = (raw: PeerPlan): void => {
    if (!raw || raw.clientId === clientId || typeof raw.clientId !== 'string') return;
    const update = sanitizePlanUpdate(raw);
    const user = person(raw.user);
    if (!update || !user) return;
    if (!update.title && !update.text) plans.delete(raw.clientId);
    else plans.set(raw.clientId, { ...update, clientId: raw.clientId, user, updatedAt: Number(raw.updatedAt) || 0 });
  };

  const acceptNote = (raw: Note): void => {
    if (!raw || typeof raw.id !== 'string') return;
    if (noteIds.has(raw.id)) {
      // Told while the link was down, so the relay does not know.
      if (!inbox.some((n) => n.id === raw.id)) relay?.send({ t: 'ack', ids: [raw.id] });
      return;
    }
    noteIds.add(raw.id);
    const note: Note = {
      id: raw.id,
      from: person(raw.from) || 'someone',
      fromClientId: String(raw.fromClientId ?? ''),
      to: person(raw.to) || '@all',
      about: cleanText(raw.about, LIMITS.maxPathLength),
      text: cleanText(raw.text, LIMITS.maxNoteLength),
      at: Number(raw.at) || serverNow(),
    };
    inbox.push(note);
    noteHistory.push({ ...note, shown: false });
    if (noteHistory.length > NOTE_HISTORY) noteHistory.shift();
  };

  const acceptDecision = (raw: Decision): void => {
    const fields = sanitizeDecisionFields(raw);
    if (!fields) return;
    decisions.set(fields.id, { ...fields, author: person(raw.author) || 'someone', authorClientId: String(raw.authorClientId ?? ''), at: Number(raw.at) || serverNow() });
  };

  const onRelayMessage = (message: ServerMessage): void => {
    switch (message.t) {
      case 'decision':
        acceptDecision(message.decision);
        break;
      case 'undecided':
        decisions.delete(String(message.id));
        break;
      case 'decided':
        awaitingDecided.get(message.id)?.(message.error === 'duplicate decision id' ? '' : cleanText(message.error, 300));
        break;
      case 'code-request': {
        const request = sanitizeCodeRequest(message);
        if (request && typeof message.from === 'string') {
          const { from, user } = message;
          const bytes = largest(request.path);
          const theirs = answersTo.get(from) ?? byTurns(0);
          answersTo.set(from, theirs);
          void theirs(bytes, () => answerInTurn(bytes, () => answerCode(from, person(user) || 'someone', request))).catch((error) => log(`code request failed: ${String(error)}`));
        }
        break;
      }
      case 'code-reply': {
        const answer = sanitizeCodeReply(message);
        const waiting = answer ? awaitingCode.get(answer.id) : undefined;
        // Only the checkout that was asked may answer.
        // Why not, in their words; what the relay refuses comes without a name.
        if (answer && waiting && waiting.from === message.from) waiting.done(answer.ok || !message.user ? answer : { ...answer, error: `${person(message.user)}'s checkout says ${quoted(answer.error)}` });
        // Too late for whoever asked, but they answer again.
        if (answer && (!waiting || waiting.late)) heardFrom(message.from);
        break;
      }
      case 'welcome': {
        // Digits and dots only: agents read `coop status`, and a relay's own words must not reach it.
        relayVersion = typeof message.build === 'string' ? /^\d{1,5}\.\d{1,5}\.\d{1,5}(?=\+|$)/.exec(message.build)?.[0] ?? null : null;
        knownAs = person(message.user);
        decisions.clear();
        for (const decision of message.decisions ?? []) acceptDecision(decision);
        // It includes the message's own delay: a shift of that size would make every shared file look changed to teammates.
        const offset = (Number(message.now) || Date.now()) - Date.now();
        if (Math.abs(offset - clockOffset) > 1_000) clockOffset = offset;
        peers.clear();
        plans.clear();
        for (const peer of message.peers ?? []) acceptPeer(peer);
        for (const plan of message.plans ?? []) acceptPlan(plan);
        for (const note of message.notes ?? []) acceptNote(note);
        lastPublished = '';
        lastPlanPublished = '';
        publishPlan();
        void rescan();
        loadGraph();
        break;
      }
      case 'presence':
        if (message.without) {
          const known = peers.get(message.peer?.clientId);
          if (!known || !Array.isArray(message.without) || !Array.isArray(message.peer.lights)) break;
          const lights = new Map(known.lights.map((light) => [light.nodeId, light]));
          for (const id of message.without) lights.delete(id);
          for (const light of message.peer.lights) lights.set(light?.nodeId, light);
          acceptPeer({ ...message.peer, lights: [...lights.values()] });
        } else acceptPeer(message.peer);
        break;
      case 'gone': {
        const left = peers.get(message.clientId);
        peers.delete(message.clientId);
        if (left) nameApart(left.user);
        plans.delete(message.clientId);
        missed.delete(message.clientId);
        break;
      }
      case 'plan':
        acceptPlan(message.sameText ? { ...message.plan, text: plans.get(message.plan?.clientId)?.text ?? '' } : message.plan);
        break;
      case 'note':
        acceptNote(message.note);
        break;
      case 'sent':
        awaitingSent.get(message.id)?.({ ok: !message.error, online: message.online, error: cleanText(message.error, 300) });
        break;
      case 'overlap': {
        const user = fromName(peers.get(message.clientId) ?? { user: person(message.user) || 'another developer' });
        const path = cleanText(message.path, LIMITS.maxPathLength);
        // Teammates never see more of this checkout than its own lights: a file that is not among them was reverted, or has landed, since. Before the first scan that is not known.
        if (own.branch && !own.lights.some((light) => light.path === path)) break;
        // Several edits of one file are one piece of news, until it was dropped with the change it was about.
        const about = `overlap|${path}|${message.clientId}|`;
        // Their version can be had, whether this checkout shares its own or not: the trial merge says it, if it is so.
        if (peers.get(message.clientId)?.code && !secretFile(path)) break;
        if (notices.some((n) => n.id.startsWith(about) && isCurrent(n))) break;
        addNotice(
          `${about}${++trialSeq}`,
          `coop: ${user}'s agent was told you are changing ${safeName(path)} and is editing it anyway. ` +
            `It may conflict there at merge time; tell your user if it matters.`,
          true,
        );
        break;
      }
      case 'error':
        break;
    }
  };

  // ---- decisions ----------------------------------------------------------------------------

  /** The ids of notes and decisions that the relay did not answer about, by what they say: see NO_ANSWER. shortcut: lost with this daemon, keep them in memory.json when that is met. */
  const unsureIds = new Map<string, string>();

  /** Ask the relay for a change to the decisions and wait for its answer. */
  const askRelay = (id: string, message: Parameters<Relay['send']>[0]): Promise<string | undefined> => {
    if (!relay?.connected) return Promise.resolve('not connected to the relay');
    return new Promise((resolve) => {
      const done = (error?: string) => {
        clearTimeout(timer);
        awaitingDecided.delete(id);
        resolve(error);
      };
      const timer = setTimeout(() => done(NO_ANSWER), SEND_TIMEOUT_MS);
      awaitingDecided.set(id, done);
      if (!relay?.send(message)) done('not connected to the relay');
    });
  };

  /**
   * Turn what was typed (a path, `path#Symbol`, a declaration's name) into a
   * node id that exists in this checkout, so a typo is not recorded as memory.
   */
  const resolveNode = async (query: string): Promise<{ node?: string; error?: string }> => {
    const q = query.trim().replace(/^\.\//, '');
    if (!q) return { error: 'name a file or a declaration' };
    const matches = code?.code.find(q, 6) ?? [];
    if (matches.length === 1 && matches[0]) return { node: matches[0] };
    if (matches.length > 1) return { error: `"${q}" names several declarations (${matches.join(', ')}): use path#Symbol` };
    const files = await knownFiles(repo.root);
    const { path, symbol } = splitNodeId(q);
    const file = files.includes(path) ? path : files.filter((f) => f.endsWith(`/${path}`));
    if (typeof file !== 'string' && file.length !== 1) {
      return { error: file.length ? `"${path}" matches several files: give more of the path` : `no file or declaration called "${q}" in this repository` };
    }
    const resolved = typeof file === 'string' ? file : (file[0] as string);
    // A declaration that the graph could have found but did not: refuse rather than attach memory to nothing.
    if (symbol && code?.isSupported(resolved)) return { error: `${resolved} declares nothing called "${symbol}"` };
    return { node: nodeId(resolved, symbol) };
  };

  /** Why a text cannot be sent: past the limit the relay would cut it, and nobody would know. */
  const tooLong = (value: string, max: number): string | undefined => {
    const { length } = cleanText(value, Infinity);
    return length > max ? `the text is ${length} characters, the most is ${max}: shorten it` : undefined;
  };

  const recordDecision = async (query: string, text: string): Promise<DecideResult> => {
    const long = tooLong(text, LIMITS.maxDecisionLength);
    if (long) return { ok: false, error: long };
    const body = withoutSecret(text).trim();
    if (!body) return { ok: false, error: 'say what was decided' };
    const { node, error } = await resolveNode(query);
    if (!node) return { ok: false, error };
    const said = JSON.stringify([node, body]);
    const id = unsureIds.get(said) ?? randomBytes(9).toString('hex');
    const failed = await askRelay(id, { t: 'decide', id, node, text: body, commit: (await headCommit(repo.root)) ?? '' });
    if (failed === NO_ANSWER) unsureIds.set(said, id);
    if (failed) return { ok: false, error: failed };
    unsureIds.delete(said);
    // Whoever is working here took part in it: it is news only to later sessions and to others.
    for (const s of sessions.values()) for (const one of [s, ...(s.subagents?.values() ?? [])]) one.seen.add(`decision|${id}`);
    // Whether the two agree is not for co-op to say: that there is another one is.
    const { path, symbol } = splitNodeId(node);
    const heard = new Set(['decision-rule', ...[...sessions.values()].flatMap((s) => [...s.seen]), `decision|${id}`]);
    const told = { ...newSessionState(), seen: new Set(heard) };
    const before = noteDecisions(told, await decisionHits(told, path, symbol ? [symbol] : null, false, sleep(TRIAL_WAIT_MS)), serverNow());
    for (const seen of told.seen) if (!heard.has(seen)) for (const s of sessions.values()) s.seen.add(seen);
    return { ok: true, node, id, ...(before ? { before } : {}) };
  };

  const forgetDecision = async (prefix: string): Promise<DecideResult> => {
    const matches = [...decisions.keys()].filter((id) => prefix.length >= 4 && id.startsWith(prefix));
    if (matches.length !== 1 || !matches[0]) return { ok: false, error: matches.length ? 'that id matches several decisions: give more of it' : 'no decision with that id' };
    const id = matches[0];
    // Read it before asking: the relay's broadcast removes it from the cache before its answer arrives.
    const node = decisions.get(id)?.node;
    const failed = await askRelay(id, { t: 'undecide', id });
    return failed ? { ok: false, error: failed } : { ok: true, id, node };
  };

  /** What this checkout can tell about a decision's age: commits to its file since, and whether its declaration is still there. */
  const listed = async (decision: Decision): Promise<ListedDecision> => {
    const { path, symbol } = splitNodeId(decision.node);
    const key = `${decision.id}|${head ?? ''}`;
    let changes = changesSince.get(key);
    if (changes === undefined) {
      changes = await commitsSince(repo.root, decision.commit, decision.at, path);
      if (changesSince.size > 2000) changesSince.clear();
      changesSince.set(key, changes);
    }
    let gone = false;
    if (symbol && code?.isSupported(path)) {
      code.refresh(path);
      gone = code.code.file(path) !== null && code.code.symbol(decision.node) === null;
    }
    return { ...decision, changes, gone, noFile: !existsSync(join(repo.root, path)) };
  };

  /**
   * Decisions that bear on `path` (on `targets` when they are known), and, when
   * `withNeighbours`, on what those declarations use or are used by. Decisions
   * this session has seen, and stale ones, are left out. One whose age git has not told by the `deadline` is told without it.
   */
  const decisionHits = async (s: SessionState, path: string, targets: string[] | null, withNeighbours: boolean, deadline: Promise<void>): Promise<DecisionHit[]> => {
    if (decisions.size === 0) return [];
    const relations = withNeighbours ? (code?.relations(path, targets) ?? []) : [];
    const candidates: Omit<DecisionHit, 'changes'>[] = [];
    for (const decision of decisions.values()) {
      if (s.seen.has(`decision|${decision.id}`)) continue;
      const at = splitNodeId(decision.node);
      if (at.path === path && (!at.symbol || !targets?.length || targets.some((target) => symbolsOverlap(target, at.symbol)))) {
        candidates.push({ decision, relation: 'same', mine: '' });
      } else if (at.symbol) {
        const root = nodeId(at.path, rootSymbol(at.symbol));
        const uses = relations.find((r) => r.uses.has(decision.node) || r.uses.has(root));
        const usedBy = uses ? undefined : relations.find((r) => r.usedBy.has(decision.node) || r.usedBy.has(root));
        if (uses) candidates.push({ decision, relation: 'uses', mine: uses.symbol });
        else if (usedBy) candidates.push({ decision, relation: 'usedBy', mine: usedBy.symbol });
      }
    }
    if (candidates.length === 0) return [];
    // A commit made a moment ago must count: do not wait for the next scan to learn where HEAD is.
    head = (await Promise.race([headCommit(repo.root), deadline])) ?? head;
    // What is about this very code first, then the newest.
    candidates.sort((a, b) => Number(b.relation === 'same') - Number(a.relation === 'same') || b.decision.at - a.decision.at);
    const hits: DecisionHit[] = [];
    let late = false;
    void deadline.then(() => (late = true));
    // Those that no longer count are never told: they would hide the ones after them for good.
    for (let i = 0; i < candidates.length && hits.length < MAX_DECISIONS_CHECKED && !late; i += MAX_DECISIONS_CHECKED) {
      const some = await Promise.all(candidates.slice(i, i + MAX_DECISIONS_CHECKED).map(async (candidate) => {
        const { changes, gone } = (await Promise.race([listed(candidate.decision), deadline])) ?? { changes: null, gone: false };
        return gone || (changes ?? 0) >= STALE_AFTER_COMMITS ? [] : [{ ...candidate, changes }];
      }));
      hits.push(...some.flat());
    }
    return hits;
  };

  const decisionsReport = async (query: string): Promise<DecisionsReport> => {
    const report: DecisionsReport = { ...link(), now: serverNow(), node: null, decisions: [], more: 0 };
    head = await headCommit(repo.root);
    let chosen = [...decisions.values()];
    if (query.trim()) {
      const { node: here, error } = await resolveNode(query);
      // It may be about a file that only a teammate has, or that is here no more.
      const node = here ?? chosen.flatMap((d) => [d.node, splitNodeId(d.node).path]).find((known) => known === query.trim());
      if (!node) return { ...report, error };
      report.node = node;
      const { path, symbol } = splitNodeId(node);
      chosen = chosen.filter((d) => {
        const at = splitNodeId(d.node);
        return at.path === path && (!symbol || !at.symbol || symbolsOverlap(symbol, at.symbol));
      });
    }
    chosen.sort((a, b) => b.at - a.at);
    for (const decision of chosen.splice(0, 200)) report.decisions.push(await listed(decision));
    report.more = chosen.length;
    return report;
  };

  const sendNote = (to: string, text: string, about: string): Promise<SendResult> => {
    const long = tooLong(text, LIMITS.maxNoteLength);
    if (long) return Promise.resolve({ ok: false, online: 0, error: long });
    if (!relay?.connected) return Promise.resolve({ ok: false, online: 0, error: 'not connected to the relay' });
    const said = JSON.stringify([to, about, text]);
    const id = unsureIds.get(said) ?? randomBytes(9).toString('hex');
    return new Promise((resolve) => {
      const done = (result: SendResult) => {
        clearTimeout(timer);
        awaitingSent.delete(id);
        // The relay has it from before, and does not say again who is there.
        if (result.error === 'duplicate note id') result = { ok: true, online: (to === '@all' ? [...peers.values()] : called(to)).filter((peer) => peer.online).length };
        if (result.error === NO_ANSWER) unsureIds.set(said, id);
        else if (result.ok) unsureIds.delete(said);
        resolve(result);
      };
      const timer = setTimeout(() => done({ ok: false, online: 0, error: NO_ANSWER }), SEND_TIMEOUT_MS);
      awaitingSent.set(id, done);
      if (!relay?.send({ t: 'note', id, to: asSent(to), about, text: withoutSecret(text) })) done({ ok: false, online: 0, error: 'not connected to the relay' });
    });
  };

  // ---- hooks ---------------------------------------------------------------------------------

  /** Of a notice that a file does not merge: `clientId|path`. */
  const trialKey = (n: Notice): string | null => (n.hold && n.id.startsWith('trial|') ? n.id.slice('trial|'.length, n.id.lastIndexOf('|')) : null);

  const trialOf = (n: Notice): { peer: Presence | undefined; path: string } => {
    const [id = '', ...path] = trialKey(n)?.split('|') ?? [];
    return { peer: peers.get(id), path: path.join('|') };
  };

  /** A notice ages out, except that a file does not merge: that is news to a later session for as long as it holds (#6), and no longer (#218). */
  const isCurrent = (n: Notice): boolean => {
    const key = trialKey(n);
    if (key === null) return n.at >= Date.now() - NOTICE_TTL_MS;
    const changedIn = (lights: Light[] = []) => lights.some((l) => l.kind === 'edit' && key.endsWith(`|${l.path}`));
    const [told, peer] = [toldTrial.get(key), peers.get(key.slice(0, key.indexOf('|')))];
    // Kept for when they are back. Asked at every hook, and those of worktrees long gone add up: no file is read for them.
    if (!peer) return false;
    const on = branchOnDisk(repo.gitDir);
    // Without their version nothing can be tried again, and on another branch nothing was yet (#338): what was found holds for the file as it was then.
    if (told?.text && (!(peer.online && peer.code) || told.on !== on)) {
      if (textOf(readOwn(key.slice(key.indexOf('|') + 1))) !== told.text) return false;
      told.on = on;
    }
    // The edit it is about can be newer than the last look at the working tree.
    return told !== undefined && changedIn(peer.lights) && (n.at >= scannedAt || changedIn(own.lights));
  };

  /** Whether the teammate's branch that took this is still built on it. On another branch now, their board says nothing of that one: then it is. */
  const buildsHere = ({ to, branch }: Served): boolean => {
    const peer = peers.get(to);
    return !peer || peer.branch !== branch || buildsOn(peer).some((on) => on.clientId === clientId);
  };

  /** News of a file taken from a teammate counts while this branch is built on it: a restack, a merge of main, a drop or a stash ends that. That theirs is built on this one, while it is. */
  const isBuiltOn = (n: Notice): boolean =>
    n.id.startsWith('builder|')
      ? stack.builders(own.branch).some((item) => n.id.startsWith(`builder|${item.to}|`) && buildsHere(item))
      : n.id.startsWith('behind|') ? n.id.startsWith(behindId()) : !n.id.startsWith('taken|') || stack.adopted(own.branch).some((item) => n.id.startsWith(`taken|${item.from}|${item.path}|`));

  /** That this branch has to merge main is so until it does. */
  const behindId = (): string => `behind|${own.branch}|${ownFork}`;

  const isNews = (s: LocalSession, n: Notice): boolean => !s.seen.has(`notice|${n.id}`) && !(n.tried?.state && s.heard?.get(n.tried.of) === n.tried.state) && n.by !== planner(s.id);

  /** The `clientId|path` of each conflict that a session was told of here, also one that has ended since: it may be resumed. */
  const heardOf = new Set<string>();
  const markHeard = (s: LocalSession, some: Notice[]): void => {
    for (const n of some) {
      s.seen.add(`notice|${n.id}`);
      if (n.id.startsWith('trial|')) heardOf.add(n.id.slice('trial|'.length, n.id.lastIndexOf('|')));
      if (n.tried) (s.heard ??= new Map()).set(n.tried.of, n.tried.state);
    }
  };

  /** The conflict on `clientId|path` ended. Whether word of it still waited for its first session: then it goes, and that it ended is no news. */
  const endsUntold = (key: string): boolean => {
    const about = (n: Notice) => n.id.startsWith(`trial|${key}|`);
    if (heardOf.has(key) || !notices.some(about)) return false;
    notices = notices.filter((n) => !about(n));
    return true;
  };

  /** Of a notice that a conflict ended: its `clientId|path`. */
  const endedKey = (n: Notice): string | null => {
    const key = n.hold || !n.id.startsWith('trial|') ? null : n.id.slice('trial|'.length, n.id.lastIndexOf('|'));
    return key && !toldTrial.has(key) ? key : null;
  };

  /** Whether a conflict on lines that both wrote, or about a file deleted here, is for that teammate to solve at this moment: at work, and with a copy of the file that can be built on this one. */
  const isTheirs = (n: Notice): boolean => {
    const { peer, path } = trialOf(n);
    if (!n.goOn || !peer || !isCurrent(n) || !isAtWork(peer) || buildsOn(peer).some((on) => on.files.some((file) => file.path === path))) return false;
    // With another conflict between the two, this one can be told to build on them for that: not both at once.
    return toldTrial.get(trialKey(n) as string)?.whole !== 'deleted-here' || ![...toldTrial].some(([key, { whole }]) => key.startsWith(`${peer.clientId}|`) && whole !== 'deleted-here');
  };

  /** The notices a session has yet to hear. That a conflict ended is news only to one that can have heard of it. */
  const unheardBy = (s: LocalSession): Notice[] => {
    return notices.filter((n) => isNews(s, n) && isCurrent(n) && isBuiltOn(n) && !(n.at < s.began && endedKey(n)));
  };

  /** When `path` was last written here or moved to its place, whatever its date says; of one that is not here, when something last came into its folder or left it. */
  const onDiskSince = (path: string): number => {
    try {
      return statSync(join(repo.root, path), { throwIfNoEntry: false })?.ctimeMs ?? (path === '.' ? 0 : onDiskSince(dirname(path)));
    } catch {
      return 0;
    }
  };

  /** The files with changes of teammates that were written or deleted here since `at`. Asked after every command, and most only read: the disk is asked, and not git. */
  const changedSince = (at: number): string[] =>
    [...new Set([...peers.values()].flatMap((peer) => (peer.online ? peer.lights.flatMap((light) => (light.kind === 'edit' ? light.path : [])) : [])))].filter((path) => onDiskSince(path) >= at);

  /** Looks at the working tree again when there is word of a conflict or of a file taken to tell: a switch of branch, a reset or the command that just ran can have ended it. `always`: also when there is none, for what comes next. `wrote`: files that the command may have changed, which the look tells. */
  const scanBeforeNews = async (s: LocalSession, always = false, wrote: string[] = []): Promise<void> => {
    if (!always && !wrote.length && !unheardBy(s).some((n) => /^(trial|overlap|taken|behind)\|/.test(n.id))) return;
    // That a file merges again is tried too: the same command can have ended that.
    const tried = () => {
      const changed = own.lights.flatMap(({ kind, path }) => (kind === 'edit' && wrote.includes(path) ? path : []));
      // More than these are a formatter's or a switch of branch: tried together, a moment later, they cost less.
      return new Set([...unheardBy(s).flatMap((n) => /^trial\|[^|]*\|(.*)\|/.exec(n.id)?.[1] ?? []), ...(changed.length > MAX_STOP_TRIALS ? [] : changed)]);
    };
    await Promise.race([rescan().then(() => Promise.all([...tried()].map((path) => trialsFor(path)))), sleep(TRIAL_WAIT_MS)]);
  };

  /**
   * Everything waiting for an agent in this checkout: notices from other
   * checkouts (once per session) and teammates' notes (once, then acknowledged
   * so the relay stops redelivering them). `edited`: the files the call it goes with changed. `visiting`: see HookInput.
   * `ending`: the turn ends, and nothing is left to a teammate any more.
   */
  const takeMail = (s: LocalSession, edited: string[] = [], visiting = false, ending = false): string[] => {
    notices = notices.filter((n) => {
      const key = trialKey(n);
      if (isCurrent(n)) return true;
      if (key === null || !toldTrial.has(key)) return false;
      // One that was told waits for later sessions, should the file be changed on both sides again (a rebase takes it off the board for a moment).
      if (wasTold(n)) return true;
      // Nobody heard of this one: the same conflict, when it comes back, is news.
      toldTrial.delete(key);
      triedAt.delete(key);
      return false;
    });
    // That one ended is not so of a file that main moved to where they go on with it: `noteAway` tells of that. While git is asked, it waits.
    notices = notices.filter((n) => {
      const [id = '', ...path] = endedKey(n)?.split('|') ?? [];
      const peer = peers.get(id);
      return !peer || !changesMoved(peer, path.join('|'));
    });
    const unheard = unheardBy(s).filter((n) => mainMoved.now || !endedKey(n));
    // Several files of one teammate's that moved on after they were taken are one piece of news.
    const fresh = unheard.flatMap((n): (Notice & { files?: number })[] => {
      const all = unheard.flatMap(({ moved }) => (moved && moved.peerId === n.moved?.peerId ? moved : []));
      if (all.length < 2) return [n];
      if (n.moved !== all[0]) return [];
      return [{ ...n, id: `taken|${n.moved?.peerId}`, text: noteMoved(fromName(peers.get(n.moved?.peerId ?? '') ?? { user: 'a teammate' }), all), files: all.length }];
    });
    const newest = (kind: string) => fresh.filter((n) => n.id.startsWith(`${kind}|`)).slice(-MAX_SAME_NEWS);
    const plans = newest('intent');
    const one = new Set([...plans, ...newest('overlap')]);
    const older = new Set(fresh.filter((n) => /^(intent|overlap)\|/.test(n.id) && !one.has(n)));
    // Each line of a plan names the command that shows all of it.
    const untold = new Set([...older].filter((n) => n.id.startsWith('intent|')).map((n) => n.id.split('|')[1]));
    for (const n of plans) untold.delete(n.id.split('|')[1]);
    const goingOn = [...older].filter((n) => n.id.startsWith('overlap|')).length;
    // A formatter run over hundreds of files is news of each of them.
    const aboutFiles = fresh.filter((n) => /^(trial|untried|taken)\|/.test(n.id)).sort((a, b) => Number(a.main ?? false) - Number(b.main ?? false));
    const ownEdit = (n: Notice) => edited.some((path) => `${n.id}|`.includes(`|${path}|`));
    const recent = (s.filesTold ?? []).filter((at) => at > Date.now() - FILES_TOLD_MS);
    const others = aboutFiles.filter((n) => !ownEdit(n)).slice(0, Math.max(0, MAX_FILES_TOLD - recent.length));
    s.filesTold = [...recent, ...others.map(() => Date.now())];
    const inFull = [...aboutFiles.filter(ownEdit).slice(0, MAX_FILES_TOLD), ...others];
    const counted = new Set(aboutFiles.filter((n) => !inFull.includes(n)));
    // Two plans from one checkout can make the same sentence.
    const lines = [...new Set(fresh
      .filter((n) => !counted.has(n) && !older.has(n))
      .map((n) => {
        const { text, again } = n;
        const goOn = !ending && isTheirs(n) ? n.goOn : undefined;
        if (goOn) (s.left ??= new Set()).add(trialKey(n) as string);
        else s.left?.delete(trialKey(n) ?? '');
        if (!again) return goOn ?? text;
        // It is to undo that change for a third one: not to leave it as well.
        if (goOn && notices.some((other) => other.again && trialOf(other).path === trialOf(n).path && isCurrent(other) && !isTheirs(other))) return again.text;
        const state = goOn ? 'left' : again.state;
        if (s.toldLast?.get(again.topic) === state) return again.text;
        (s.toldLast ??= new Map()).set(again.topic, state);
        return goOn ?? text;
      }))];
    // After `left`, which is saved with it.
    markHeard(s, unheard);
    // Several that say in full how to build one file on a teammate: one of them can be followed (#469). What is deleted here can be built on all.
    const ways = fresh.flatMap((n) => {
      const id = n.id.split('|')[1] ?? '';
      const [path, peer] = [trialKey(n)?.slice(id.length + 1), peers.get(id)];
      return path && peer && lines.includes(n.text) && n.text.includes('coop adopt') && existsSync(join(repo.root, path)) ? [{ path, peer, adoptable: canAdoptFrom(peer, path) }] : [];
    });
    for (const { path, peer, adoptable } of followable(ways, (way) => way.path, new Map())) {
      if (adoptable && ways.some((way) => way.path === path && way.peer !== peer)) lines.push(`coop: ${safeName(path)} can be built on one teammate only: of the \`coop adopt\` commands for it, run at most the one for ${fromName(peer)}.`);
    }
    // The end of a turn is where it acts on that: there it is said again.
    let ruled = !ending && s.seen.has('trial-rule');
    for (const [i, line] of lines.entries()) {
      if (line.includes(LEAVE_LINES)) {
        ruled = false;
        s.seen.delete('trial-rule');
      }
      if (!line.includes(TRIAL_RULE)) continue;
      if (ruled) lines[i] = line.replace(TRIAL_RULE, '');
      ruled = true;
      s.seen.add('trial-rule');
    }
    lines.unshift(...new Set(fresh.flatMap(({ first }) => first ?? [])));
    for (const id of new Set([...counted].map((n) => n.id.split('|')[1] ?? ''))) {
      const theirs = [...counted].filter((n) => n.id.split('|')[1] === id);
      lines.push(noteMoreFiles(fromName(peers.get(id) ?? { user: 'a teammate' }), {
        conflicts: theirs.flatMap((n) => trialKey(n)?.slice(id.length + 1) ?? []),
        unsure: theirs.filter((n) => n.text.includes(UNLESS_CARRIED)).length,
        merged: theirs.filter((n) => n.id.startsWith('trial|') && !n.hold).length,
        untried: theirs.filter((n) => n.id.startsWith('untried|')).length,
        taken: theirs.filter((n) => n.id.startsWith('taken|')).reduce((sum, n) => sum + (n.files ?? 1), 0),
      }));
    }
    if (untold.size) lines.push(`coop: ${untold.size} more teammate${untold.size === 1 ? ' plans' : 's plan'} to change files where you have unmerged changes: coop who`);
    if (goingOn) lines.push(`coop: teammates' agents go on with ${goingOn} more edit${goingOn === 1 ? '' : 's'} of files you are changing: coop who`);

    // Teammates' notes are given once: to the session, which outlives its subagents and answers to the user, and to one that works here.
    if (inbox.length > 0 && !s.isSubagent && !visiting) {
      const now = serverNow();
      const given = (s.notesTold ?? []).filter((at) => at > Date.now() - FILES_TOLD_MS);
      const room = Math.min(MAX_NOTES_SHOWN, MAX_NOTES_TOLD - given.length);
      s.notesTold = [...given, ...inbox.slice(0, room).map(() => Date.now())];
      lines.push(describeNotes(inbox, now, room));
      // The relay takes 200 at a time.
      for (let i = 0; i < inbox.length; i += 200) relay?.send({ t: 'ack', ids: inbox.slice(i, i + 200).map((note) => note.id) });
      for (const note of inbox) {
        const kept = noteHistory.find((n) => n.id === note.id);
        if (kept) kept.shown = true;
      }
      inbox = [];
    }
    return lines;
  };

  /**
   * Who else is here, once per session: at a prompt when someone is known then, else at the
   * first tool call (`last`), where a session that started with its daemon has the board.
   * At a later prompt, only who was given another task since: it may be the one of this prompt. An older checkout sends each "yes" as one.
   */
  const takeTeam = (s: LocalSession, last = false): string | undefined => {
    const again = s.seen.has('team');
    // Before the first scan, what this branch changed is not known yet.
    if ((again && last) || (!last && !own.branch)) return undefined;
    // Hashed, for it is saved.
    const known = (peer: Presence) => tasksOf(peer).map((task) => `known|${peer.clientId}|${digest(task).slice(0, 12)}`);
    const there = unmerged().filter((peer) => !again || (peer.keepsTask && known(peer).some((key) => !s.seen.has(key)) && !s.seen.has(`task|${peer.clientId}|${tasksOf(peer)}`)));
    for (const key of there.flatMap(known)) s.seen.add(key);
    const mine = new Set(own.lights.filter((l) => l.kind === 'edit').map((l) => l.path));
    const note = noteTeam(s, there, (light) => mine.has(light.path) && !isHere(light), new Set(unheardBy(s).map(trialKey)));
    if (note || last) s.seen.add('team');
    return note;
  };

  /** What `s` has yet to hear comes in full at its next call, and what it was told to leave to a teammate at the end of its turn. What is only between main and them is theirs. */
  const stillStands = (s: LocalSession): string | undefined => {
    const later = new Set([...unheardBy(s).map(trialKey), ...(s.left ?? [])]);
    const sides = [...peers.values()].map((peer) => ({
      user: fromName(peer),
      clash: [...toldTrial].flatMap(([key, { ours }]) => (key.startsWith(`${peer.clientId}|`) && ours !== 0 && !later.has(key) && isCurrent({ id: `trial|${key}|`, text: '', at: 0, hold: true }) ? key.slice(peer.clientId.length + 1) : [])),
      blind: peer.code ? [] : peer.lights.flatMap(({ kind, path }) => (kind === 'edit' && s.seen.has(`gate|${path}|${peer.clientId}`) && !s.pendingAck.has(`${path}|${peer.clientId}`) && own.lights.some((light) => light.kind === 'edit' && light.path === path) ? path : [])),
    }));
    return noteStanding(sides, [...new Set(stack.adopted(own.branch).map((item) => fromName(peers.get(item.from) ?? item)))]);
  };

  /** Why the relay link is down, when one is configured and the reason is known. */
  const relayProblem = (): string | null => {
    if (!config?.server || relay?.connected) return null;
    if (config.serverProblem) return config.serverProblem;
    return relay ? relay.problem : joined && !key ? 'git names no origin and no commit here: the repository has none yet, or git refuses this folder, and then `git status` says why' : null;
  };

  /** When the configuration had been read and the link to the relay began to open; 0 until then. */
  let joinedAt = 0;
  /**
   * The call that started this daemon comes before the relay's board, and would find nobody on it (#201). It waits
   * for the configuration, and then while the link is opening, `forMs` at most: a later call finds that over and never waits.
   * So does the first after a sleep, when the link is opened again. One that was lost has a problem by then, and nobody waits for it.
   */
  const firstBoard = async (forMs: number, mostMs = Number.POSITIVE_INFINITY): Promise<void> => {
    const until = Date.now() + mostMs;
    const opening = () => !joinedAt || (Date.now() < joinedAt + forMs && config?.server && !relay?.connected && !relayProblem());
    while (Date.now() < until && opening()) await sleep(10);
  };

  /**
   * What an edit uses is known once that code is read. Soon after the daemon started the edit waits for it, where there is
   * a change of a teammate or a decision to tell. Later only the files that count are read for it, before the rest.
   */
  const readFirst = async (paths: string[], until: number): Promise<void> => {
    const changed = [...peers.values()].flatMap((peer) => peer.lights.flatMap((light) => (light.kind === 'edit' ? light.path : [])));
    const others = [...changed, ...[...decisions.values()].map((decision) => splitNodeId(decision.node).path)];
    if (!others.length || code?.complete) return;
    const soon = Math.min(until, graphUntil);
    while (graphLoading && Date.now() < soon) await sleep(10);
    await code?.readFirst(paths, others, until);
    // In these a name can be in any file.
    while (code && !code.complete && paths.some((path) => /\.(java|cs|rs)$/.test(path)) && Date.now() < soon) await sleep(10);
  };

  /** Adds, once per session, what Claude Code shows to the person and not to the agent: without it, co-op not connected looks like co-op with nothing to say, and a setting that does not count like one that does. */
  const tellPerson = (s: LocalSession, output: object | null, fork?: string | null): object | null => {
    const problem = relayProblem();
    const said: string[] = [];
    const tell = (key: string, line: string) => void (s.seen.has(key) || (s.seen.add(key), said.push(line)));
    // The plugin is on in all of a person's repositories, their own ones too (#448).
    const ends = ". If this repository is not your team's, nothing is missing: in Claude Code, `claude plugin disable coop@coop --scope local`, run here, ends this message";
    const alien = problem?.includes('does not open') ? ends : '';
    // These can pass without anybody changing a setting. What to check is in `coop status`.
    const away = /^(cannot reach it|it stopped answering|the connection was lost)/.test(problem ?? '') ? '. Your agent works on without it, and co-op connects by itself once it answers' : '';
    if (problem) tell('not-connected', `co-op is not connected to your team's relay: ${problem.replace(/^(cannot reach it):.*/, '$1')}${alien}${away}. For what to do, ask your agent for coop status`);
    if (fork) tell('own-board', `co-op is connected, and nobody else is on this checkout's board. The fork: line of coop status says: ${fork}${ends}.`);
    if (config?.server && oldGit) tell('old-git', `co-op: ${oldGit}.`);
    if (config?.server && config.notApplied) tell('not-applied', `co-op does not apply a setting: ${config.notApplied}.`);
    return said.length ? { ...output, systemMessage: said.join('\n') } : output;
  };

  const context = (event: 'SessionStart' | 'PreToolUse' | 'PostToolUse' | 'UserPromptSubmit', lines: (string | undefined)[]): object | null => {
    const text = lines.filter(Boolean).join('\n');
    return text ? { hookSpecificOutput: { hookEventName: event, additionalContext: text } } : null;
  };

  /**
   * The path of a file a tool call names, as the board has it: git keeps the case a file was added in, whatever it
   * is on disk by now or in the call. A teammate may have it in another case, from a main that renamed it so (#623).
   */
  const pathOf = async (file: string): Promise<string | null> => {
    const path = repoRelative(repo, file);
    if (!path || process.platform === 'linux') return path;
    const fold = (name: string) => name.normalize('NFC').toLowerCase();
    const [folded, onDisk] = [fold(path), nameOnDisk(repo, file)];
    const known = [own, ...peers.values()].flatMap(({ lights }) => lights.map((light) => light.path)).filter((name) => fold(name) === folded && nameOnDisk(repo, join(repo.root, name)) === onDisk);
    if (!onDisk || known.every((name) => name === onDisk)) return onDisk;
    return (await trackedAs(repo.root, onDisk)) ?? (known.includes(onDisk) ? onDisk : known[0]!);
  };

  /** Whether a teammate's change is a commit this branch has too, or had before an amend or a rebase: the copy here is made from it. */
  const isHere = (light: Light): boolean => light.commit !== undefined && (ownCommits.commits.includes(light.commit) || made.commits.has(light.commit) || mainCommits.commits.has(light.commit));
  /**
   * Whether another clone, on the same branch, has the newest commit of this one and went on from it: what the branch is by now is there. Of two at one commit, one stands for both.
   * Not when that one cannot be asked for its files, and not of a checkout that this branch is built on.
   */
  const isPassed = (peer: Presence): boolean => {
    const ahead = (one: Presence): boolean => {
      const at = one.commits?.indexOf(peer.commits?.[0] ?? '') ?? -1;
      return at > 0 || (at === 0 && one.clientId < peer.clientId);
    };
    return [...peers.values()].some((one) => one.branch === peer.branch && one.online && one.code && ahead(one)) && !stack.adopted(own.branch).some((item) => item.from === peer.clientId);
  };
  /** What counts of a teammate's changes: of such a clone, only what is on its disk and in no commit. */
  const changesOf = (peer: Presence): Light[] => (isPassed(peer) ? peer.lights.filter((light) => !light.commit) : peer.lights);
  /** The board without what is on main by now, until its author fetches: a commit both branches have is unmerged all the same. */
  const unmerged = (): Presence[] => [...peers.values()].map((peer) => ({ ...peer, lights: peer.lights.filter((light) => !light.commit || !mainCommits.commits.has(light.commit)) }));
  /** A light to be read here, its tests by their titles. */
  const readLight = (light: Light, brief = false): Light => (light.symbols?.some(isTestName) ? { ...light, symbols: readable(light.symbols, code?.code.file(light.path)?.tests, brief) } : light);
  /** What others are doing to a file. The session's own plan, made in another checkout, is not others'. */
  const hitsOf = (path: string, now: number, s: LocalSession): Hit[] => {
    // Of a large or a binary file, and of one their checkout never sends, `coop show` gives nothing: no message sends the agent there (#448, #479).
    const hits = hitsOn(path, peers.values(), now).filter((hit) => !isHere(hit.light) && !(hit.light.commit && isPassed(hit.peer)) && hit.light.by !== planner(s.id));
    const mine = hits.length ? readOwn(path) : { text: '' };
    const unread = ({ peer }: Hit): boolean => 'error' in mine || Buffer.byteLength(mine.text ?? '') > LIMITS.maxCodeBytes || NEVER_SENT.test(theirVersions.get(`${peer.clientId}|${path}`)?.reply.error ?? '');
    return hits.map((hit) => ({ ...hit, ...(unread(hit) && { peer: { ...hit.peer, code: false } }), said: readLight(hit.light, true).symbols }));
  };

  /** Files this checkout's plan names that other checkouts are changing or plan to change. */
  const planOverlaps = (now: number, s: LocalSession): PlanOverlap[] =>
    (ownPlan?.nodes ?? []).map((node) => ({ path: node, hits: hitsOf(node, now, s) })).filter((o) => o.hits.length > 0);

  /**
   * Other checkouts' changes one step away, in this checkout's graph, from what
   * is about to be edited: to code it uses, or to code that uses it.
   */
  const nearHits = (path: string, targets: string[] | null): NearHit[] => {
    const relations = code?.relations(path, targets) ?? [];
    if (relations.length === 0) return [];
    const hits: NearHit[] = [];
    // A file of theirs this branch is built on is not one step away: it is here, as it was taken,
    // and when theirs moves the one who built on it is told.
    const taken = new Set(stack.adopted(own.branch).flatMap((item) => within(item.path).map((on) => `${on.clientId}|${item.path}`)));
    for (const peer of peers.values()) {
      for (const light of changesOf(peer)) {
        if (light.kind !== 'edit' || light.path === path || isHere(light) || taken.has(`${peer.clientId}|${light.path}`)) continue;
        const theirs = (light.symbols ?? []).filter((name) => name !== TOP_LEVEL && !isTestName(name));
        for (const relation of relations) {
          if (theirs.length === 0) {
            // They could not name what they changed: any use of that file counts.
            if ([...relation.uses].some((id) => splitNodeId(id).path === light.path)) hits.push({ peer, light, mine: relation.symbol, theirs: '', relation: 'uses' });
            continue;
          }
          for (const name of theirs) {
            const id = nodeId(light.path, name);
            const root = nodeId(light.path, rootSymbol(name));
            if (relation.uses.has(id) || relation.uses.has(root)) hits.push({ peer, light, mine: relation.symbol, theirs: name, relation: 'uses' });
            // The graph knows which member uses it: the class answers only for one this checkout does not have.
            else if (relation.usedBy.has(id) || (relation.usedBy.has(root) && !code?.code.symbol(id))) hits.push({ peer, light, mine: relation.symbol, theirs: name, relation: 'usedBy' });
          }
        }
      }
    }
    return hits;
  };

  const deny = (reason: string): object => ({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  });

  /** How many times `coop adopt` found nothing to take: an edit made again after that is no second try of the one that was stopped before it (#639). */
  let foundNothing = 0;
  const editKeyOf = (tool: string, call: Record<string, unknown>): string => digest(JSON.stringify([foundNothing, tool, call.old_string, call.new_string, call.replace_all, call.content, call.edits]));

  /** One file about to be edited: why to stop, or what to say about it. All that takes time comes first: what it gives back says it, and marks it as told. */
  const checkEdit = async (
    s: LocalSession,
    { tool, call, path }: { tool: string; call: Record<string, unknown>; path: string },
    now: number,
  ): Promise<() => { path: string; deny?: string; notes: (string | undefined)[]; overlapWith: string[] }> => {
    // A commit of theirs that is not here, as far as the last look at HEAD knows, or that may not be any more.
    const unknown = hitsOn(path, peers.values(), now).some(({ light }) => light.commit && (!isHere(light) || looked.on !== headStamp()));
    const builtOn = new Set(within(path).map((on) => on.clientId));
    const targets = code?.editTargets(tool, call, path) ?? null;
    (s.unheard ??= new Map()).set(path, targets);
    // With a teammate who shares their code, the edit is tried against their version before it is made.
    const deadline = sleep(TRIAL_WAIT_MS);
    const known: Parameters<typeof forecastEdit>[3] = new Map();
    const [, broken, clashes, decided] = await Promise.all([
      Promise.race([forecastEdit(tool, call, path, known), deadline]),
      checkImports(deadline, { path, tool, call }),
      checkPackage(path, deadline, { tool, call }),
      decisionHits(s, path, targets, true, deadline),
      unknown && Promise.race([freshCommits(), deadline]),
    ]);
    // What git answers after this is in nothing that is said.
    const forecasts = new Map(known);
    await noteLanded([path], deadline, (id) => builtOn.add(id));
    const near = nearHits(path, targets);
    const landed = new Set<string>();
    await noteLanded(new Set(near.map((hit) => hit.light.path)), deadline, (id, other) => landed.add(`${id}|${other}`));
    const added = [...forecasts].flatMap(([id, { before, after }]) => (after > before ? (peers.get(id) ?? []) : []));
    const first = await Promise.race([fetchFirst(path, added), deadline.then(() => undefined)]);
    const disk = added.length && !first ? readOwn(path) : { text: null };
    const newer = 'error' in disk ? undefined : await Promise.race([mainFirst(path, afterEdit(tool, call, disk.text), added), deadline.then(() => undefined)]);
    return () => {
      s.unheard?.delete(path);
      const hits = hitsOf(path, now, s);
      const editKey = editKeyOf(tool, call);
      // In conflict already with main, or not changed here, so that main did that: `coop adopt` leaves such a file out.
      const unchanged = !own.lights.some((light) => light.kind === 'edit' && light.path === path);
      // Who is told to build on this checkout is not one to build on, but for what they deleted (#910).
      const follows = ({ peer }: Hit) => !!forecasts.get(peer.clientId)?.rewrite && notices.some((n) => n.id.startsWith(`trial|${peer.clientId}|`) && isTheirs(n));
      const adoptable = new Set(hits.filter((hit) => !follows(hit) && canAdoptFrom(peers.get(hit.peer.clientId) ?? hit.peer, path) && !forecasts.get(hit.peer.clientId)?.mains && !(unchanged && forecasts.get(hit.peer.clientId)?.before)).map((hit) => hit.peer.clientId));
      const names = hits.some(({ light }) => light.symbols?.some(isTestName)) && code?.editTargets(tool, call, path, true);
      const tests = names ? { names, said: readable(names, code?.code.file(path)?.tests, true) } : undefined;
      const decision = gateEdit(s, path, hits, now, targets, { forecasts, editKey, adoptable, builtOn, tests });
      if (decision.deny) {
        // What the stop just said is not said again when the edit goes through as it is. 0 for what it called not known yet, also when an earlier stop knew it (#353).
        for (const [peerClientId, forecast] of forecasts) {
          const said = !forecast.unsure || decision.deny.includes('This edit conflicts at merge time');
          if (forecast.after > forecast.before) forewarned.set(`${peerClientId}|${path}`, { s, count: said ? (forecast.count ?? forecast.after) : 0, at: Date.now(), from: forecast.from, to: forecast.to });
        }
        // Only main's when nobody else is behind the stop, such as one whose code cannot be tried.
        const mains = newer?.sure && hits.every(({ peer }) => forecasts.has(peer.clientId));
        return { path, deny: mains ? newer.text : [first ?? (newer?.sure ? undefined : newer?.text), decision.deny].filter(Boolean).join('\n'), notes: [], overlapWith: [] };
      }
      return {
        path,
        notes: [
          decision.note,
          noteClashes(s, [...sharingOn(path).flatMap(({ peer }) => clashIn(path, path, peer, forecasts.get(peer.clientId)?.twice ?? [])), ...clashes]),
          noteImports(s, followableImports(broken)),
          noteNear(s, path, near.filter((hit) => !landed.has(`${hit.peer.clientId}|${hit.light.path}`)), now),
          noteDecisions(s, decided, now),
        ],
        overlapWith: decision.overlapWith,
      };
    };
  };

  /** The same for a file that this branch moved and git carries theirs over to: tried against what they change under its old name. Only a stop: the rest is told of that name. */
  const checkMoved = (s: LocalSession, { tool, call, path: at }: { tool: string; call: Record<string, unknown>; path: string }, now: number): Promise<() => { path: string; deny?: string; notes: undefined[]; overlapWith: string[] }>[] =>
    [...new Set([...moving].flatMap(([key, to]) => (to === at ? key.slice(key.indexOf('|') + 1) : [])))].map(async (path) => {
      const known: Parameters<typeof forecastEdit>[3] = new Map();
      await Promise.race([forecastEdit(tool, call, path, known, at), sleep(TRIAL_WAIT_MS)]);
      return () => {
        const hits = hitsOf(path, now, s).filter(({ peer, light }) => light.kind === 'edit' && known.has(peer.clientId));
        const adoptable = new Set(hits.filter(({ peer }) => canAdoptFrom(peers.get(peer.clientId) ?? peer, path)).map(({ peer }) => peer.clientId));
        const { deny, overlapWith } = gateEdit(s, path, hits, now, code?.editTargets(tool, call, at) ?? null, { forecasts: known, editKey: editKeyOf(tool, call), adoptable, at });
        return { path, ...(deny ? { deny } : {}), notes: [], overlapWith };
      };
    });

  /**
   * Returns what the hook should print for Claude Code, or null for nothing.
   * Never returns `permissionDecision: "allow"`: coop may stop a tool call, but
   * it must not approve one on the user's behalf. `isThere` throws once the hook has gone: asked after the last
   * wait and before anything is marked as told, so that what nobody heard is still to be told, as it is then.
   */
  const handleHook = async (input: HookInput, isThere: () => Promise<void>): Promise<object | null> => {
    const sessionId = typeof input.session_id === 'string' ? input.session_id : 'unknown';
    const s = typeof input.agent_id === 'string' ? subagent(session(sessionId), input.agent_id) : session(sessionId);
    const tool = input.tool_name ?? '';
    const file = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
    const path = typeof file === 'string' ? await pathOf(file) : null;
    const edits = (await Promise.all((input.calls ?? [input]).map(async ({ tool_name: name = '', tool_input: call = {} }) => {
      const edited = call.file_path ?? call.notebook_path;
      const at = EDIT_TOOLS.has(name) && typeof edited === 'string' ? await pathOf(edited) : null;
      return at ? [{ tool: name, call, path: at }] : [];
    }))).flat();
    for (const edit of edits) {
      written.add(edit.path);
      if (input.hook_event_name !== 'PostToolUse' || hasFailed(input)) continue;
      session(sessionId).edited = true;
      lastTask = { branch: own.branch, what: session(sessionId).prompt };
      // Of a file that the call deleted, what comes there next is not the agent's.
      if (existsSync(join(repo.root, edit.path))) edited.add(edit.path);
      else edited.delete(edit.path);
    }

    switch (input.hook_event_name) {
      case 'SessionStart':
        if (input.source === 'resume' || input.source === 'fork') s.began = 0;
        // A compaction may have taken it out of the agent's context.
        s.seen.delete('trial-rule');
        if (input.source === 'clear') s.cleared = true;
        if (input.source !== 'compact') return null;
        await scanBeforeNews(s, relay?.connected);
        await isThere();
        return context('SessionStart', [stillStands(s)]);
      case 'UserPromptSubmit': {
        let words = '';
        if (typeof input.prompt === 'string' && !isSystemPrompt(input.prompt)) {
          goOnWithPlan(sessionId, input.prompt, []);
          s.promptAt = Date.now();
          // The limit is there for a turn to end. In some agents a hold comes back as a prompt: that one is still the same turn.
          if (!input.prompt.trimStart().startsWith('coop:')) {
            words = withoutSecret(input.prompt).replace(/\s+/g, ' ').trim();
            // "ok, commit it" says nothing of the task it is about: a short prompt goes behind that one, and a long one takes its place.
            const [task] = s.prompt.split(THEN);
            s.prompt = task && task !== words && words.length < LIMITS.maxWhatLength / 2 ? task.slice(0, LIMITS.maxWhatLength - THEN.length - words.length) + THEN + words : words.slice(0, LIMITS.maxWhatLength);
            s.holds = 0;
            // No turn ends on a newer version that does not merge without a word of it.
            for (const [of, state] of s.heard ?? []) if (of.startsWith('taken|') && state.endsWith('|false')) s.heard?.delete(of);
          }
          remember();
          publish();
        }
        // The person may have switched branches or stashed since the last scan: the edits that follow are judged by the tree as it is now.
        await scanBeforeNews(s, relay?.connected);
        // What it changed is merged, or on another branch: the task before is over. Without a change yet it is not: a "yes" is then about that one.
        if (words && s.edited && !own.lights.some((light) => light.kind === 'edit')) {
          delete s.edited;
          s.prompt = words.slice(0, LIMITS.maxWhatLength);
          publish();
        }
        await isThere();
        // Connected and alone: a fork whose board is not the project's looks like co-op with nothing to say.
        const fork = relay?.connected && !peers.size && !s.seen.has('own-board') && !(await projectOf(repo.root)) ? await forkNote(repo.root, key) : null;
        return tellPerson(s, context('UserPromptSubmit', [takeTeam(s), ...takeMail(s)]), fork);
      }
      case 'Stop': {
        // The agent is about to end its turn. A teammate may have changed their side since its last
        // tool call, which is the only other moment it can be told anything: look once more.
        // At the prompt the link may still have been opening.
        if (!relay?.connected) return tellPerson(s, null);
        if (s.holds >= MAX_STOP_HOLDS) return null;
        const deadline = sleep(STOP_WAIT_MS);
        await Promise.race([rescan(), deadline]);
        const shared = own.lights.filter((light) => light.kind === 'edit' && sharingOn(light.path).length > 0).slice(0, MAX_STOP_TRIALS);
        const [, imports, above, clashes] = await Promise.all([
          Promise.race([Promise.all(shared.map((light) => trialsFor(light.path, false, true))), deadline]),
          checkImports(deadline),
          checkAbove(deadline).catch((error) => {
            log(`could not check a teammate's files against this checkout's names: ${String(error)}`);
            return { hits: [], unfit: [], added: [] };
          }),
          Promise.race([findClashes(deadline), deadline.then((): Clash[] => [])]).catch((error) => {
            log(`could not compare the names added here with teammates': ${String(error)}`);
            return [];
          }),
        ]);
        // Of a teammate who left the branch that this one is built on: what to do about that comes before what does not fit their work of now (#529).
        const over = new Set([...peers.values()].filter(isOver));
        const fetchIt = over.size ? await fetchMain(repo.root) : '';
        await isThere();
        // One not changed here conflicts with main, and so does one with no conflict of this branch's own: theirs to solve, when they merge it.
        const unfit = above.unfit.filter(({ path, count }) => count > 0 && own.lights.some((light) => light.kind === 'edit' && light.path === path));
        // In the order in which they are told below. A deletion made here can be built on all of them, so no version of that file is left out.
        const taken = new Map<string, string>();
        const broken = followableImports(imports, taken);
        const hits = followable(above.hits, ({ consumer }) => consumer, taken);
        const held = followable(unfit, ({ path, whole }) => (whole === 'deleted-here' ? '' : path), taken);
        // A file that the one named deleted too is gone on both sides, and merges.
        const open = unfit.filter((item) => !held.includes(item) && !held.some(({ path, whole }) => path === item.path && whole === 'deleted-there' && whole === item.whole));
        const onTop = [holdAbove(s, hits, held, over), holdLeft(s, above.hits.filter((hit) => !hits.includes(hit)), open)].filter(Boolean).join('\n');
        const isTrialOf = (n: Notice, files: Unfit[]): boolean => files.some((item) => n.id.startsWith(`trial|${item.peer.clientId}|${item.path}|`));
        const first = onTop ? [...new Set(notices.flatMap((n) => (isTrialOf(n, unfit) && n.first) || []))] : [];
        for (const peer of over) if ([...hits, ...held].some((item) => item.peer === peer) && onTop) first.unshift(`coop: ${leftBranch(peer.user, 'your branch', fetchIt)}`);
        // What the hold says in full is not said again as "tell your user".
        if (onTop) notices = notices.filter((n) => !isTrialOf(n, unfit));
        // The way out that it gave is the same for what they delete next: the `again` of runTrials.
        if (onTop) for (const { peer, whole } of held) if (whole === 'deleted-there' && !over.has(peer)) (s.toldLast ??= new Map()).set(`way|true|${peer.clientId}`, '');
        const mains = above.unfit.filter(({ count }) => count === 0);
        // Names a teammate removed and this checkout can build on: held for, new or not (#69), once per teammate. The rest, and what they removed since: only when new.
        const told = [...first, holdImports(s, broken), onTop].filter(Boolean).join('\n');
        const stale = [told, holdAdded(s, followable(above.added.filter(({ peer }) => !over.has(peer)), ({ path }) => path, taken), told)].filter(Boolean).join('\n');
        // Of a branch built on this one, nothing: its agent is held for it.
        const warning = [noteImports(s, broken.filter((hit) => !hit.follows)), noteClashes(s, clashes)].filter(Boolean).join('\n');
        // The rest is done: what it was told to leave, and still conflicts, is news once more.
        for (const n of notices) {
          const { peer, path } = trialOf(n);
          if (!peer || !canAdoptFrom(peer, path) || !s.left?.delete(trialKey(n) ?? '')) continue;
          s.seen.delete(`notice|${n.id}`);
          if (n.tried) s.heard?.delete(n.tried.of);
        }
        const news = inbox.length > 0 || notices.some((n) => n.hold && !n.main && !isTrialOf(n, mains) && isCurrent(n) && isNews(s, n));
        // Anything lesser waits for the next tool call or the next prompt, as it always did.
        if (!news && !warning && !stale) return null;
        s.holds += 1;
        // Only when something arrived: takeMail marks what it returns as told.
        const arrived =
          (news || warning) &&
          `coop: before you finish, this arrived since your last step:\n${[...takeMail(s, [], false, true), warning].filter(Boolean).join('\n')}\n` +
            `If it changes what you are about to hand over, deal with it now or say so in your final answer. If it does not, finish as you were.`;
        return { decision: 'block', reason: [stale, arrived].filter(Boolean).join('\n') };
      }
      case 'SessionEnd': {
        sessions.delete(sessionId);
        remember();
        publish();
        scheduleRescan();
        return null;
      }
      case 'PreToolUse': {
        if (tool === 'ExitPlanMode') {
          // Some versions pass the plan in the call; others only write it to the plan file (captured below).
          if (typeof input.tool_input?.plan === 'string' && input.tool_input.plan.trim()) await setPlanText(s, input.tool_input.plan, input.tool_input.planFilePath);
          if (ownPlan?.sessionId !== sessionId || !relay?.connected) return null;
          await isThere();
          const now = serverNow();
          // As for an edit: the same plan goes through, whoever came to its files since.
          const again = `again|plan|${digest(ownPlan.text)}`;
          if (s.seen.has(again)) return context('PreToolUse', [notePlan(s, planOverlaps(now, s), now).note]);
          const decision = gatePlan(s, planOverlaps(now, s), now);
          if (!decision.deny) return null;
          s.seen.add(again);
          return deny(decision.deny);
        }
        // The hook allows for two waits of this length in one call: the other is for the trial merges.
        if (edits.length) {
          goOnWithPlan(sessionId, '', edits.map((edit) => edit.path));
          const until = Date.now() + TRIAL_WAIT_MS;
          await firstBoard(FIRST_BOARD_MS, TRIAL_WAIT_MS);
          if (relay?.connected) await readFirst(edits.map((edit) => edit.path), until);
        }
        if (!relay?.connected) return null;
        const now = serverNow();
        if (tool === 'Read' && path) {
          const builtOn = new Set(within(path).map((on) => on.clientId));
          // An edit follows a read: their version is asked for now, so that the trial at the edit does not wait for the link (#43).
          for (const { peer, light } of sharingOn(path)) prepareTrial(path, peer, light).catch((error) => log(`could not prepare a trial of ${path}: ${String(error)}`));
          const deadline = sleep(TRIAL_WAIT_MS);
          await noteLanded([path], deadline, (id) => builtOn.add(id));
          const decided = await decisionHits(s, path, null, false, deadline);
          await isThere();
          return context('PreToolUse', [...takeMail(s, [], input.visiting), noteRead(s, path, hitsOf(path, now, s), now, builtOn).note, noteDecisions(s, decided, now)]);
        }
        if (!edits.length) return null;
        const checked = await Promise.all(edits.flatMap((edit) => [checkEdit(s, edit, now), ...checkMoved(s, edit, now)]));
        await isThere();
        const verdicts = checked.map((tell) => tell());
        const stops = verdicts.flatMap((verdict) => verdict.deny ?? []);
        const notes = verdicts.flatMap((verdict) => verdict.notes);
        for (const { path: edited, overlapWith } of verdicts) {
          for (const peerClientId of overlapWith) {
            // One call, one answer: a file let through waits for the ones stopped with it, and is reported when it goes.
            if (stops.length) s.pendingAck.add(`${edited}|${peerClientId}`);
            else relay.send({ t: 'overlap', path: edited, peerClientId });
          }
        }
        if (!stops.length) return context('PreToolUse', [...takeMail(s), ...notes]);
        const stop = deny(stops.join('\n\n')) as { hookSpecificOutput: object };
        const more = notes.filter(Boolean).join('\n');
        return more ? { hookSpecificOutput: { ...stop.hookSpecificOutput, additionalContext: more } } : stop;
      }
      case 'PostToolUse': {
        let planNote: (() => string | undefined) | undefined;
        if (EDIT_TOOLS.has(tool) && typeof file === 'string' && isPlanFile(file)) {
          try {
            if (statSync(file).size <= MAX_PLAN_FILE_BYTES) await setPlanText(s, readFileSync(file, 'utf8'), file);
          } catch (error) {
            log(`could not read plan file: ${String(error)}`);
          }
          // Said here, while the plan is still being written, so it is not needed again when the plan is presented.
          if (ownPlan?.sessionId === sessionId && relay?.connected) {
            planNote = () => notePlan(s, planOverlaps(serverNow(), s), serverNow()).note;
          }
        } else if (tool === 'TodoWrite') {
          const tasks = tasksFromTodos(input.tool_input?.todos);
          if (tasks) {
            lists.delete(sessionId);
            setPlanTasks(sessionId, tasks);
          }
        } else if (tool === 'TaskCreate' || tool === 'TaskUpdate') {
          const begins = tool === 'TaskCreate' && createdTaskId(input.tool_response) === '1';
          const of = lists.has(sessionId) || begins ? sessionId : '';
          const tasks = lists.get(of) ?? new Map<string, PlanTask>();
          if (applyTaskCall(tasks, tool, input.tool_input ?? {}, input.tool_response)) {
            // As the last one: the oldest are not saved.
            lists.delete(of);
            lists.set(sessionId, tasks);
            setPlanTasks(sessionId, [...tasks.values()]);
          }
        }
        let wrote: string[] = [];
        const last = s.calledAt;
        if (!NO_WRITE_TOOLS.has(tool)) {
          scheduleRescan();
          s.calledAt = Date.now();
          if (relay?.connected) wrote = changedSince(last).filter((path) => !edits.some((edit) => edit.path === path));
        }
        const beside = Promise.race([Promise.all([...new Set(edits.map((edit) => edit.path))].slice(0, MAX_FILES_TOLD).map((path) => besidePushed(s, path))), sleep(TRIAL_WAIT_MS)]).catch((error) => void log(`could not try the pushed branches: ${String(error)}`));
        // Nobody waited for the check before this edit: what the trials and the end of the turn do not say of it is said now.
        const unsaid = Promise.all(edits.flatMap(({ path }) => {
          const targets = s.unheard?.get(path);
          return targets === undefined ? [] : [decisionHits(s, path, targets, true, sleep(TRIAL_WAIT_MS)).then((decided) => () => (s.unheard?.delete(path), [noteNear(s, path, nearHits(path, targets), serverNow()), noteDecisions(s, decided, serverNow())]))];
        })).catch((error) => void log(`could not check an edit again: ${String(error)}`));
        // The file just changed here: does it still merge with the teammates' versions of it?
        const tried = relay?.connected ? edits.filter((edit) => sharingOn(edit.path).length > 0) : [];
        await Promise.all([
          tried.length && Promise.race([Promise.all(tried.map((edit) => trialsFor(edit.path, s))), sleep(TRIAL_WAIT_MS)]),
          (wrote.length || (!tried.length && !NO_WRITE_TOOLS.has(tool))) && scanBeforeNews(s, false, wrote),
        ]);
        const waiting = ((await beside) ?? []).flat();
        const missed = (await unsaid) ?? [];
        // A rebase dates commits anew, and changes nothing in them. shortcut: an edit made in the same command as one is not told, compare the contents if that is met.
        const rebased = own.lights.some(({ commit, path }) => commit && wrote.includes(path)) && /^(rebase|pull)\b.*\(finish\): /.test((await headMark(repo.root)).split('\t')[2] ?? '');
        await isThere();
        for (const [key] of waiting) s.seen.add(key);
        // No trial here tells of a teammate who shares no code, and none there of this checkout when it shares none.
        // shortcut: what a scan slower than the wait above finds is not told; keep `wrote` for the next call if that is missed.
        const blind: string[] = [];
        // A switch of branch writes files of work committed long ago: that is no change made now. git dates a commit in whole seconds.
        for (const { path, symbols } of own.lights.filter((light) => light.kind === 'edit' && wrote.includes(light.path) && (!light.commit || (!rebased && lastChange(light) > last + clockOffset - 1000)))) {
          // What is over the limit stays untold on both sides: the next change to it says it.
          if (blind.length >= MAX_FILES_TOLD) break;
          const hits = hitsOf(path, serverNow(), s).filter(({ peer, light }) => light.kind === 'edit' && !peers.get(peer.clientId)?.code);
          const { note, overlapWith } = gateWrote(s, path, hits, serverNow(), symbols ?? null);
          const conflicts = config?.shareCode ? [] : sharingOn(path).map(({ peer }) => peer.clientId).filter((id) => toldTrial.has(`${id}|${path}`));
          for (const peerClientId of [...overlapWith, ...conflicts]) relay?.send({ t: 'overlap', path, peerClientId });
          if (note) blind.push(note);
        }
        const news = context('PostToolUse', [input.visiting ? undefined : takeTeam(s, true), ...takeMail(s, edits.map((edit) => edit.path), input.visiting), ...waiting.map(([, note]) => note), ...missed.flatMap((tell) => tell()), ...blind, planNote?.()]);
        // A first try over a network that swallows it fails after the prompt, and the turn can be long. A link that was up and went may be back at once.
        return input.visiting || lostLink ? news : tellPerson(session(sessionId), news);
      }
      default:
        return null;
    }
  };

  const answered = new Set<string>();
  /**
   * The answer for the agent that called. Cursor passes nothing on to its agent at a prompt, or before
   * a call it lets through: that waits for the end of the next tool call. Neither Cursor nor Copilot has
   * a line for the person: their agent is asked to pass it on.
   */
  const answerHook = async (input: HookInput, isThere: () => Promise<void>): Promise<object | null> => {
    if (!input.agent) return handleHook(input, isThere);
    if (input.call_id) {
      if (answered.has(input.call_id)) return null;
      answered.add(input.call_id);
      if (answered.size > 500) answered.delete(answered.values().next().value as string);
    }
    const event = input.hook_event_name;
    const id = String(input.session_id ?? 'unknown');
    // Not every agent says when a session starts, and the first prompt can be here before that: a session's first call counts as its start.
    if (event === 'SessionStart' ? input.source !== 'compact' : !sessions.has(id)) await readAgain();
    const s = event === 'SessionEnd' ? null : session(id);
    // What held the last turn comes back as a prompt: not the user's words.
    if (event === 'UserPromptSubmit' && s?.followup && typeof input.prompt === 'string' && input.prompt.trim() === s.followup.trim()) input = { ...input, prompt: undefined };
    const output = (await handleHook(input, isThere)) as HookOutput | null;
    if (!s) return null;
    if (output?.systemMessage) (s.later ??= []).push(`Tell your user: ${output.systemMessage}`);
    if (output?.decision === 'block') s.followup = output.reason;
    const said = output?.hookSpecificOutput;
    if (said?.permissionDecision || output?.decision) return output;
    if (event !== 'PostToolUse' && (input.agent === 'cursor' || (event !== 'UserPromptSubmit' && event !== 'PreToolUse'))) {
      if (said?.additionalContext) (s.later ??= []).push(said.additionalContext);
      return null;
    }
    const waited = s.later ?? [];
    s.later = [];
    return context(event, [...waited, said?.additionalContext]);
  };

  // ---- teammates' unmerged code: read on request, and tried against this checkout's -----------

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const digest = (text: string): string => createHash('sha1').update(text).digest('base64url');
  /** A session as its plan names it to the other checkouts (`Light.by`): its id stays on this machine. */
  const planner = (sessionId: string): string => digest(sessionId).slice(0, 12);

  /** Whether `path` is where it says, and not somewhere else through a linked file or folder. */
  const isInside = (path: string): boolean => repoRelative(repo, join(repo.root, path)) === path;
  /** Whether this disk does not tell upper from lower case, as on most Macs and on Windows. */
  const foldsCase = existsSync(join(repo.root, '.GIT'));
  /** Whether two names differ in upper and lower case, and in nothing else. */
  const onlyCase = (one: string, other: string): boolean => one !== other && one.toLowerCase() === other.toLowerCase();
  /** Whether git has `path` as deleted and the file that opens under that name is another one: renamed only in upper and lower case, on a disk that does not tell them apart. */
  const isRecased = (path: string): boolean => ownGone.has(path) && nameOnDisk(repo, join(repo.root, path)) !== path;

  /** This checkout's copy of a file: its text, null when it is not there, or why it cannot be used. */
  const readOwn = (path: string): { text: string | null } | { error: string } => {
    const full = join(repo.root, path);
    try {
      // Never through a link: it could lead out of the repository.
      const stat = lstatSync(full);
      if (!stat.isFile()) return { error: 'not a regular file' };
      if (!isInside(path)) return { error: 'behind a linked folder' };
      if (isRecased(path)) return { text: null };
      if (stat.size > largest(path)) return { error: `too large (${Math.round(stat.size / 1024)} KB)` };
      const bytes = readFileSync(full);
      // In another encoding, what cannot be read as UTF-8 would be compared, and written, as one same character.
      return bytes.includes(0) || !isUtf8(bytes) ? { error: 'a binary file' } : { text: bytes.toString('utf8') };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? (hidden.get(path)?.includes('\0') ? { error: 'a binary file' } : { text: hidden.get(path) ?? null }) : { error: 'not readable' };
    }
  };
  /** What tells two of its versions apart. */
  const textOf = (file: ReturnType<typeof readOwn>): string => digest('error' in file ? file.error : (file.text ?? '\0'));
  /** Most programs empty a file and then write it: what is read in between is nobody's version (#322). */
  const justEmptied = (path: string, file: ReturnType<typeof readOwn>): boolean =>
    'text' in file && file.text === '' && Date.now() - (statSync(join(repo.root, path), { throwIfNoEntry: false })?.mtimeMs ?? 0) < EMPTIED_MS;

  /**
   * A teammate's checkout asks for this checkout's version of something. It is
   * answered only when the developer here switched code sharing on, and only
   * for files this checkout has changed against main: never the rest of the
   * repository, never a file whose name says it holds secrets.
   */
  const answerCode = async (from: string, user: string, request: CodeRequest, again = false): Promise<void> => {
    const blank: CodeReply = { id: request.id, ok: false, error: '', path: request.path, symbol: request.symbol, status: 'modified', base: '', text: '', lines: null, truncated: false };
    const me = ownName() ?? 'that developer';
    const closed = (): Partial<CodeReply> | null => {
      // Its files are gone, or another branch's: they would pass for changes of this one.
      if (!isOurs()) return { error: `${me}'s checkout is no longer where it was` };
      return config?.shareCode ? null : { error: `${me} has not switched on code sharing for their checkout` };
    };
    const send = (found: Partial<CodeReply>): void => {
      // Asked again right before a file goes: git can have taken seconds.
      const answer = (found.ok && closed()) || found;
      if (relay?.send({ t: 'code-reply', to: from, ...blank, ...answer }) && answer.ok) log(`code: sent ${request.path}${request.symbol ? `#${request.symbol}` : ''} (${request.want}) to ${user}`);
    };
    const refusal = closed();
    if (refusal) return send(refusal);
    const unchanged = { error: `${me} has no unmerged change to ${request.path}${amongCompared(own.lights)}` };
    if (!own.lights.some((light) => light.kind === 'edit' && light.path === request.path)) return send(unchanged);
    if (secretFile(request.path)) return send({ error: `${request.path} looks like it holds secrets: coop never sends it` });
    const [rules, onDisk] = [rulesOf([request.path]), readOwn(request.path)];
    if ('error' in onDisk) return send({ error: `${me}'s ${request.path} is ${onDisk.error}` });
    // Gone since the last look: when it was moved, the board does not say yet where to (#627).
    if (!again && onDisk.text === null && !ownGone.has(request.path)) return rescan().then(() => answerCode(from, user, request, true));
    if (onDisk.text !== null && isAsTaken(own.branch, request.path, onDisk.text)) return send(unchanged);
    const size = Buffer.byteLength(onDisk.text ?? '');
    if (size > largest(request.path, edited)) {
      if (!again) return sleep(EDIT_SAID_MS).then(() => answerCode(from, user, request, true));
      return send({ error: `${me}'s ${request.path} is too large (${Math.round(size / 1024)} KB)` });
    }
    const emptied = justEmptied(request.path, onDisk);
    // What is built on needs the base of this very moment. Of a file that is not on disk git has nothing to say but whether it is in conflict (#327).
    const [ignored, unmerged, unseen, fork, filtered] = await Promise.all([onDisk.text !== null && isIgnored(repo.root, request.path), isUnmerged(repo.root, request.path), isHidden(repo.root, request.path), request.want === 'adopt' ? baseCommit(repo.root) : freshCommits(), hasFilter(repo.root, request.path)]);
    if (ignored === null || unseen === null || filtered === null) return send({ error: `git cannot tell whether ${me}'s ${request.path} is ignored, is marked to be left alone, or has a filter` });
    // Taken out of git and still on disk: to the branch it is deleted, and what is on disk stays here.
    const disk = ignored ? { text: null } : onDisk;
    // An older checkout knows by the last words that asking again is of no use: without the path, no limit cuts them off.
    if (disk.text !== null && filtered) return send({ error: `${FILTERED}${me}'s version: coop never sends it, to coop it is a binary file` });
    // It was saved since it was read, or another branch checked out, and git may have answered for that one: read once more, as it is now.
    // Checked out since the last look, it would be taken for the branch before it, which has all that it gave (#399).
    const on = branchOnDisk(repo.gitDir);
    if (rules === null || rulesOf([request.path]) !== rules || textOf(readOwn(request.path)) !== textOf(onDisk) || (on && on !== own.branch)) {
      return again ? send({ error: `${me}'s ${request.path} was being written: try again in a moment` }) : rescan().then(() => answerCode(from, user, request, true));
    }
    // What is on disk is in no diff and no commit of theirs. One that a sparse checkout keeps away is as HEAD has it.
    if (unseen && existsSync(join(repo.root, request.path))) return send({ error: `${me} told git to leave their ${request.path} alone (git update-index): coop never sends it` });
    // On disk it holds conflict markers, or half of each side: nobody's version.
    if (unmerged) return send({ error: `${me} is resolving merge conflicts in ${request.path}: there is no version of it to read or build on until that is done` });
    // Nor is a part of what their branch has of it: what is missing would pass for taken out.
    const toCome = await stillToCome(repo.root, repo.gitDir);
    if (toCome.includes(request.path) || (toCome.length && request.want === 'adopt')) return send({ error: `${me} is in the middle of a rebase, and ${toCome.includes(request.path) ? 'a part of that file' : 'a part of their work'} is not there yet: try again when it is done` });
    const base = fork ?? '';
    const before = base && disk.text !== null ? await fileAt(repo.root, base, request.path) : null;
    // A new `__init__.py` is complete with nothing in it (#336).
    if (emptied && (before !== null || basename(request.path) !== '__init__.py')) return send({ error: `${me} is writing ${request.path}, or has just emptied it: try again in a moment` });
    // As git stores it: with CRLF, as Windows checks files out, it would be written so where others have LF, and every line of it would have changed.
    // shortcut: a new file that only .gitattributes gives its line ends goes as it is on disk; ask `git check-attr text eol` if that is missed.
    const converted = disk.text !== null && lineEnds(disk.text) === 'crlf' && (before === null ? /^(true|input)$/.test((await gitResult(repo.root, ['config', 'core.autocrlf'])).stdout.trim()) : !before.includes('\r\n'));
    const sent = converted ? toLf(disk.text) : disk.text;
    const status: CodeReply['status'] = disk.text === null ? 'deleted' : before === null ? 'added' : 'modified';
    /** The whole file, with the versions `under` it: as it is, or one too large for that as what changed in it. */
    const whole = async (text: string, under: string[] = []): Promise<Partial<CodeReply>> => {
      const bytes = Buffer.byteLength(text);
      const below = under.reduce((sum, version) => sum + Buffer.byteLength(version), 0);
      if (bytes <= LIMITS.maxCodeBytes && below <= LIMITS.maxUnderBytes) return { ok: true, status, base, text, ...(under.length ? { under } : {}) };
      const tooLarge = { error: `${me}'s ${request.path} is too large (${Math.round(Math.max(bytes, below) / 1024)} KB)` };
      if (!request.have || !base) return tooLarge;
      // Where both branches left main, both have. A newer main than this checkout knows is ahead of its own.
      const from = (await commonBase(repo.root, request.have, base)) ?? base;
      const hash = snapshotHash([...under, text].join('\0'));
      const key = `${from}|${request.path}|${hash}`;
      // A team that hears of a change asks for it at once: worked out for the first of them.
      if (lastPacked?.key !== key) lastPacked = { key, text: lockAt(from, request.path).then((start) => pack(start ?? '', [...under, text])) };
      const packed = await lastPacked.text.catch((error) => {
        lastPacked = null;
        throw error;
      });
      if (packed.length > LIMITS.maxCodeBytes) return { error: `${tooLarge.error}, and so is what changed in it` };
      return { ok: true, status, base, text: packed, delta: { from, hash } };
    };
    /** Which of the versions that were given this branch does not have, and which are on main. A detached HEAD is a look at a commit, or a branch with no name yet: no other work. */
    const left = async (): Promise<Partial<CodeReply>> => {
      const [apart, landed] = await Promise.all([isDetached(own.branch) ? [] : lookForGiven(request.path), lookForLanded(request.path, fork)]);
      const merged = mainCommits.fork === fork ? peers.get(from)?.commits?.find((commit) => mainCommits.commits.has(commit)) : undefined;
      return { ...(apart.length ? { apart } : {}), ...(landed.length ? { landed } : {}), ...(merged ? { merged } : {}) };
    };

    if (request.want === 'adopt') {
      // Undone a moment ago, and still on the board. Given all the same, it would keep this checkout from building on theirs for a minute.
      if (!again && sent !== null && sent === before) return rescan().then(() => answerCode(from, user, request, true));
      // They are going to build on this version: never a ring.
      // A deletion is given only to a checkout that says it can take one: an older one would write an empty file.
      if (disk.text === null && !request.gone) return send({ error: `${me} deleted ${request.path}: there is nothing to build on` });
      const all = stack.adopted(own.branch);
      const taken = all.find((item) => item.from === from) ?? (request.stack ? undefined : all[0]);
      if (taken) return send({ error: `${me}'s branch is itself built on ${taken.user}'s unmerged work: coop does not stack on a stack` });
      if (adopting !== null && (adopting !== from || clientId < from)) {
        return send({ error: `${me}'s checkout is taking a teammate's version at this very moment: only one of two branches can be built on the other. Try again in a moment, or settle who goes first with coop msg send` });
      }
      if (merging(repo.root).length) return send({ error: `${me} is in the middle of a merge: try again when it is done` });
      const ring = all.find((item) => pathTo(item.from, from));
      if (ring) return send({ error: `${me}'s branch is built on yours, through ${ring.user}'s: yours goes first` });
      const item = all.find((entry) => entry.path === request.path);
      // The lines below are a third developer's. They go on only while that checkout shares its code too.
      const silent = within(request.path).find((on) => peers.get(on.clientId)?.code !== true);
      if (item && silent) return send({ error: `it has ${peers.get(silent.clientId)?.user ?? item.user}'s unmerged work in it, and ${peers.get(silent.clientId)?.user ?? item.user} does not share code now` });
      // Of a file with a git filter that 2.0.2 or earlier took, only the deletion goes on, not the text below it (#489).
      const under = item && !filtered ? stack.versions(item.under, item.baseHash) : [];
      if (!under) return send({ error: `${me} cannot say whose lines are whose in ${request.path}: take it once the work it is built on is on ${mainName}` });
      const asker = peers.get(from);
      const taking = asker?.taking === clientId;
      if (taking && !takers.has(from)) takers.set(from, { branch: asker.branch, before: gaveAt.get(from) ?? 0 });
      // One whose board says no more that it takes from here has given up: this answer comes too late. An older one never says it.
      if (taking || !asker || !request.stack) gaveAt.set(from, Date.now());
      const answer = { ...(await whole(sent ?? '', under)), ...(await left()) };
      if (answer.ok) stack.serve(own.branch, from, user, request.path, sent ?? GONE, item ? [...item.under, item.baseHash] : [], base);
      return send({ ...answer, stack: true });
    }

    if (request.want === 'symbol' && disk.text !== null) {
      code?.refresh(request.path);
      const info = code?.code.file(request.path);
      const found = info?.symbols.find((symbol) => symbol.name === request.symbol);
      if (!found) {
        if (!code?.isSupported(request.path)) return send({ error: `co-op cannot find a declaration in ${me}'s ${request.path}, ${code ? 'a kind of file it does not read' : 'since there is no code graph there'}: ask for the whole file` });
        const names = (info?.symbols ?? []).filter((symbol) => !symbol.name.includes('.')).map((symbol) => symbol.name).slice(0, 12).join(', ');
        return send({ error: `no declaration named ${request.symbol} in ${me}'s ${request.path}${names ? ` (it declares: ${names})` : ''}` });
      }
      const text = disk.text.split('\n').slice(found.startLine - 1, found.endLine).join('\n');
      // The relay would not pass it on.
      const bytes = Buffer.byteLength(text);
      if (bytes > LIMITS.maxCodeBytes) return send({ error: `${request.symbol} in ${me}'s ${request.path} is too large (${Math.round(bytes / 1024)} KB)` });
      return send({ ok: true, status, base, text, lines: [found.startLine, found.endLine] });
    }
    // A new file built on a teammate's version: the change here is against the version taken, which git may not track.
    const taken = status === 'added' ? stack.adopted(own.branch).find((item) => item.path === request.path) : undefined;
    const snapshot = taken ? stack.snapshot(taken.baseHash) : null;
    if (request.want === 'diff' && (status === 'modified' || (taken && snapshot && snapshot !== GONE))) {
      // Against what this branch is built on: a teammate's lines in this file are not this checkout's change.
      const diff = taken ? await diffBetween(repo.root, stack.snapshotPath(taken.baseHash), join(repo.root, request.path), request.path) : ((await fileDiff(repo.root, ownBase ?? base, request.path)) ?? '');
      const cut = Buffer.byteLength(diff) > LIMITS.maxCodeBytes;
      // 'modified' is how the asker, older checkouts included, knows the text is a diff.
      return send({ ok: true, status: 'modified', base, text: cut ? diff.slice(0, LIMITS.maxCodeBytes / 4) : diff, truncated: cut });
    }
    send({ ...(await whole(sent ?? '')), ...(await left()) });
  };

  /** Two of the largest files at a time: each is read again for every request. */
  const answerInTurn = byTurns();
  /** And one of each teammate's: who asks for many holds up nobody else. */
  const answersTo = new Map<string, ReturnType<typeof byTurns>>();

  /** One at a time: each reads the whole file as a commit has it. */
  const rebuildInTurn = byTurns(0);
  /** The answer with the file itself, from what changed in it (`delta`) and this checkout's copy of the commit that names. */
  const rebuilt = async (peer: Presence, path: string, { delta, ...answer }: CodeReply, most?: number): Promise<CodeReply> => {
    try {
      // By its name alone: a file that arrives need not be one an agent here wrote (`largest`).
      const versions = unpack((await lockAt(delta?.from ?? '', path)) ?? '', answer.text, isLockFile(path) ? LIMITS.maxLockBytes : LIMITS.maxEditedBytes, most);
      if (snapshotHash(versions.join('\0')) !== delta?.hash) throw new Error('not the text that was sent');
      const text = versions.pop() as string;
      return { ...answer, text, ...(versions.length ? { under: versions } : {}) };
    } catch (error) {
      log(`could not rebuild ${peer.user}'s ${path}: ${String(error)}`);
      return { ...answer, ok: false, text: '', error: `${peer.user}'s ${safeName(path)} is too large to be sent whole, and what changed in it does not apply to ${mainName} as this checkout knows it: ${await fetchStart(repo.root)}` };
    }
  };

  /**
   * Ask a teammate's checkout for its unmerged code. Always resolves: a refusal or a silence is an answer with
   * `ok: false`. `late` is given what comes after that: asking again would only add to what a slow checkout has to do.
   */
  const askCode = (peer: Presence, path: string, symbol: string, want: CodeRequest['want'], toMerge = want === 'adopt', late?: (answer: CodeReply) => void, limit = CODE_TIMEOUT_MS): Promise<CodeReply> => {
    // Only to compare or build on: `coop show` never prints megabytes.
    const have = toMerge ? ownFork : null;
    const id = randomBytes(12).toString('base64url');
    const failed = (error: string): CodeReply => {
      const answer: CodeReply = { id, ok: false, error, path, symbol, status: 'modified', base: '', text: '', lines: null, truncated: false };
      unanswered.add(answer);
      return answer;
    };
    if (!peer.code) return Promise.resolve(failed(`${peer.user} has not switched on code sharing for their checkout`));
    if (!peer.online) return Promise.resolve(failed(`${peer.user}'s checkout is offline: their version can be had only while it is connected`));
    // Never asked for, whatever version of co-op they run.
    if (secretFile(path)) return Promise.resolve(failed(`${safeName(path)} looks like it holds secrets: coop never sends it`));
    // An adoption that has a file of theirs goes on: another question can have come too late only for waiting behind its files.
    if (limit === CODE_TIMEOUT_MS && (quietUntil.get(peer.clientId) ?? 0) > Date.now()) return Promise.resolve(failed(`${peer.user}'s checkout is not answering`));
    if (!relay?.send({ t: 'code-request', to: peer.clientId, id, path, symbol, want, ...(want === 'adopt' ? { gone: true, stack: true } : {}), ...(have ? { have } : {}) })) return Promise.resolve(failed('not connected to the relay'));
    const read = async (answer: CodeReply): Promise<CodeReply> => {
      // The versions below are only for who builds on it: anywhere else they would be kept and count for nothing.
      if (want !== 'adopt') delete answer.under;
      return have && answer.ok && answer.delta ? rebuildInTurn(LIMITS.maxLockBytes, () => rebuilt(peer, path, answer, want === 'adopt' ? undefined : 1)) : answer;
    };
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        awaitingCode.delete(id);
        if (late) {
          awaitingCode.set(id, { from: peer.clientId, late: true, done: (answer) => (awaitingCode.delete(id), void read(answer).then(late)) });
          setTimeout(() => awaitingCode.delete(id), QUIET_AFTER_TIMEOUT_MS);
        }
        quietUntil.set(peer.clientId, Date.now() + QUIET_AFTER_TIMEOUT_MS);
        resolve(failed(`${peer.user}'s checkout did not answer in time`));
      }, limit);
      const done = (answer: CodeReply): void => {
        clearTimeout(timer);
        awaitingCode.delete(id);
        resolve(read(answer));
      };
      awaitingCode.set(id, { from: peer.clientId, done, lost: () => done(failed('the relay link went down meanwhile: try again')) });
    });
  };

  const toAskAgain = (id: string) => [...(missed.get(id) ?? [])].filter(([, file]) => file.again < MAX_ASKED_AGAIN);

  const askAgainLater = (id: string): void => {
    const files = toAskAgain(id);
    if (!files.length || askAgainTimers.has(id) || askingAgain.has(id)) return;
    const wait = REFUSAL_MS * 2 ** Math.min(...files.map(([, file]) => file.again));
    askAgainTimers.set(id, setTimeout(() => void askAgain(id), Math.max(wait, (quietUntil.get(id) ?? 0) - Date.now())));
  };

  /**
   * What an agent would have been told, had this teammate's checkout given its version when it was asked for (#153).
   * One file after another, and no further once they are silent: a checkout that never answers costs one request a round.
   */
  const askAgain = async (id: string): Promise<void> => {
    if (askingAgain.has(id)) return;
    clearTimeout(askAgainTimers.get(id));
    askAgainTimers.delete(id);
    askingAgain.add(id);
    const files = toAskAgain(id);
    for (const [, file] of files) file.again++;
    for (const [path] of files) {
      if ((quietUntil.get(id) ?? 0) > Date.now()) break;
      await tryMissed(id, path);
    }
    askingAgain.delete(id);
    askAgainLater(id);
  };

  /** One of the files whose version was missed, once it can be had. */
  const tryMissed = async (id: string, path: string): Promise<void> => {
    const adopted = stack.adopted(own.branch).some((item) => item.from === id && item.path === path);
    // Nothing of this checkout's to try: whoever wanted to read it asks when they need it.
    if (!adopted && !own.lights.some((light) => light.kind === 'edit' && light.path === path)) missed.get(id)?.delete(path);
    else await trialsFor(path);
    if (adopted) await checkAdopted(id, path).catch((error) => log(`could not compare ${path} with the version it was taken from: ${String(error)}`));
  };

  /** A word from a checkout that had stopped answering: it is asked again now, not when its quiet time is over. */
  const heardFrom = (id: string, back = false): void => {
    if (quietUntil.delete(id) || back) void askAgain(id);
  };

  /** Their whole file as it is now, asked for only when their light says it changed since the last time. */
  const theirVersion = async (peer: Presence, light: Light): Promise<CodeReply> => {
    const key = `${peer.clientId}|${light.path}`;
    const kept = theirVersions.get(key);
    // A checkout can leave the file as it was, on a branch that has what the last one did not, or on a newer main (#409: asked at each commit only once a conflict was told, or that they have to merge main). On a detached HEAD nothing was looked for. The next commit or branch may not have the line that gives the file a filter.
    const on = `${peer.branch}|${light.commit}|${peer.commits?.[0]}`;
    // Of a file taken from them, another branch of theirs says anew whether it has that version (#529).
    const moved = !kept?.on.startsWith(`${peer.branch}|`) && takenAt(light.path).some((item) => item.from === peer.clientId);
    const same = kept?.touchedAt === light.touchedAt && !moved && (kept.reply.apart || toldTrial.has(key) || waitsForMain.has(kept.reply) || kept.reply.error.includes(FILTERED) ? kept.on === on : !isDetached(kept.on) || isDetached(peer.branch));
    // A refusal holds for a while only: `git add` ends a merge conflict and leaves the file, and its light, as they were.
    if (same && (kept.reply.ok || NEVER_SENT.test(kept.reply.error) || Date.now() - kept.at < REFUSAL_MS)) {
      kept.used = Date.now();
      return kept.reply;
    }
    // The edit that follows a read joins the request the read started, instead of asking again.
    const flight = `${key}|${light.touchedAt}|${on}`;
    const asked = fetching.get(flight);
    if (asked) return asked;
    const keep = (reply: CodeReply): void => {
      theirVersions.delete(key);
      theirVersions.set(key, { touchedAt: light.touchedAt, reply, at: Date.now(), on, used: Date.now() });
    };
    /** `answer` once there is room for it: the oldest go, but for a large one only those not in use. When that is not enough it counts as a refusal, and is asked for again. */
    const fitted = (answer: CodeReply): CodeReply => {
      const inUse = Date.now() - (answer.text.length > LIMITS.maxCodeBytes ? TURN_MS : 0);
      const others = [...theirVersions].filter(([old]) => old !== key);
      let bytes = others.reduce((sum, [, { reply }]) => sum + reply.text.length, answer.text.length);
      for (const [old, { reply, used }] of others) {
        if (bytes <= MAX_THEIR_BYTES) break;
        if (used > inUse) continue;
        bytes -= reply.text.length;
        theirVersions.delete(old);
      }
      return bytes <= MAX_THEIR_BYTES ? answer : { ...answer, ok: false, text: '', error: `${peer.user}'s ${safeName(light.path)} is too large to compare beside what else teammates changed` };
    };
    const late = (given: CodeReply): void => {
      const answer = fitted(given);
      // A refusal is asked again as any other; a version read after this one stays.
      if (!answer.ok || (theirVersions.get(key)?.touchedAt ?? 0) >= light.touchedAt) return;
      keep(answer);
      missed.get(peer.clientId)?.delete(light.path);
      void tryMissed(peer.clientId, light.path);
      queueMoved();
    };
    const asking = askCode(peer, light.path, '', 'text', true, late).then((given) => {
      fetching.delete(flight);
      const answer = fitted(given);
      if (answer.ok) missed.get(peer.clientId)?.delete(light.path);
      else {
        const files = missed.get(peer.clientId) ?? new Map();
        missed.set(peer.clientId, files);
        if (files.get(light.path)?.touchedAt !== light.touchedAt) files.set(light.path, { touchedAt: light.touchedAt, again: 0 });
        askAgainLater(peer.clientId);
      }
      if (!answer.ok && answer.error.includes('limit reached') && Date.now() - limitSaidAt > LIMIT_SAID_MS) {
        limitSaidAt = Date.now();
        log(`the relay refused a request for ${peer.user}'s ${light.path}: ${answer.error}`);
        addNotice(`limit|${limitSaidAt}`, "coop: the relay's hourly limit on requests for teammates' code is reached. Until it frees up, some edits here are not tried against teammates' latest versions, so a conflict with them may go unsaid. `coop who` still shows who is changing what.");
      }
      if (!unanswered.has(answer)) keep(answer);
      return answer;
    });
    fetching.set(flight, asking);
    return asking;
  };

  /** Teammates who are changing `path` and whose checkout can be asked for its version, the latest first. */
  const sharingOn = (path: string, max = MAX_TRIAL_PEERS): { peer: Presence; light: Light }[] => {
    const found: { peer: Presence; light: Light }[] = [];
    for (const peer of peers.values()) {
      if (!peer.online || !peer.code) continue;
      const light = peer.lights.find((l) => l.kind === 'edit' && l.path === path);
      if (light && !(light.commit && isPassed(peer))) found.push({ peer, light });
    }
    found.sort((a, b) => b.light.touchedAt - a.light.touchedAt);
    return found.length <= max ? found : onTurn(path, found);
  };

  /** Of more teammates on a file than are tried at once, those whose turn it is: who changed it last (#451), and the ones who have waited longest. */
  const onTurn = (path: string, found: { peer: Presence; light: Light }[]): { peer: Presence; light: Light }[] => {
    let turn = turns.get(path);
    if (!turn) turns.set(path, (turn = { at: 0, ids: [], had: new Map() }));
    const { had } = turn;
    if (Date.now() - turn.at >= TURN_MS || found.filter(({ peer }) => turn.ids.includes(peer.clientId)).length < MAX_TRIAL_PEERS) {
      turn.at = Date.now();
      const [latest = '', ...others] = found.map(({ peer }) => peer.clientId);
      turn.ids = [latest, ...others.sort((a, b) => (had.get(a) ?? 0) - (had.get(b) ?? 0))].slice(0, MAX_TRIAL_PEERS);
      for (const id of turn.ids) had.set(id, turn.at);
    }
    return found.filter(({ peer }) => turn.ids.includes(peer.clientId));
  };

  /** Whether a teammate on a crowded file, or this checkout, changed it after that teammate's last turn. */
  const someoneWaits = (path: string): boolean => {
    const mine = own.lights.find((light) => light.kind === 'edit' && light.path === path);
    const sharing = sharingOn(path, Infinity);
    if (!mine || sharing.length <= MAX_TRIAL_PEERS) return false;
    return sharing.some(({ peer, light }) => {
      const had = turns.get(path)?.had.get(peer.clientId);
      return had === undefined || had + clockOffset < Math.max(light.touchedAt, mine.touchedAt);
    });
  };

  /** By `branch|HEAD|path|hash`: whether this branch has a version that another one here gave to a teammate. If not, the two come from main (#351). */
  const hasGiven = new Map<string, boolean>();
  /** The same of the commits up to one alone, by `commits|path|hash`: what is on disk changes under one HEAD. Asked once by all who ask at a time. */
  const inCommits = new Map<string, Promise<boolean>>();
  /** By `HEAD|branches`: which of those this branch has whole, asked once for all files. */
  const brought = new Map<string, ReturnType<typeof broughtWhole>>();
  const once = <T>(kept: Map<string, Promise<T>>, key: string, ask: () => Promise<T>): Promise<T> => {
    const asked = kept.get(key) ?? ask();
    kept.set(key, asked);
    return asked;
  };
  /** Whether one of the commits `fork..to` made of `path` the version given as `hash`, or one with it. */
  const isIn = (fork: string, to: string, path: string, hash: string, start?: Promise<string | null>): Promise<boolean> =>
    once(inCommits, `${fork}..${to}|${path}|${hash}`, async () => {
      const [text, steps] = await Promise.all([start ?? fileAt(repo.root, fork, path), fileSteps(repo.root, fork, to, path)]);
      return steps.some(({ after }) => carries(text, asFile(stack.snapshot(hash) ?? ''), after));
    });
  const givenKey = (path: string, hash = ''): string => `${own.branch}|${head}|${path}|${hash}`;
  /**
   * Looks for it in the text of each commit, for a merge, a squash or main can have brought it, and in what is on disk. Gives those that are not there.
   * Reworked before its branch was squashed, it is in that branch's history only: git's own merge says that all of it is here, since no text tells a rework from other work (#399).
   */
  const lookForGiven = async (path: string): Promise<string[]> => {
    const apart: string[] = [];
    const given = [...peers.values()].flatMap(buildsOn).flatMap((on) => (on.clientId === clientId ? on.files : []));
    for (const { hash } of given.filter((file) => file.path === path)) {
      const [key, at, { fork, by }] = [givenKey(path, hash), head ?? 'HEAD', stack.givenElsewhere(own.branch, path, hash)];
      // shortcut: not of a lock file, too large to read every version of. Its conflict is for the package manager to solve.
      if (!fork || isLockFile(path)) continue;
      // Beside the first look, which takes as many gits one after the other.
      const whole = once(brought, `${at}|${by}`, () => broughtWhole(repo, ownFork ?? fork, at, by));
      const start = fileAt(repo.root, fork, path);
      let has = await isIn(fork, at, path, hash, start);
      if (!has) for (const { tip, files } of await whole) has ||= files.includes(path) && (await isIn(fork, tip, path, hash, start));
      const here = readOwn(path);
      has ||= carries(await start, asFile(stack.snapshot(hash) ?? ''), 'text' in here ? here.text : null);
      hasGiven.set(key, has);
      if (!has) apart.push(hash);
    }
    return apart;
  };

  /** Of the versions of `path` that teammates took from another branch here, those on the main this one starts from, or whose branch is (#529). */
  const lookForLanded = async (path: string, main: string | null): Promise<string[]> => {
    if (!main || isLockFile(path)) return [];
    const branch = branchOnDisk(repo.gitDir);
    const given = [...peers.values()].flatMap(buildsOn).flatMap((on) => (on.clientId === clientId && on.branch !== branch ? on.files.filter((file) => file.path === path) : []));
    const landed = await Promise.all(
      given.map(async ({ hash }) => {
        const { fork, by } = stack.givenElsewhere('', path, hash);
        if (!fork || fork === main) return false;
        // As a rule it is still there, in the text of main that was read already: only else is the history asked.
        const [start, now] = await Promise.all([fork, main].map((commit) => fileAt(repo.root, commit, path)));
        if (carries(start as string | null, asFile(stack.snapshot(hash) ?? ''), now as string | null)) return true;
        // Reworked before its branch was squashed, as after a review, it is nowhere on main, and that branch is there whole: asked once for all files,
        // and again once HEAD's log is longer, for that branch may have gone on after it was merged.
        const whole = once(brought, `${fork}..${main}|${by}|${headStamp()}`, () => broughtWhole(repo, fork, main, by));
        // What no commit of this branch has, main has not: `lookForGiven` asks that anyway.
        const inHistory = (await isIn(fork, head ?? 'HEAD', path, hash)) && (await isIn(fork, main, path, hash));
        return inHistory || (await whole).some(({ files }) => files.includes(path));
      }),
    );
    return given.filter((_, i) => landed[i]).map(({ hash }) => hash);
  };

  /** Whether what was taken of `path` from `owner`'s branch is not unmerged work of the one they are on now: they looked and say so (`known`), or they left that branch and changed nothing there. */
  const isPast = (owner: Pick<Presence, 'branch' | 'lights'>, { path, branch = '' }: { path: string; branch?: string }, known: boolean): boolean =>
    !isDetached(owner.branch) && (known || (branch !== '' && branch !== owner.branch && !owner.lights.some((light) => light.kind === 'edit' && light.path === path)));

  /** Whether that teammate's branch is built on this one, and so is merged after it: not when all it was built on is of another branch here (#529). */
  const follows = async (peer: Presence): Promise<boolean> => {
    const top = pathTo(peer.clientId, clientId);
    const on = top && buildsOn(top).find((item) => item.clientId === clientId);
    const files = on?.files.filter(({ path }) => !isLockFile(path)) ?? [];
    // Another branch was checked out since the last look. A look waits for git alone, never for a trial or a hook, so whoever asks here cannot wait for itself.
    if (on && (branchOnDisk(repo.gitDir) || own.branch) !== (own.rebasing ?? own.branch)) await rescan();
    const past = await Promise.all(files.map(async ({ path, hash }) => isPast(own, { path, branch: on?.branch }, (await Promise.all([lookForGiven(path), lookForLanded(path, ownFork)])).flat().includes(hash))));
    return top !== null && (!past.length || past.includes(false));
  };

  /** Whether the version of theirs that the copy here is built on is not on the branch they are on now, by their last answer: what they do there is other work, as a third one's would be (#360). */
  const hasLeft = (peer: Presence, path: string, apart = theirVersions.get(`${peer.clientId}|${path}`)?.reply.apart): boolean =>
    apart !== undefined && within(path).some((on) => on.clientId === peer.clientId && apart.includes(on.hash));
  /** The same of one that is on main by now, and not here yet: `coop restack` is what is left to do (#529). */
  const hasLanded = (peer: Presence, item: Adopted): boolean => isPast(peer, item, theirVersions.get(`${peer.clientId}|${item.path}`)?.reply.landed?.includes(item.hash) === true);
  /** Whether nothing that this branch took from that teammate is unmerged work of the branch they are on now: that one is not merged before this one. */
  const isOver = (peer: Presence): boolean => {
    const taken = stack.adopted(own.branch).filter((item) => item.from === peer.clientId && !isLockFile(item.path));
    return taken.length > 0 && taken.every((item) => hasLeft(peer, item.path) || hasLanded(peer, item));
  };

  /**
   * The text both sides' versions of `path` come from, when one branch is built
   * on the other's version of it: the version that was taken. Null when that
   * version is "the file is deleted"; undefined when neither branch is.
   */
  const sharedSnapshot = (path: string, peer: Presence): string | null | undefined => {
    const mine = within(path);
    let hash = hasLeft(peer, path) ? undefined : mine.find((on) => on.clientId === peer.clientId)?.hash;
    // Both took it from the same third one, at different times: the version taken here is closer than main, which may have none (#175).
    let near: string | undefined;
    // Down from their copy: to a version of this checkout, or to one that both took from a third.
    const seen = new Set<string>();
    for (let at: Presence | undefined = peer; at && !hash && !seen.has(at.clientId); ) {
      seen.add(at.clientId);
      const on: BuiltOn | undefined = buildsOn(at).find((item) => item.files.some((file) => file.path === path));
      const version = on?.files.find((file) => file.path === path)?.hash;
      if ((on?.clientId === clientId && hasGiven.get(givenKey(path, version)) !== false) || mine.some((item) => item.hash === version)) hash = version;
      // The main branch itself, with what they took merged into it by git and not pushed yet. On any other branch the conflict is real: it comes once that work is squashed into main.
      if (!hash && version && ownMain?.endsWith(`/${own.branch}`)) {
        const here = readOwn(path);
        if ('text' in here && here.text !== null && snapshotHash(here.text) === version) return here.text;
      }
      near ??= mine.find((item) => item.clientId === on?.clientId)?.hash;
      at = on && peers.get(on.clientId);
    }
    hash ??= near;
    if (!hash) return undefined;
    if (hash === GONE_HASH) return null;
    return stack.snapshot(hash) ?? undefined;
  };

  /** `fileAt` for a large file: every teammate's version starts from the same one, so the last one read is kept. */
  const lockAt = (commit: string, path: string): Promise<string | null> => {
    const key = `${commit}|${path}`;
    if (lastLock?.key === key) return lastLock.text;
    const text = fileAt(repo.root, commit, path);
    lastLock = { key, text };
    // Not there, or not known here yet: a fetch may change that.
    void text.then((found) => {
      if (found === null && lastLock?.key === key) lastLock = null;
    });
    return text;
  };

  const toLf = <T extends string | null>(text: T): T => (text?.replace(/\r\n/g, '\n') ?? null) as T;
  const sameText = (base: string | null, theirs: CodeReply): boolean => toLf(base) === (theirs.status === 'deleted' ? null : toLf(theirs.text));

  /** A file that one side deleted may be one it moved: whether it is, and still merges, shows in the new one, which has another name. Not one taken by either, see `tryMerge`. */
  const queueMoved = (): void => {
    for (const key of moving.keys()) {
      const [path, peer] = [key.slice(key.indexOf('|') + 1), peers.get(key.slice(0, key.indexOf('|')))];
      if (peer && sharedSnapshot(path, peer) === undefined) queueTrial(path);
    }
  };

  /** Where this checkout's work on `path` started: git is asked when it is first needed, once for all the teammates on the file. */
  const startOf = (path: string) => {
    let asked: Promise<{ ours: string | null; text: string | null }> | undefined;
    return () => (asked ??= freshCommits().then(async (ours) => ({ ours, text: ours ? await (isLockFile(path) ? lockAt(ours, path) : checkedOutAt(repo.root, ours, path)) : null })));
  };

  /** The newest commit both branches have besides main's: one developer pushed it, the other pulled, merged or checked it out. With `reply`, also one that is on their main, not fetched here. */
  const sharedCommit = (peer: Presence, reply?: CodeReply): string | undefined => ownCommits.commits.find((commit) => peer.commits?.includes(commit) || commit === reply?.merged);

  /** Whether `path` is one that either took while they also have a commit in common. shortcut: where both start is not worked out then, do it in `together` if one is told wrong. */
  const unclear = (path: string, peer: Presence, reply?: CodeReply): boolean => sharedCommit(peer, reply) !== undefined && sharedSnapshot(path, peer) !== undefined;

  /** `path` in the newest commit made here that they still have, when an amend or a rebase replaced it: what they have of it is no change of theirs (#461). */
  const replaced = async (path: string, peer: Presence): Promise<string | null | undefined> => {
    const commit = peer.commits?.find((one) => made.commits.has(one));
    // By its full name: what was read of it is kept.
    return commit && !ownCommits.commits.includes(commit) ? checkedOutAt(repo.root, made.commits.get(commit) as string, path) : undefined;
  };

  /** By the commit that a teammate's branch starts from: when a trial first missed it. */
  const metAt = new Map<string, number>();
  /** The command that brings `base`, which is not here; undefined once a fetch did not: none does, as for the merge commit that CI makes of a pull request. In a shallow clone a plain one proves nothing. */
  const bringing = async (base: string): Promise<string | undefined> => {
    if (!metAt.has(base)) metAt.set(base, Date.now());
    const command = await fetchStart(repo.root);
    const last = join(repo.gitDir, 'FETCH_HEAD');
    // One of another branch alone says nothing of main.
    const fetched = (statSync(last, { throwIfNoEntry: false })?.mtimeMs ?? 0) > (metAt.get(base) as number) && (!ownMain || readFileSync(last, 'utf8').includes(`branch '${mainName}' of `));
    return fetched && !command.includes('--unshallow') ? undefined : command;
  };
  /** Said before the advice on a conflict with one of `those`: their branch starts from a commit of main that is not here, and what this branch did to `path` may be on it (#409). */
  const fetchFirst = async (path: string, those: Presence[]): Promise<string | undefined> => {
    if (!ownFork || !(ownCommits.last.has(path) || stack.served(own.branch).some((one) => one.path === path))) return;
    for (const peer of those) {
      const base = theirVersions.get(`${peer.clientId}|${path}`)?.reply.base;
      // One that is here was found by the trial, and kept.
      const fetch = base && sharedSnapshot(path, peer) === undefined && !(await commonBase(repo.root, ownFork, base)) && (await bringing(base));
      if (fetch) return `coop: first run \`${fetch}\`: a teammate's branch starts from a commit of ${mainName} that this clone does not have, and your change may be on it already.`;
    }
  };

  /**
   * For an edit that makes `next` of a file this branch has no commit of, and collides with all of `those`: the lines can be those of the newer main their branches start from, which is no
   * teammate's unmerged work. `sure`: they are, and no line of theirs collides. Not on top of a teammate's work: with that in this branch, merging main can put lines in twice.
   */
  const mainFirst = async (path: string, next: string | null | undefined, those: Presence[]): Promise<{ text: string; sure?: true } | undefined> => {
    if (!those.length || next == null || ownCommits.last.has(path) || stack.adopted(own.branch).length) return;
    const trunk = ownMain ?? 'main';
    // Asked now: main may have been merged since the last scan.
    const fork = await commonBase(repo.root, 'HEAD', trunk);
    for (const peer of those) {
      const reply = theirVersions.get(`${peer.clientId}|${path}`)?.reply;
      if (!fork || !reply?.base || typeof reply.text !== 'string' || sharedSnapshot(path, peer) !== undefined) return;
      const met = await commonBase(repo.root, fork, reply.base);
      const fetch = met ? '' : await bringing(reply.base);
      if (!met) return fetch ? { text: `coop: first run \`${fetch}\`, then \`${mergeMain()}\` (commit first if git asks for it), and make this edit on what that gives: a teammate's branch starts from a commit of ${mainName} that this clone does not have, and the lines it collides with may be ${mainName}'s.` } : undefined;
      if (met !== fork || reply.base === fork || (await commonBase(repo.root, reply.base, trunk)) !== reply.base) return;
      const [was, now, driver] = await Promise.all([checkedOutAt(repo.root, fork, path), checkedOutAt(repo.root, reply.base, path), mergeAttribute(repo.root, path)]);
      if (was === null || now === null) return;
      const [mains, theirs] = await Promise.all([now, reply.text].map(async (text) => (await trialMerge(next, was, text, driver)).conflicts.map((one) => one.theirs.join('\n'))));
      if (!theirs!.length || !theirs!.every((lines) => mains!.includes(lines))) return;
    }
    return { sure: true, text: `coop: stop before editing ${safeName(path)}. This edit, as written, would not merge with ${mainName}: ${mainName} has changed the same lines since this branch left it. Run \`${mergeMain()}\` first (commit first if git asks for it), then make the edit on what that gives. If it is still needed as it is, retry it: it will go through, and the conflict stays for merge time.` };
  };

  /** The text of `path` that both this checkout's version and a teammate's come from; null when there was no such file. */
  const sharedBase = async (path: string, theirs: CodeReply, peer: Presence, startHere = startOf(path)): Promise<string | null> => {
    await lookForGiven(path);
    const snapshot = sharedSnapshot(path, peer);
    if (snapshot !== undefined) return snapshot;
    const old = await replaced(path, peer);
    if (old !== undefined && sameText(old, theirs)) return old;
    // The commit both sides' work started from. Their branch may have left main at a commit
    // this checkout has not fetched: then this checkout's own base is the best guess.
    const { ours, text: atOurs } = await startHere();
    if (!ours) return null;
    const sameMain = !theirs.base || ours === theirs.base;
    const met = sameMain ? ours : await commonBase(repo.root, ours, theirs.base);
    const main = met ?? ours;
    // shortcut: when each merged a newer main into the shared branch on their own, main's lines count as changed on both sides.
    const from = sharedCommit(peer) ?? main;
    const start = from === ours ? atOurs : await checkedOutAt(repo.root, from, path);
    if (sameMain) return start;
    // One side is on a newer main, which may have the other side's work in it (#105): theirs, on the main
    // this branch is on, or this branch's own commits, on the main they are on. Both sides then have that
    // work, and what they come from is the old main with it. Read from content: a squash has no history.
    // HEAD is asked for: a commit since the last scan is one they may have on main already.
    const to = main === ours ? ((await headCommit(repo.root)) ?? ours) : ours;
    const range = `${from}..${to}|${path}`;
    const size = Math.max(start?.length ?? 0, theirs.text.length);
    const large = size > LIMITS.maxCodeBytes;
    let steps = fileStepsOf.get(range);
    if (!steps) {
      if (fileStepsOf.size >= MAX_FILE_STEPS) fileStepsOf.delete(fileStepsOf.keys().next().value as string);
      fileStepsOf.set(range, (steps = fileSteps(repo.root, from, to, path, large ? Math.max(1, Math.floor(MAX_STEPS_BYTES / size) - 1) : undefined)));
      // Read again at the next trial, instead of kept: up to MAX_STEPS_BYTES each.
      if (large) void steps.finally(() => fileStepsOf.delete(range));
    }
    const text = theirs.status === 'deleted' ? null : toLf(theirs.text);
    /** Whether main has something where their branch starts and still today: it may have taken it back (#409). */
    const onMain = async (has: (there: string | null) => boolean | Promise<boolean>): Promise<boolean> => {
      for (const at of [theirs.base, pushed.tip]) if (!at || !(await has(toLf(await checkedOutAt(repo.root, at, path))))) return false;
      return true;
    };
    // Without their main here, a conflict that was told is not taken back for lines that only look alike (#409).
    const share = met === null && toldTrial.has(`${peer.clientId}|${path}`) ? 1 : undefined;
    let base = start;
    // What landed from their branch as another commit, for a revert of it: to git it is still theirs to bring, and comes back with their branch. Merged as it was, it stays out.
    const landed: { before: string | null; after: string | null }[] = [];
    const asItWas = peer.commits?.some((one) => mainCommits.commits.has(one));
    /** `text` without what `one` did to it; undefined when later lines are in the way. */
    const without = async (text: string | null, one: { before: string | null; after: string | null }): Promise<string | null | undefined> => {
      if (text === one.after) return one.before;
      if (text === null || one.before === null || one.after === null) return undefined;
      const undone = await mergeFile(text, one.after, one.before);
      return undone.conflicts ? undefined : undone.merged;
    };
    for (const { commit, before, after } of await steps) {
      const key = `${peer.clientId}|${peer.branch}|${path}|${commit}`;
      // About 45 ms each for 3 MB: hooks are answered in between.
      if (large) await new Promise(setImmediate);
      const [was, now] = [toLf(before), toLf(after)];
      // Not known here, their main has the file unless it is new on their branch: a commit that left it otherwise is not on it (#623).
      const had = (met !== null || (after === null) === (theirs.status === 'added')) && (seenIn.has(key) || carries(was, now, text, share));
      // As they say, which is how git sees it, whatever became of those lines. shortcut: one that a merge brought here is told by its text only, see `fileSteps`.
      const onTheirs = theirs.merged !== undefined && (await once(inCommits, `${commit}..${theirs.merged}`, async () => (await gitResult(repo.root, ['merge-base', '--is-ancestor', commit, theirs.merged as string])).code === 0));
      // With their main here, that says whether a commit is on it: the same lines in their text can be their own.
      if (!onTheirs && (!had || (met === ours && !(await onMain((there) => carries(was, now, there)))))) {
        // They may have changed those lines since: then all of this branch up to here has to be on main, since of an earlier commit it may have only a part.
        const [upTo, first] = [`${range}|${commit}|${theirs.base}|${pushed.tip}`, toLf(start)];
        if (met === ours && !allOnMain.has(upTo)) allOnMain.set(upTo, await onMain(async (there) => there === now || (there !== null && now !== null && carries(first, now, there) && (await mergeFile(there, first ?? '', now)).merged === there)));
        if (allOnMain.get(upTo)) base = after;
        for (const one of asItWas ? [] : landed.filter((one) => !carries(one.before, one.after, now))) {
          if ((await without(before, one)) !== after) continue;
          base = (await without(base, one)) ?? base;
          landed.splice(landed.indexOf(one), 1);
        }
        continue;
      }
      seenIn.add(key);
      landed.push({ before, after });
      if (base === before || base === null || before === null || after === null) base = after;
      else {
        const merged = await mergeFile(base, before, after);
        base = merged.conflicts ? after : merged.merged;
      }
    }
    return base;
  };

  /** Whether their file, built on a version of this branch, is as the main this branch is on has it: theirs landed first, with that version in it, and nothing of it is unmerged (#533). */
  const landedFirst = async (path: string, theirs: CodeReply, peer: Presence, start: ReturnType<typeof startOf>): Promise<boolean> => {
    const version = sharedSnapshot(path, peer);
    if (takenAt(path).length || version === undefined || !sameText((await start()).text, theirs)) return false;
    if (theirs.status !== 'deleted') return true;
    // Main is without the file: it lost it only if it had it when their version was given. A new file of this branch was never there (#581).
    const { fork } = stack.givenElsewhere('', path, snapshotHash(version ?? GONE));
    return fork !== '' && (await fileAt(repo.root, fork, path)) !== null;
  };

  /**
   * Teammates whose version of `path` has nothing this branch lacks, because it landed on the main this branch
   * is on. Only from versions already here: a hook never waits for the link to learn it.
   */
  const landedHere = async (path: string): Promise<string[]> => {
    const start = startOf(path);
    const here = async ({ peer, light }: { peer: Presence; light: Light }): Promise<string[]> => {
      const kept = theirVersions.get(`${peer.clientId}|${path}`);
      if (kept?.touchedAt !== light.touchedAt || !kept.reply.ok || kept.reply.base === ownFork) return [];
      if (sharedSnapshot(path, peer) !== undefined) return (await landedFirst(path, kept.reply, peer, start)) ? [peer.clientId] : [];
      const on = `${ownFork}|${head}`;
      let known = landedOn.get(kept.reply);
      if (known?.on !== on) landedOn.set(kept.reply, (known = { on, here: sameText(await sharedBase(path, kept.reply, peer, start), kept.reply) }));
      return known.here ? [peer.clientId] : [];
    };
    return (await Promise.all(sharingOn(path).map(here))).flat();
  };

  /** `landedHere` for a hook: what is known by `deadline`. The rest is worked out behind it, for the next call. */
  const noteLanded = (paths: Iterable<string>, deadline: Promise<void>, note: (id: string, path: string) => void): Promise<void> => {
    const look = async () => {
      await Promise.all([...paths].map(async (path) => (await landedHere(path)).forEach((id) => note(id, path))));
    };
    return Promise.race([look().catch((error) => log(`could not tell what of teammates' work is on main: ${String(error)}`)), deadline]);
  };

  /**
   * What a merge with a teammate's version starts from. On a file built on a third one's, `coop restack` will take
   * that version as the base (#173), against a main with both in it: so does the trial, where the two merge.
   */
  const sidesOf = async (path: string, theirs: CodeReply, peer: Presence, start = startOf(path)): Promise<{ base: string | null; theirs: string | null }> => {
    const base = await sharedBase(path, theirs, peer, start);
    const text = theirs.status === 'deleted' ? null : theirs.text;
    if (await landedFirst(path, theirs, peer, start)) return { base: text, theirs: text };
    const [item] = takenAt(path);
    const below = item && item.hash !== GONE_HASH ? stack.snapshot(item.baseHash) : null;
    if (below === null || base === null || text === null || base === below || text === base || sharedSnapshot(path, peer) !== undefined) return { base, theirs: text };
    const both = await mergeFile(below, base, text);
    return both.conflicts ? { base, theirs: text } : { base: below, theirs: both.merged };
  };

  /**
   * `readOwn` for the trials that go on together, each of which asks for every file: up to seconds of looks at the disk. What is kept is the
   * text, never that a path is safe to open, and only until this turn of the event loop ends: who waited for a write goes on in a later one.
   */
  let ownNow: Map<string, ReturnType<typeof readOwn>> | undefined;
  const readOwnNow = (path: string): ReturnType<typeof readOwn> => {
    if (!ownNow) process.nextTick(() => (ownNow = undefined));
    ownNow ??= new Map();
    const here = ownNow.get(path) ?? readOwn(path);
    ownNow.set(path, here);
    return here;
  };

  /** By teammate with more than MAX_TOGETHER files: the last merge of `together`. Trials whose files come meanwhile wait for its end, and are one merge then. */
  const lastJoined = new Map<string, Promise<void>>();

  /**
   * What git makes of everything that this checkout, with `edit` in it, and `peer` changed (#297). Asked where one side deleted a file,
   * which git may take for one it moved. Undefined when that is not known by the `deadline`, or not every file can be had: with `trial`, the
   * start of the trial it is for, those of the name of the one in `edit` are enough, and one that is not given and that this checkout has too is left out.
   */
  const together = (peer: Presence, deadline: Promise<void>, edit?: { path: string; text: string | null }, trial?: ReturnType<typeof startOf>): Promise<Together | undefined> => {
    // Their board can be newer than the one that the caller asked them for a file from: a file that is gone comes after the look that found where it went (#627).
    peer = peers.get(peer.clientId) ?? peer;
    const [mine, all] = [own.lights, peer.lights].map((lights) => lights.filter((light) => light.kind === 'edit' && !secretFile(light.path))) as [Light[], Light[]];
    const named = (light: Light): number => Number(basename(light.path) === basename(edit?.path ?? ''));
    // shortcut: of more than MAX_TOGETHER files, those of the same name first: past these, one moved and renamed is stopped and held for once, and no lost import is told.
    const lights = all.length > MAX_TOGETHER ? [...all].sort((a, b) => named(b) - named(a)).slice(0, MAX_TOGETHER) : all;
    const look = async () => {
      // A list as long as it can be has lost some.
      if (!trial && (lights !== all || own.lights.length >= LIMITS.maxLights)) return undefined;
      const [start, replies] = await Promise.all([trial ? trial().then(({ ours }) => ours) : freshCommits(), Promise.all(lights.map((light) => theirVersion(peer, light)))]);
      // A file that is never sent is no news to git. Any other without an answer may be the very one that was moved, unless it is here.
      if (!start || replies.some((reply, i) => !reply.ok && !NEVER_SENT.test(reply.error) && !(trial && existsSync(join(repo.root, lights[i]?.path ?? ''))))) return undefined;
      const large = (some: (CodeReply | undefined)[]): boolean => some.reduce((sum, reply) => sum + (reply?.text.length ?? 0), 0) > MAX_TOGETHER_BYTES;
      if (large(replies)) return undefined;
      if (lights !== all) await lastJoined.get(peer.clientId);
      const asked = new Map(lights.map((light, i) => [light, replies[i]]));
      // With what else of theirs is here, as other trials asked for it, all those that go on together are one merge, not one each.
      const known = all.map((light) => {
        const kept = theirVersions.get(`${peer.clientId}|${light.path}`);
        return asked.get(light) ?? (kept?.touchedAt === light.touchedAt ? kept.reply : undefined);
      });
      const given = large(known) ? all.map((light) => asked.get(light)) : known;
      const ours = new Map(mine.flatMap(({ path }) => {
        const here = readOwnNow(path);
        return 'error' in here ? [] : [[path, here.text] as const];
      }));
      if (edit) ours.set(edit.path, edit.text);
      const theirs = new Map(given.flatMap((reply, i) => (reply?.ok ? [[all[i]?.path ?? '', reply.status === 'deleted' ? null : reply.text] as const] : [])));
      const reply = replies.find(({ ok }) => ok);
      const base = reply?.base;
      const shared = sharedCommit(peer, reply) ?? [];
      // Their main may have a commit that this checkout has not fetched: its own is then the best guess.
      const common = base && base !== start ? await commonBase(repo.root, start, base) : null;
      const from = base && common ? base : start;
      // What one took from the other is where both start, as in `coop restack`, and no change of either.
      const taken: Together['ours'] = new Map();
      for (const path of shared.length ? [] : new Set([...ours.keys(), ...theirs.keys()])) {
        const version = sharedSnapshot(path, peer);
        const here = ours.has(path) ? { text: ours.get(path) ?? null } : readOwnNow(path);
        if (version === undefined || 'error' in here || (!theirs.has(path) && all.some((light) => light.path === path))) continue;
        taken.set(path, version);
        ours.set(path, here.text);
        if (!theirs.has(path)) theirs.set(path, version);
      }
      const merge = mergeBranches(repo.root, { parents: [start].concat(shared), files: ours }, { parents: [from].concat(shared), files: theirs }, taken.size ? { parents: [common ?? start], files: taken } : undefined);
      if (lights !== all) lastJoined.set(peer.clientId, merge.then(() => {}, () => {}));
      return merge;
    };
    return Promise.race([look(), deadline.then(() => undefined)]).catch((error) => {
      log(`could not merge this branch with ${peer.user}'s: ${String(error)}`);
      return undefined;
    });
  };

  /** `together`, once for each teammate in one look: every call reads all that this checkout changed. */
  const togetherOnce = (deadline: Promise<void>, edit?: () => { path: string; text: string } | undefined) => {
    const asked = new Map<Presence, Promise<Together | undefined>>();
    return (peer: Presence): Promise<Together | undefined> => {
      const all = asked.get(peer) ?? together(peer, deadline, edit?.());
      asked.set(peer, all);
      return all;
    };
  };

  /** Whether one side deleted a file that the other changed: what a side has at a path may then be at another in the merge. */
  const crossed = async (peer: Presence, deadline: Promise<void>): Promise<boolean> => {
    const mine = new Set(own.lights.filter((light) => light.kind === 'edit').map((light) => light.path));
    const both = peer.lights.filter((light) => light.kind === 'edit' && mine.has(light.path));
    return (await Promise.all(both.map(async (light) => !existsSync(join(repo.root, light.path)) || isRecased(light.path) || (await Promise.race([theirVersion(peer, light), deadline]))?.status === 'deleted'))).includes(true);
  };

  /** `deadline`: how long to wait for what git makes of a file that one side deleted, when a hook waits for it: else as long as an answer may take. */
  const tryMerge = (path: string, mine: string | null, theirs: CodeReply, peer: Presence, start = startOf(path), deadline?: Promise<void>): Promise<Trial> =>
    tryInTurn((mine?.length ?? 0) + theirs.text.length, () => tryNow(path, mine, theirs, peer, start, deadline));
  const tryInTurn = byTurns();
  const tryNow = async (path: string, mine: string | null, theirs: CodeReply, peer: Presence, start: ReturnType<typeof startOf>, deadline?: Promise<void>): Promise<Trial> => {
    const [sides, driver, elsewhere] = await Promise.all([sidesOf(path, theirs, peer, start), mergeAttribute(repo.root, path), isElsewhere(theirs.base)]);
    const lost = !!theirs.base && !!ownFork && !(await commonBase(repo.root, ownFork, theirs.base)) && !(await bringing(theirs.base));
    if (elsewhere || lost) notToBuildOn.add(peer.clientId);
    else notToBuildOn.delete(peer.clientId);
    let trial = await trialMerge(mine, sides.base, sides.theirs, driver);
    // From the commit replaced here too, and only to count fewer: what was taken back here is no conflict to git, whatever they made of it since.
    const old = conflictCount(trial) ? await replaced(path, peer) : undefined;
    const again = old === undefined ? trial : await trialMerge(mine, old, theirs.status === 'deleted' ? null : theirs.text, driver);
    if (conflictCount(again) < conflictCount(trial)) trial = again;
    // With something of main that theirs has not, some may be there without the change made here (#385). Not told apart in a file that either took, or on top of a commit that both have: what was taken out here again looks like main's there.
    if (trial.notMine && !takenAt(path).length && sharedSnapshot(path, peer) === undefined && !sharedCommit(peer, theirs)) {
      const { ours, text } = await start();
      const common = text === null ? null : await commonBase(repo.root, ours ?? '', theirs.base);
      if (text !== null && common && common !== ours) for (const one of await trial.notMine(text)) one.main = true;
    }
    // Main has a part of the older branch, and the newer one changed it: git, for which a squash is not that part, starts from where the older one left main (#531).
    const clean = !conflictCount(trial);
    if ((clean || trial.whole === 'deleted-there') && !takenAt(path).length && sharedSnapshot(path, peer) === undefined && !sharedCommit(peer, theirs) && (await replaced(path, peer)) === undefined) {
      const { ours, text } = await start();
      const common = ours && theirs.base && ours !== theirs.base ? await commonBase(repo.root, ours, theirs.base) : undefined;
      const older = common === null ? 'unfetched' : common && (common === ours ? 'mine' : common === theirs.base ? 'theirs' : undefined);
      // Merged as it was, a commit of theirs is where git starts from, also while they have not fetched that main.
      const from = older === 'theirs' ? await checkedOutAt(repo.root, peer.commits?.find((commit) => mainCommits.commits.has(commit)) ?? theirs.base, path) : text;
      // The older branch brought it to main, maybe by moving it, and the newer one took it away there: git stops at the move until the older one has that main (#623).
      const took = from === null && (mine === null) !== (sides.theirs === null);
      // What git makes of it then is not known without that main here, or with another text of it there.
      if (older && took && (older === 'unfetched' || sides.base === null)) return { ...trial, behind: older, at: null };
      if (clean && older && from !== sides.base && (took || conflictCount(await trialMerge(mine, from, sides.theirs, driver)))) {
        trial.behind = older;
        if (older === 'theirs') waitsForMain.add(theirs);
      }
    }
    // One that both have and the base has not may be the same file moved by both.
    // And one that neither has may have two names now, or one, where git stops too (#579).
    const gone = mine === null && theirs.status === 'deleted' && sides.base !== null;
    if (!(trial.whole || gone || (sides.base === null && trial.conflicts.length)) || unclear(path, peer, theirs)) return trial;
    const wait = deadline ?? sleep(CODE_TIMEOUT_MS);
    const all = await together(peer, wait, { path, text: mine }, start);
    if (gone) {
      const split = all?.split.get(path);
      // Where it went may be one that is not read, as an image or a large file is not.
      const unread = (lights: Light[], files?: Map<string, string | null>): boolean => lights.some((light) => light.kind === 'edit' && extname(light.path) === extname(path) && !files?.has(light.path));
      if (split) return { ...trial, whole: 'split', split, at: '' };
      return { ...trial, at: unread(own.lights, all?.ours) || unread(peer.lights, all?.theirs) ? null : '' };
    }
    const placed = all && inMerge(all, path);
    if (!placed || unclear(placed.at, peer, theirs)) return { ...trial, at: all ? (placed?.at ?? '') : null };
    // Who built on the move, or has it from main, and changed the file there has no change to it here on their board: no other trial sees them.
    for (const { peer: other, light } of mine === null ? [] : sharingOn(placed.at)) {
      if (other.lights.some((one) => one.kind === 'edit' && one.path === path)) continue;
      const reply = await Promise.race([theirVersion(other, light), wait]);
      if (!reply?.ok) return { ...trial, at: null };
      // New on their branch, and not taken from there: another file, that only has the name.
      if (reply.status === 'added' && !buildsOn(other).some((on) => on.files.some((file) => file.path === placed.at))) continue;
      if (conflictCount(await trialMerge(placed.text, all.theirs.get(placed.at) ?? null, reply.status === 'deleted' ? null : reply.text, driver))) return { ...trial, at: placed.at };
    }
    // Each side as it has the file, there or here.
    const each = [all.ours, all.theirs].map((side) => side.get(placed.at) ?? side.get(path) ?? '');
    return { conflicts: [], merged: placed.text, moved: { to: placed.at, sides: each }, at: placed.at };
  };

  /** Marks those of a trial that are between the version `path` is built on, another teammate's or from another branch of theirs, and this one. */
  const markTaken = async (path: string, peer: Presence, trial: Trial): Promise<void> => {
    const item = takenAt(path).find((entry) => entry.from !== peer.clientId || hasLeft(peer, path));
    const below = item && item.baseHash !== GONE_HASH ? stack.snapshot(item.baseHash) : null;
    if (item && below !== null) for (const one of (await trial.notMine?.(below)) ?? []) one.taken = item.user;
  };

  /** Asks what the trial at an edit of `path` will ask, before there is one: their version, and of a file they deleted all of theirs, for what git makes of them (#327). */
  const prepareTrial = async (path: string, peer: Presence, light: Light): Promise<void> => {
    const [theirs] = await Promise.all([theirVersion(peer, light), lookForGiven(path)]);
    const mine = readOwn(path);
    // With some edit in it: as it is on main, git deletes it, and nothing more is asked.
    if (theirs.ok && theirs.status === 'deleted' && !('error' in mine) && mine.text !== null) await tryMerge(path, `${mine.text}\n`, theirs, peer);
  };

  /** `startsElsewhere` for a teammate's branch, asked once while no branch moves. */
  const isElsewhere = async (base: string): Promise<boolean> => {
    if (base === ownFork) return false;
    if (startedAtOf.refs !== pushed.refs) startedAtOf = { refs: pushed.refs, known: new Map() };
    return once(startedAtOf.known, `${ownMain}|${base}`, () => startsElsewhere(repo.root, { ref: ownMain, cutFrom }, base, pushed.refs));
  };

  const conflictCount = (trial: Trial): number => (trial.whole ? 1 : trial.conflicts.length);
  const isGenerated = async (path: string, text: string): Promise<boolean> => (await generatedAttribute(repo.root, path)) ?? saysGenerated(path, text);
  /** What has to be done before a trial that is clean is so for git too. */
  const onceOf = ({ behind }: Trial): string | undefined => behind && (behind === 'theirs' ? `they have merged ${mainName}` : `you have ${behind === 'unfetched' ? 'fetched and ' : ''}merged ${mainName} (${mergeMain()})`);
  const mergeMain = (): string => `git merge ${shellPath((ownMain ?? 'main').replace('refs/remotes/', ''))}`;
  /** How many of its conflicts are only between main and their version. */
  const mainsIn = ({ conflicts }: Trial): number => conflicts.filter(({ main }) => main).length;

  /** Each conflict with the declarations of this checkout's file it falls in. */
  const located = (path: string, conflicts: TrialConflict[]): MergeCheckFile['conflicts'] => {
    code?.refresh(path);
    const info = code?.code.file(path);
    return conflicts.map((conflict) => ({ ...conflict, symbols: info && conflict.lines ? symbolsAt(info, [conflict.lines], 4) : [] }));
  };

  /**
   * Try this checkout's copy of `path` against the version of every teammate
   * who shares theirs, and queue for the agents here what they have not been
   * told: that it stopped merging, that it conflicts in more places, that it
   * merges again.
   */
  const runTrials = async (path: string, afterOwnEdit: LocalSession | false = false, atOnce = afterOwnEdit !== false): Promise<void> => {
    // Gone since the last look: when it was moved here, only a new one says where to (#627).
    if (!existsSync(join(repo.root, path)) && !ownGone.has(path) && !hidden.has(path)) await rescan();
    const [on, index] = [branchOnDisk(repo.gitDir), indexStamp(repo.gitDir)];
    const mine = readOwn(path);
    // One that stays empty is tried a little later, or at once when a hook waits for it: its agent has written it.
    if (!atOnce && justEmptied(path, mine)) return queueTrial(path);
    // Without what a rebase has still to bring, it would pass for taken out here. Tried once that ends.
    if ((await stillToCome(repo.root, repo.gitDir)).includes(path)) return;
    const start = startOf(path);
    /** Not compared because of what the file is: said once, instead of passing for a file that merges. */
    const untried = (peer: Presence, why: string): void => {
      const key = `${peer.clientId}|${path}`;
      if (isLockFile(path) && isBinary(why)) {
        // As sure as a trial that fails: news to a later session too, for as long as it holds.
        if (!toldTrial.has(key)) addNotice(`trial|${key}|${++trialSeq}`, noteUntried(path, fromName(peer), why), true);
        toldTrial.set(key, { count: 1, branch: peer.branch, on });
      } else if (isBinary(why) || why.includes('too large')) addNotice(`untried|${key}`, noteUntried(path, fromName(peer), why), isLockFile(path));
    };
    const tryOne = async ({ peer, light }: { peer: Presence; light: Light }): Promise<void> => {
      const key = `${peer.clientId}|${path}`;
      if ('error' in mine) return untried(peer, `your ${safeName(path)} is ${mine.error}`);
      const theirs = await theirVersion(peer, light);
      // Not in their words: this reaches an agent that asked for nothing.
      if (!theirs.ok) return untried(peer, isBinary(theirs.error) ? (theirs.error.includes(FILTERED) ? `${FILTERED}theirs, to coop it is a binary file` : 'theirs is a binary file') : theirs.error.includes('too large') ? 'theirs is too large' : '');
      const shared = sharedSnapshot(path, peer);
      const text = textOf(mine);
      // Of one that git carries over, only a change to it where it is now is news.
      const to = moving.get(key);
      const lights = to ? [own, ...peers.values()].flatMap((one) => one.lights.filter((light) => light.path === to)) : [own.lights, peer.lights];
      const state = `${text}|${theirs.base}|${theirs.status}|${digest(theirs.text)}|${digest(shared === undefined ? '\0' : (shared ?? GONE))}|${takenAt(path)[0]?.baseHash ?? ''}|${ownFork}|${pushed.tip}|${sharedCommit(peer, theirs) ?? ''}|${mine.text !== null && theirs.status === 'modified' ? '' : digest(JSON.stringify(lights))}`;
      if (triedAt.get(key) === state) return;
      // Built on their deletion, and as it was when that was told: the change in it is still to be moved, and that it merges is no news (#327).
      if (shared === null && theirs.status === 'deleted' && toldTrial.get(key)?.text === text) return;
      const trial = await tryMerge(path, mine.text, theirs, peer, start);
      await markTaken(path, peer, trial);
      // Another branch was checked out meanwhile: this is about the one that was left (#338), or half of that: git writes the files first (#343).
      if (branchOnDisk(repo.gitDir) !== on || gitWrites() || indexStamp(repo.gitDir) !== index) return queueTrial(path);
      // As this branch started from it: undone, or another branch was checked out since the last scan. That does not end the conflict (#322).
      if (toldTrial.has(key) && !conflictCount(trial) && !afterOwnEdit && mine.text === (await start()).text) return;
      if (trial.at === undefined) moving.delete(key);
      else moving.set(key, trial.at ?? moving.get(key) ?? '');
      // Tried again at the next look when that was not known in time: until then what was known holds, and nothing is said to merge.
      // Where only a fetch can tell, `state` changes with it.
      if (trial.at !== null || trial.behind) triedAt.set(key, state);
      if (trial.at === null && (moving.get(key) || !conflictCount(trial))) return;
      const report: TrialReport = {
        path,
        user: peer.user,
        ...(peer.as ? { as: peer.as } : {}),
        conflicts: located(path, trial.conflicts).map(({ lines, symbols, main, taken }) => ({ lines, symbols, main, taken })),
        ...(trial.whole ? { whole: trial.whole, unsure: trial.at === null, split: trial.split } : {}),
      };
      const count = trialCount(report);
      if (count && !trial.whole) report.generated = await isGenerated(path, mine.text ?? '');
      // Whether it conflicts shows once main is here: until then `checkAdopted` says what to do.
      if (report.whole === 'deleted-there' && takenAt(path).some((item) => item.from === peer.clientId && hasLanded(peer, item))) return;
      const first = count ? await fetchFirst(path, [peer]) : undefined;
      const places = await trial.places?.().catch(() => undefined);
      const last = toldTrial.get(key);
      // Said on another branch here, it neither ends on this one nor stands for a conflict of this one, unless the file came along as it was or this one was made from it (#338). A detached HEAD is no other branch.
      const told = last && (last.on === on || !last.on || !on || last.text === text || (await cameFrom(repo.root, on)).includes(last.on)) ? last : undefined;
      // What they do on another branch is other work.
      const same = told !== undefined && (told.branch === peer.branch || isDetached(told.branch) || isDetached(peer.branch));
      const mains = mainsIn(trial);
      const main = mains > 0 && mains === count;
      const ours = count - trial.conflicts.filter((one) => one.main || one.taken).length;
      const between = main ? 'main' : count > 0 && ours === 0 ? trial.conflicts[0]?.taken : undefined;
      // More of them are of what was changed here than was told, or none any more: news, though no conflict was added. A stop does not stand for it: that says how many, not whose.
      const moreThan = (was?: number) => count > 0 && (ours ? ours > (was ?? count) : was !== 0);
      const turned = same && moreThan(told.ours);
      // A second one right beside one that was told is news too, though git makes one conflict of both (#425). So is that the file is gone, is back, or went elsewhere, which counts as one like any other (#586).
      const names = trial.split?.join('|');
      const other = same && ((count > 0 && (report.whole !== told.whole || names !== told.names)) || (places ?? 0) > (told.places ?? Infinity));
      const before = same ? (turned || other ? 0 : told.count) : undefined;
      // Told again after a restart, for who has not heard of it: to who has, with no more to it than then, it is the same notice.
      const standing = same && told.ours === -1 && count > 0 && count <= told.count && !other && !moreThan(told.was) ? told.state : undefined;
      const word = standing ?? (count > 0 ? digest(JSON.stringify([names ?? text, theirs.status, theirs.text, between])) : '');
      const warned = forewarned.get(key);
      let stopped: LocalSession | undefined;
      // While the file is as it was at the stop, the edit is still to come.
      if (warned && warned.from !== text) {
        forewarned.delete(key);
        // The edit that landed was stopped first, and the stop said what it would lead to. A scan may see it before its hook does.
        if ((afterOwnEdit === warned.s || warned.to === text) && Date.now() - warned.at < FOREWARNED_MS && !turned && count > 0 && count <= warned.count) stopped = warned.s;
      }
      // The way out of a deletion is to build on their restructure: said in full once per teammate to each session.
      const restructure = report.whole === 'deleted-there' && canAdoptFrom(peer, path);
      // So is the way out of two rewrites of the same lines, for the side whose lines are already written. Not of a version that conflicts with main: that is refused. Nor where only line ends differ: neither builds on the other for that.
      const onTop = report.whole !== 'deleted-there' && count > 0 && !mains && !trial.ends && canAdoptFrom(peer, path);
      const after = report.whole !== undefined && (await follows(peer));
      // Taken back while this was tried: `noteTakenBack` has ended what was told by then, and what only a stop said is ended below.
      const undone = !peers.get(peer.clientId)?.lights.some((l) => l.kind === 'edit' && l.path === path);
      if (undone && !stopped) return void triedAt.delete(key);
      const how = { between, main, ends: trial.ends, only: aloneOf(peer, path), movedTo: report.whole === 'deleted-there' ? movedTo(peer, path) : null, after, manifests: manifestsOf(path, peer.lights.filter((other) => other.kind === 'edit').map((other) => other.path)).filter((other) => !unsafeToWrite(other) && !takenElsewhere(peer, other)) };
      const note = count === 0 && last && endsUntold(key) ? undefined : noteTrial(report, before, { ...how, once: onceOf(trial), adopt: restructure || onTop ? 'first' : 'no' });
      const short = restructure || onTop ? noteTrial(report, before, { ...how, adopt: 'again' }) : note;
      // Both hear of it, and one goes on: the one that `answerCode` lets the other build on when both take at once. Of a file deleted here, this one, since the other is told to build on that; what several changed is moved here at once.
      const goesOn = report.whole ? report.whole === 'deleted-here' && sharingOn(path).length === 1 : clientId > peer.clientId;
      const goOn = onTop && goesOn && config?.shareCode && !stack.adopted(on).length ? noteTrial(report, before, { ...how, adopt: 'theirs' }) : undefined;
      if (count === 0) toldTrial.delete(key);
      else toldTrial.set(key, { count, branch: same && isDetached(peer.branch) ? told.branch : peer.branch, on, ours: note ? (ours < count ? ours : undefined) : told?.ours, text, places, whole: report.whole, names, state: note ? word : told?.state });
      // No news, but it may be at other lines by now: who has yet to hear of it hears where (#343).
      if (!note && count > 0)
        for (const n of notices.filter((one) => one.id.startsWith(`trial|${key}|`))) {
          const now = (adopt: 'first' | 'no' | 'again' | 'theirs', was: string) => noteTrial(report, undefined, { ...how, once: onceOf(trial), adopt }) ?? was;
          n.text = now(restructure || onTop ? 'first' : 'no', n.text);
          if (n.again) n.again.text = now('again', n.again.text);
          if (n.goOn) n.goOn = now('theirs', n.goOn);
        }
      // Known by now: who has yet to hear of it hears it as it is.
      if (trial.at !== null) for (const n of notices) if (n.id.startsWith(`trial|${key}|`)) {
        for (const said of n.again ? [n, n.again] : [n]) said.text = said.text.replace(UNLESS_CARRIED, '');
        if (n.goOn) n.goOn = n.goOn.replace(UNLESS_CARRIED, '');
      }
      if (note) {
        // Only the latest word about a file and a teammate is worth an agent's attention.
        const prefix = `trial|${key}|`;
        notices = notices.filter((n) => !n.id.startsWith(prefix));
        // That a file stopped merging is worth holding an agent that is about to finish; that it merges again, or that a teammate has to follow, is not.
        addNotice(`${prefix}${++trialSeq}`, note, count > 0 && !(after && report.whole !== 'deleted-here'), { ...(short && short !== note ? { again: { topic: `way|${report.generated ? 'generated' : restructure}|${peer.clientId}`, state: '', text: short } } : {}), ...(goOn ? { goOn } : {}), tried: { of: `${on}|${key}`, state: word }, main });
        // A hold that said it in full took its notice away.
        if (standing) for (const s of sessions.values()) if (s.seen.has(`gone-stop|${key}`)) s.seen.add(`notice|${prefix}${trialSeq}`);
        // Nobody else heard the stop: a session is told of what stopped its subagent, as of any note that only that one had (#397).
        if (stopped) {
          markHeard(stopped, notices.slice(-1));
          remember();
        }
      }
      if (undone) noteTakenBack(peers.get(peer.clientId) ?? peer);
      for (const n of notices) if (n.id.startsWith(`trial|${key}|`)) n.first = first;
      // One merge of main ends it for every file and teammate: said once, until then.
      if (trial.behind === 'mine') addNotice(behindId(), noteBehind(path, fromName(peer), mergeMain()));
    };
    // All at once, and each is noted as it comes: a checkout that is slow to answer holds back nobody else's.
    await Promise.all(sharingOn(path).map((one) => tryOne(one).catch((error) => log(`trial merge of ${path} with ${one.peer.user} failed: ${String(error)}`))));
  };

  /** One trial of a file at a time, in the order they were asked for. */
  const trialsFor = (path: string, afterOwnEdit: LocalSession | false = false, atOnce = afterOwnEdit !== false): Promise<void> => {
    const run = (trialQueues.get(path) ?? Promise.resolve())
      .then(() => runTrials(path, afterOwnEdit, atOnce))
      .catch((error) => log(`trial merge of ${path} failed: ${String(error)}`))
      .finally(() => {
        if (trialQueues.get(path) === run) trialQueues.delete(path);
        if (someoneWaits(path)) queueTrial(path, true);
      });
    trialQueues.set(path, run);
    return run;
  };

  /**
   * A trial soon, in the background: its outcome reaches the agents at their next tool call. `theirs`: for a
   * teammate's change, which on a crowded file waits for the next turn: there someone is always changing it.
   */
  const queueTrial = (path: string, theirs = false): void => {
    const crowd = theirs && sharingOn(path, Infinity).length > MAX_TRIAL_PEERS;
    const timer = crowd ? `turn|${path}` : path;
    if (!relay?.connected || trialTimers.has(timer) || sharingOn(path, Infinity).length === 0) return;
    trialTimers.set(
      timer,
      setTimeout(() => {
        trialTimers.delete(timer);
        // Not one that is as on main here now, as on another branch or in a stopped rebase: that says nothing of the conflict.
        if (own.lights.some((light) => light.kind === 'edit' && light.path === path)) void trialsFor(path);
      }, crowd ? Math.max(TRIAL_DEBOUNCE_MS, (turns.get(path)?.at ?? 0) + TURN_MS - Date.now()) : TRIAL_DEBOUNCE_MS),
    );
  };

  /** The file as it would be after the edit a tool call describes, null when it would be gone; undefined when that cannot be told. */
  const afterEdit = (tool: string, input: Record<string, unknown>, current: string | null): string | null | undefined => {
    if (tool === 'Write') return typeof input.content === 'string' || input.content === null ? input.content : undefined;
    const edits = tool === 'Edit' ? [input] : tool === 'MultiEdit' && Array.isArray(input.edits) ? (input.edits as Record<string, unknown>[]) : [];
    if (edits.length === 0 || current === null) return undefined;
    // Claude Code's Edit matches `\n` against a CRLF file and writes CRLF back: do the same, in LF.
    const crlf = lineEnds(current) === 'crlf';
    const lf = (value: unknown): unknown => (crlf && typeof value === 'string' ? value.replace(/\r\n/g, '\n') : value);
    let text = lf(current) as string;
    for (const edit of edits) {
      const from = lf(edit?.old_string);
      const to = lf(edit?.new_string);
      if (typeof from !== 'string' || typeof to !== 'string' || !from || !text.includes(from)) return undefined;
      text = edit.replace_all === true ? text.split(from).join(to) : text.replace(from, () => to);
    }
    return crlf ? text.replace(/\n/g, '\r\n') : text;
  };

  /**
   * What `file` uses of `source` and is not there any more, or asks for more, between two versions of it. In Go the
   * declaration may be in another file of the package by now, in the others in any: those that `peer` changed are asked for too.
   * `tree`: the files as they are to be, where that is not as they are here.
   */
  const misfit = async (graph: LocalGraph, file: { path: string; text: string }, source: string, was: string, now: string, uses: ImportInfo[], peer?: Presence, deadline?: Promise<void>, tree?: ReadonlyMap<string, string | null>): Promise<{ missing: string[]; gained: Map<string, string[]> }> => {
    const mine = new Set(own.lights.filter((light) => light.kind === 'edit' && !tree).map((light) => light.path));
    /** The texts `path` can have in the merge: `LocalGraph.gives` asks for them. */
    const versions = async (path: string): Promise<string[] | null> => {
      if (path === source) return [now];
      if (tree?.has(path)) return [tree.get(path) ?? []].flat();
      const light = peer?.lights.find((one) => one.kind === 'edit' && one.path === path);
      const reply = light && (await Promise.race([theirVersion(peer as Presence, light), deadline]));
      if (light ? !reply?.ok || reply.truncated || reply.path !== path : (peer?.lights.length ?? 0) >= LIMITS.maxLights) return null;
      const here = light && !mine.has(path) ? { text: null } : readOwn(path);
      if ('error' in here || (!light && here.text === null)) return null;
      return [here.text, reply?.status === 'deleted' ? null : reply?.text].filter((text) => typeof text === 'string');
    };
    // A function that takes or gives another type now leads to this one no more.
    if (/\.[cm]?tsx?$/.test(source)) {
      const holds = await Promise.all(uses.map((item) => graph.leads(item, versions)));
      uses = uses.filter((_, i) => holds[i]);
    }
    const missing: string[] = [];
    for (const name of graph.removed(source, was, now, uses)) {
      if (await graph.inheritsField(source, name, uses, versions)) continue;
      const found = uses.filter((item) => item.imported === name);
      const behind = found.every((item) => item.indirect) ? found.flatMap((item) => item.index ?? []) : graph.isOpen(source, now) ? [{ path: source, name }] : [];
      // With a file that one side moved and the other changed, git may have any of them at another path.
      if (behind.length && peer && (await crossed(peer, deadline as Promise<void>))) continue;
      const given = await Promise.all(behind.map((index) => graph.gives(index, versions, peer?.lights.map((light) => light.path) ?? [])));
      if (!behind.length || given.includes(false)) missing.push(name);
    }
    // An argument too many is told only of what `coop adopt` takes, and never of JavaScript: there, and through `require`, it is no error.
    const gained = graph.gained(source, was, now, uses, tree && !/\.[cm]?jsx?$/.test(file.path) && !/\brequire\(/.test(file.text));
    if (!movesFreely(source) || (!missing.length && !gained.size)) return { missing, gained };
    const theirs = new Map(tree);
    const lost = missing.map((name) => name.replace(/\(.*/s, ''));
    const hit = uses.filter((item) => lost.includes(item.imported) || gained.has(item.imported));
    const roots = new Set(hit.flatMap((item) => [item.imported, ...(item.via ?? []).map((at) => at.name), ...(item.heir?.bases ?? []), ...(item.through ? [item.through] : []), ...(item.beside ?? []).map((type) => type.replace(/^([^\p{Lu}.][^.]*\.)+/u, ''))]).map(rootSymbol));
    /** A member of the same name: of a type it extends or a trait, or in C# an extension method. */
    const lastOf = (name: string) => name.slice(name.lastIndexOf('.') + 1);
    /** A new file names its types alone: an extension method or a trait's is not on the board. */
    const hidden = /\.(cs|rs)$/.test(source) && missing.some((name) => name.includes('.'));
    const lasts = new Set([...hit.map((item) => lastOf(item.imported)), ...[...gained.values()].flat().map((part) => part.replace(/\(.*/s, ''))]);
    const folders = new Set([source, ...hit.flatMap((item) => (item.via ?? []).map((at) => at.path))].map(packageFolder));
    const anywhere = !source.endsWith('.go');
    const wildcard = missing.some((name) => !name.includes('.') && !name.endsWith(')')) && graph.rustWildcard(file.path, source, now);
    const asked = (peer?.lights ?? []).filter((light) => {
      if (light.kind !== 'edit' || (extname(light.path) !== extname(source) && !rewrites(light.path, source)) || light.path === file.path || !(anywhere || folders.has(packageFolder(light.path)))) return false;
      // Rust: the modules a path goes through say what is in them.
      if (source.endsWith('.rs') && (holdsModule(light.path, source) || hit.some((item) => [item.from, ...(item.globs ?? [])].some((from) => graph.code.resolve(file.path, from) === light.path)))) return true;
      // A file can pass on a name with only a change to an import, which the board lists at the top level.
      if (wildcard && light.symbols?.includes(TOP_LEVEL)) return true;
      return light.path === source || !light.symbols || light.symbols.length >= LIMITS.maxSymbols || light.symbols.some((name) => roots.has(rootSymbol(name)) || (anywhere && lasts.has(lastOf(name))) || (hidden && !name.includes('.') && !graph.code.has(light.path)));
    });
    const unknown = { missing: [], gained: new Map<string, string[]>() };
    if (asked.length > MAX_STOP_TRIALS) return unknown;
    const replies = await Promise.all(asked.map((light) => Promise.race([theirVersion(peer as Presence, light), deadline])));
    for (const [i, light] of asked.entries()) {
      const reply = replies[i];
      if (!reply?.ok || reply.truncated) return unknown;
      theirs.set(light.path, reply.status === 'deleted' ? null : reply.text);
    }
    const settled = (names: string[], asks?: Map<string, string[]>) => graph.settled(file.path, file.text, source, names, uses, theirs, mine, asks);
    const still = new Set(settled([...gained.keys()], gained));
    return { missing: settled(missing), gained: new Map([...gained].filter(([name]) => still.has(name))) };
  };

  /** `LocalGraph.undeclared`, without what was gone already where `other` started: what main took out is no change of theirs. */
  const undeclaredBy = async (graph: LocalGraph, path: string, merged: string, side: string, other: string, start: () => Promise<string | null>): Promise<string[]> => {
    const names = graph.undeclared(path, merged, side, other).filter((name) => name.length <= LIMITS.maxSymbolLength && !credentialShaped(name));
    const before = names.length ? graph.undeclared(path, merged, (await start()) ?? '', other) : [];
    return names.filter((name) => before.includes(name));
  };

  /** `path` as their branch had it before they changed it, by the commit that a `reply` of theirs starts from. */
  const startOfTheirs = async (path: string, peer: Presence, reply: CodeReply): Promise<string | null> => sharedSnapshot(path, peer) ?? (reply.base ? fileAt(repo.root, reply.base, path) : null);

  const isAtWork = (peer: Presence): boolean => peer.lights.some((light) => light.kind === 'edit' && light.touchedAt > serverNow() - DONE_AFTER_MS);

  /** Whether `text` has a line with this name (`load`, `Doc.title`, `open(id)`) that `theirs` has not, or has it once more. */
  const addsLine = (name: string, text: string, theirs: string): boolean => {
    const word = name.replace(/\(.*/s, '').split('.').at(-1) as string;
    const lines = (of: string) => toLf(of).split('\n').filter((line) => line.split(/[^\p{L}\p{N}_$]+/u).includes(word));
    const left = lines(theirs);
    return lines(text).some((line) => !left.includes(line) || !left.splice(left.indexOf(line), 1));
  };

  /** Of a `cart.py` they deleted, the `cart/__init__.py` of theirs that its importers get instead, where its text says all that it gives. */
  const packageFor = async (peer: Presence, source: string): Promise<CodeReply | null> => {
    const light = source.endsWith('.py') && peer.lights.length < LIMITS.maxLights && peer.lights.find((one) => one.kind === 'edit' && one.path === source.replace(/\.py$/, '/__init__.py'));
    const reply = light ? await theirVersion(peer, light) : null;
    // `lazy_import(globals(), ...)` may give it any name.
    return !reply?.ok || reply.truncated || reply.status === 'deleted' || dirname(reply.path) !== source.slice(0, -'.py'.length) || /\b(globals|locals|vars)\(\)|\bsys\.modules\b|\bexec\(/.test(reply.text) ? null : reply;
  };

  /**
   * A clean text merge can still remove a name this edit needs. Check the
   * proposed text first, then recent consumers in case the rename came later.
   * Only ask for directly imported files that a sharing peer actually changed.
   */
  const findBrokenImports = async (deadline: Promise<void>, edit?: { path: string; tool: string; call: Record<string, unknown> }): Promise<BrokenImport[]> => {
    const graph = code;
    if (!graph) return [];
    const mine = new Set(own.lights.filter((l) => l.kind === 'edit').map((l) => l.path));
    const sources = new Set<string>();
    /** Those that either side deleted, as each file of a folder that was moved. */
    const gone = new Set(ownGone);
    for (const peer of peers.values()) {
      if (!peer.online || !peer.code) continue;
      for (const light of changesOf(peer)) {
        if (light.kind !== 'edit' || light.path === edit?.path) continue;
        sources.add(light.path);
        if (theirVersions.get(`${peer.clientId}|${light.path}`)?.reply.status === 'deleted') gone.add(light.path);
      }
    }
    if (!sources.size && !(edit && sharingOn(edit.path).length)) return [];
    const recent = own.lights.filter((l) => l.kind === 'edit' && l.path !== edit?.path).sort((a, b) => b.touchedAt - a.touchedAt);
    // `sources` has the files here that a teammate moved: from their new place, what they import may be elsewhere.
    const names = (path: string) => graph.code.uses(path).some((id) => sources.has(splitNodeId(id).path));
    /** Uses what names something of theirs: a component whose props they declare. */
    const through = (path: string) => graph.code.uses(path).some(names);
    const near = recent.map((l) => l.path).filter((path) => sources.has(path) || graph.code.reaches(path, sources) || names(path));
    // In Go, Java and C# every file of the package is: those that name nothing of theirs come last (#389).
    const rest = new Set(near.filter((path) => (path.endsWith('.go') || byNamespace(path)) && !names(path)));
    // At an edit that would double the time it takes to choose: 10 ms more with 100 changed files.
    if (!edit) for (const { path } of recent) if (!near.includes(path) && through(path)) rest.add(path);
    // A folder that was moved would take every place: its files have their own, after the others (#623).
    const consumers = [false, true].flatMap((moved) => [...near.filter((path) => !rest.has(path)), ...rest].filter((path) => gone.has(path) === moved).slice(0, MAX_STOP_TRIALS));
    if (edit) consumers.unshift(edit.path);
    const checks: Promise<BrokenImport[]>[] = [];
    const pending = new Map<string, Promise<{ was: string; reply: CodeReply } | null>>();
    let [asked, bare] = [0, 0];
    let next: { path: string; text: string } | undefined;
    const [mergeAfter, mergeNow] = [togetherOnce(deadline, () => next), togetherOnce(deadline)];
    // An edit of a file that is here, and that they have not touched, decides nothing about what git makes of the others: those are looked for in the merge without it, which may be there already (#325).
    const mergeFor = (consumer: string, peer: Presence) =>
      (consumer === edit?.path || (edit && !existsSync(join(repo.root, edit.path))) || peer.lights.some((light) => light.path === edit?.path) ? mergeAfter : mergeNow)(peer);
    /** Past the deadline, as their board says. */
    const comesAfter = (peer: Presence): Promise<boolean> => Promise.race([follows(peer), deadline.then(() => pathTo(peer.clientId, clientId) !== null)]);
    const looked = new Set<string>();
    /** Once for each file and teammate: what the file imports and the merge does not have. */
    const lookFor = async (consumer: string, peer: Presence): Promise<BrokenImport[]> => {
      const key = `${peer.clientId}|${consumer}`;
      if (movesFreely(consumer) || looked.has(key)) return [];
      looked.add(key);
      const all = await mergeFor(consumer, peer);
      const lost = all ? await leadNowhere(graph, all, consumer, 'ours', peer, next?.path) : [];
      const after = lost.length > 0 && (await comesAfter(peer));
      return lost.map(({ source, at }) => ({ consumer, source, peer, missing: [''], movedTo: movedTo(peer, source), adoptable: canAdoptFrom(peer, at ?? source), ...(at ? { at } : {}), ...(after ? { follows: true as const } : {}) }));
    };
    for (const consumer of consumers) {
      if (!graph.isSupported(consumer) || unsafeToWrite(consumer)) continue;
      // One they moved: from where it is on their branch, what it imports may be elsewhere.
      for (const { peer, light } of sharingOn(consumer)) checks.push(Promise.race([theirVersion(peer, light), deadline]).then((reply) => (reply?.status === 'deleted' ? lookFor(consumer, peer) : [])));
      const disk = readOwn(consumer);
      if ('error' in disk) continue;
      const text = consumer === edit?.path ? afterEdit(edit.tool, edit.call, disk.text) : disk.text;
      // One that is gone here may have moved. That is for the end of the turn: at every edit it would take one more merge of all that both changed.
      if (text === undefined || (edit && text === null) || Buffer.byteLength(text ?? '') > LIMITS.maxCodeBytes) continue;
      // Of its own names, those that their version of this very file has no more (#600), also when one of the two moved it (#628).
      for (const { peer, light } of sharingOn(consumer)) {
        checks.push(Promise.race([theirVersion(peer, light), deadline]).then(async (reply) => {
          if (!reply?.ok || reply.truncated) return [];
          const { merged, moved } = await tryMerge(consumer, text, reply, peer, undefined, deadline);
          const at = moved?.to ?? consumer;
          const [ours = '', theirs = ''] = moved?.sides ?? [text ?? '', reply.text];
          const missing = merged === undefined ? [] : await undeclaredBy(graph, at, merged, ours, theirs, () => startOfTheirs(consumer, peer, reply));
          const source = reply.status === 'deleted' ? at : consumer;
          return missing.length ? [{ consumer: text === null ? at : consumer, source, peer, missing, adoptable: canAdoptFrom(peer, source), ...((await comesAfter(peer)) ? { follows: true as const } : {}) }] : [];
        }));
      }
      if (!text) continue;
      if (consumer === edit?.path) next = { path: consumer, text };
      const uses = graph.imports(consumer, text, [], false, sources);
      // One it takes no name of matters only if they deleted it: during an edit nobody is asked for that, and these are counted apart (#368).
      if (!edit) for (const source of graph.lost(consumer, text, new Set(sources.keys()), [consumer])) if (!uses.has(source) && !movesFreely(source)) uses.set(source, []);
      for (const [source, imports] of uses) {
        if (!sources.has(source) || unsafeToWrite(source)) continue;
        const here = readOwn(source);
        if ('error' in here || here.text === null) continue;
        const local = here.text;
        for (const { peer, light } of sharingOn(source)) {
          // Of one that either took, both start from that version.
          const taken = sharedSnapshot(source, peer);
          if (taken === null || unclear(source, peer)) continue;
          const key = `${peer.clientId}|${source}`;
          let version = pending.get(key);
          if (!version) {
            // Of one that this checkout changed too, the trials have asked for theirs already.
            if (!mine.has(source) && (imports.length ? ++asked : ++bare) > (edit ? MAX_IMPORT_SOURCES : MAX_STOP_TRIALS)) continue;
            version = theirVersion(peer, light).then(async (reply) => {
              if (!reply.ok || reply.truncated || reply.status === 'added' || reply.path !== source) return null;
              const instead = reply.status === 'deleted' && !mine.has(source) ? await packageFor(peer, source) : null;
              if (instead) reply = instead;
              if (reply.status === 'deleted' && !movesFreely(source)) return { was: local, reply };
              // When both branches edit the provider, neither copy alone tells us its merged exports.
              if (mine.has(source)) return null;
              // An older branch may simply never have had a name introduced on main: what counts is the file where theirs started.
              const was = taken ?? (reply.base === ownBase ? local : reply.base ? await fileAt(repo.root, reply.base, source) : null);
              return was === null ? null : { was, reply };
            });
            pending.set(key, version);
          }
          const dropped = (reply?: CodeReply) => reply?.status === 'deleted' && !movesFreely(source);
          checks.push(Promise.race([version, deadline]).then((found) => (dropped(found?.reply) ? lookFor(consumer, peer) : [])));
          checks.push(
            Promise.race([version, deadline]).then(async (found) => {
              if (!found) return [];
              const { reply } = found;
              let [was, there] = [found.was, reply.text];
              // `from shop.cart import total` may be the module cart/total.py by now.
              const isModule = (name: string) => reply.path !== source && ['.', '/'].some((end) => peer.lights.some(({ path }) => path.startsWith(`${dirname(reply.path)}/${name}${end}`)));
              const told = (names: string[]) => names.filter((name) => name.length <= LIMITS.maxSymbolLength && !credentialShaped(name));
              const how = { consumer, source: reply.path, peer, adoptable: canAdoptFrom(peer, reply.path), ...((await comesAfter(peer)) ? { follows: true as const } : {}) };
              // Where a name is free to be in another file, `settled` looks for it. Of one that is gone, `lookFor` tells all but what comes through an index.
              const against = async (uses: ImportInfo[], as: string, path = consumer): Promise<BrokenImport[]> => {
                const { missing, gained } = await misfit(graph, { path, text: as }, source, was, there, dropped(reply) ? uses.filter((item) => item.index) : uses, peer, deadline);
                return [{ ...how, missing: told(missing).filter((name) => !isModule(name)) }, ...[...gained].map(([of, parts]) => ({ ...how, missing: told(parts), of }))].filter((hit) => hit.missing.length);
              };
              /** Without what their own `version` of the file has on the same lines while they are at work and have not committed `source`: a rename goes through the callers one by one, and those are theirs to bring up to date. */
              const without = async (hits: BrokenImport[], as: string, version: string | null, path = consumer): Promise<BrokenImport[]> => {
                const still = hits.length && version !== null && !light.commit && isAtWork(peer) ? await against(graph.imports(path, version, [], false, new Set([source])).get(source) ?? [], version, path) : [];
                const isTheirs = (of: string | undefined, name: string) => still.some((hit) => hit.of === of && hit.missing.includes(name)) && !addsLine(of ?? name, as, version as string);
                return hits.map((hit) => ({ ...hit, missing: hit.missing.filter((name) => !isTheirs(hit.of, name)) })).filter((hit) => hit.missing.length);
              };
              let hits = await against(imports, text);
              // This branch is on a newer main: what counts is what git makes of that one and theirs. A conflict between the two is theirs to solve, when they merge main.
              if (hits.length && was !== local && (await commonBase(repo.root, ownFork ?? '', reply.base)) === reply.base) {
                const trial = await trialMerge(local, was, there);
                if (conflictCount(trial)) return [];
                [was, there] = [local, trial.merged ?? there];
                hits = await against(imports, text);
              }
              // Changed here too a moment ago, which this checkout's own lights do not say yet.
              if (!hits.length || (reply.base === ownBase && toLf(taken ?? (await checkedOutAt(repo.root, reply.base, source))) !== toLf(local))) return [];
              const all = (await crossed(peer, deadline)) ? await mergeFor(consumer, peer) : undefined;
              const placed = all && inMerge(all, consumer);
              if (placed) return without(await against(graph.mergedImports(placed.at, placed.text, placed.sides, [], placed.from).get(source) ?? [], placed.text, placed.at), placed.text, all.theirs.get(placed.at) ?? (await startOfTheirs(consumer, peer, reply)), placed.at);
              const changed = (by?: Presence) => by?.lights.find((l) => l.kind === 'edit' && l.path === consumer);
              // Taken from a third and left as it was, it is not among their changes: their branch has it as that one does (#364).
              const from = changed(peer) ? undefined : buildsOn(peer).find((on) => on.clientId !== clientId && on.files.some((file) => file.path === consumer));
              const holder = from ? peers.get(from.clientId) : peer;
              const both = changed(holder);
              if (!holder || !both) return from ? hits : without(hits, text, await startOfTheirs(consumer, peer, reply));
              // They changed the consumer too, and may have brought these very lines up to date: what counts is what the merge makes of it.
              const theirs = await Promise.race([theirVersion(holder, both), deadline]);
              if (!theirs?.ok || theirs.truncated) return from ? hits : [];
              const { merged } = await tryMerge(consumer, text, theirs, holder, undefined, deadline);
              return without(merged === undefined ? hits : await against(graph.mergedImports(consumer, merged, [text, theirs.text]).get(source) ?? [], merged), merged ?? text, theirs.text);
            }),
          );
        }
      }
    }
    const found: BrokenImport[][] = [];
    // What is found later is told at the end of the turn: past the deadline the hook may be gone.
    await Promise.race([Promise.all(checks.map(async (check, i) => void (found[i] = await check))), deadline]);
    return found.flat();
  };

  /** `LocalGraph.nowhere`, where it is clear what both start from. `edited`: a file about to change, which can give what is looked for. */
  const leadNowhere = async (graph: LocalGraph, all: Together, consumer: string, whose: 'ours' | 'theirs', peer: Presence, edited?: string): Promise<{ source: string; at?: string }[]> => {
    const changed = [...peer.lights, ...own.lights].map((light) => light.path).concat(edited ?? []);
    if (!graph.nowhere(all, consumer, whose, changed, null).length) return [];
    const base = ownBase && (await fileAt(repo.root, ownBase, consumer));
    return graph.nowhere(all, consumer, whose, changed, base).filter(({ source }) => !unclear(source, peer));
  };

  /** An extra look that must never cost the agent its tool call: any failure is "nothing to say". */
  const checkImports = (deadline: Promise<void>, edit?: { path: string; tool: string; call: Record<string, unknown> }): Promise<BrokenImport[]> =>
    findBrokenImports(deadline, edit).catch((error) => {
      log(`could not check imports against teammates' versions: ${String(error)}`);
      return [];
    });

  /**
   * The other direction (#72, #75): this branch is built on a teammate's, so it merges second and
   * theirs cannot follow it. What of their unmerged work does not fit this checkout: files whose
   * version here was not taken from theirs as it is now and does not merge with it (`unfit`; the conflicts
   * that are there without the change made here are not counted: between main and theirs, #349), and
   * files of theirs not in this tree that use names this checkout's version removed, or functions
   * of which it now requires a prop or a parameter they do not give (#85) (`hits`).
   * On a branch that is not built on theirs, only the hits, and only of a teammate who seems done (#107);
   * and, done or not, the files changed here that they deleted (#224).
   * `added`: tests they added that are not here and use a declaration changed here, though its name still fits (#236).
   * Fails open, like checkImports.
   */
  const checkAbove = async (deadline: Promise<void>): Promise<{ hits: BrokenImport[]; unfit: Unfit[]; added: Added[] }> => {
    const graph = code;
    const base = ownBase;
    const taken = stack.adopted(own.branch);
    const found = { hits: [] as BrokenImport[], unfit: [] as Unfit[], added: [] as Added[] };
    if (!base || config?.adopt !== true) return found;
    const mine = new Set(own.lights.filter((l) => l.kind === 'edit').map((l) => l.path));
    const before = new Map<string, Promise<string | null>>();
    const checks: Promise<void>[] = [];
    const deleted = new Set([...mine].filter((path) => !movesFreely(path) && (!existsSync(join(repo.root, path)) || isRecased(path))));
    const mergeWith = togetherOnce(deadline);
    const isApart = (peer: Presence) => !taken.some((item) => item.from === peer.clientId);
    /** A file changed here too, or one that uses here what changed here. */
    const matters = (path: string): boolean => mine.has(path) || graph?.code.reaches(path, mine) === true;
    /** One that may use it: this checkout does not have it. */
    const mayUse = (path: string): boolean => graph?.isSupported(path) === true && !graph.code.file(path);
    /**
     * Nothing to compare: it is here as they have it, not touched since it was taken, or here from another teammate, and whether the two fit is between those branches.
     * Not where the branch this one is built on made theirs from the very version that is here: what does not fit is what the two changed in it (#639).
     */
    const settled = (peer: Presence, light: Light): boolean => {
      const items = taken.filter((item) => item.path === light.path);
      const item = items.find(({ from }) => from === peer.clientId);
      return item ? light.touchedAt + CLOCK_MARGIN_MS < item.at + clockOffset : items.length > 0 && (isApart(peer) || takenElsewhere(peer, light.path) !== null);
    };
    // shortcut: of a file that more than MAX_TRIAL_PEERS teammates change, only those whose turn it is; look at all of them if one is missed.
    const gone = own.lights.filter((light) => light.kind === 'edit').flatMap(({ path }) =>
      sharingOn(path).filter(({ peer }) => isApart(peer) && canAdoptFrom(peer, path)).map(async ({ peer, light }) => {
        const reply = await Promise.race([theirVersion(peer, light), deadline]);
        const here = readOwn(path);
        if (!reply?.ok || reply.status !== 'deleted' || reply.path !== path || 'error' in here) return;
        const { whole, at } = await tryMerge(path, here.text, reply, peer, undefined, deadline);
        if (whole === 'deleted-there') found.unfit.push({ peer, path, whole, unsure: at === null, count: 1, apart: true });
      }),
    );
    // A file added here to a folder that they renamed: git stops, and leaves it to a person to say where it goes.
    const stranded = [...peers.values()].filter((peer) => peer.online && peer.code && isApart(peer)).map(async (peer) => {
      const all = (await crossed(peer, deadline)) ? await mergeWith(peer) : undefined;
      for (const [path, to] of all?.moved ?? []) if (all?.conflicts.has(to) && all.ours.get(path) != null && !all.theirs.has(path) && canAdoptFrom(peer, path)) found.unfit.push({ peer, path, to, whole: 'deleted-there', count: 1, apart: true });
    });
    // Only so many files are read: those of the branch this one is built on first, and of each side those that matter, then those that may.
    const files: { peer: Presence; light: Light; apart: boolean; rank: number }[] = [];
    // The latest first: of many with the same file, the one that `followable` names has to be among those read.
    const changedAt = (peer: Presence): number => Math.max(0, ...peer.lights.map((light) => light.touchedAt));
    for (const peer of [...peers.values()].sort((a, b) => changedAt(b) - changedAt(a))) {
      if (!peer.online || !peer.code) continue;
      const apart = isApart(peer);
      if (apart && (!mine.size || isAtWork(peer))) continue;
      for (const light of changesOf(peer)) {
        if (light.kind !== 'edit' || (apart && !graph?.isSupported(light.path)) || settled(peer, light)) continue;
        files.push({ peer, light, apart, rank: (apart ? 3 : 0) + (matters(light.path) ? 0 : mayUse(light.path) ? 1 : 2) });
      }
    }
    for (const { peer, light, apart } of files.sort((a, b) => a.rank - b.rank)) {
      // shortcut: only the first MAX_STOP_TRIALS files are read; raise it if a larger change is missed.
      if (checks.length >= MAX_STOP_TRIALS) break;
      if (unsafeToWrite(light.path) || (apart && !canAdoptFrom(peer, light.path))) continue;
      checks.push(
        Promise.race([theirVersion(peer, light), deadline]).then(async (reply) => {
          const { hits } = found;
          if (!reply?.ok || reply.truncated || reply.path !== light.path) return;
          const item = taken.find((entry) => entry.path === light.path && entry.from === peer.clientId);
          let text = reply.text;
          let sides = [text];
          let isNew = false;
          if (item?.hash !== (reply.status === 'deleted' ? GONE_HASH : snapshotHash(reply.text))) {
            const here = readOwn(light.path);
            const shared = await sharedBase(light.path, reply, peer);
            // On the main this branch is on: nothing of it is unmerged, and its callers here are main's.
            if (!item && sameText(shared, reply)) return;
            const start = startOf(light.path);
            const trial = 'error' in here ? null : await tryMerge(light.path, here.text, reply, peer, start, deadline);
            isNew = !apart && shared === null && !('error' in here) && here.text === null;
            // Changed on both sides: what counts is what the merge makes of it.
            text = trial?.merged ?? text;
            if (trial?.merged !== undefined && 'text' in here) sides = [here.text ?? '', reply.text];
            if (trial && conflictCount(trial) > 0 && (apart || hasLeft(peer, light.path))) return;
            // Of one that both took away, the note of its trial says all there is to say.
            if (trial && conflictCount(trial) > 0 && !trial.split) {
              // Theirs as it was taken, on top of this branch's main: where only that conflicts with theirs as it is now, nothing here does.
              const before = item ? asFile(stack.snapshot(item.baseHash) ?? GONE) : null;
              const below = before === null ? [] : await Promise.race([trial.notMine?.(before), deadline]);
              found.unfit.push({ peer, path: light.path, count: trial.conflicts.filter((one) => !one.main && !below?.includes(one)).length, ...(trial.whole ? { whole: trial.whole, unsure: trial.at === null, count: 1 } : {}) });
            }
          }
          if (item || !graph?.isSupported(light.path) || reply.status === 'deleted') return;
          if (isNew && isTest(light.path) && canAdoptFrom(peer, light.path)) {
            const uses: Added[] = [];
            for (const [source, names] of graph.uses(light.path, text, mine)) {
              const changed = own.lights.find((one) => one.kind === 'edit' && one.path === source)?.symbols;
              const used = [...new Set(names)].filter((name) => changed?.some((symbol) => symbolsOverlap(symbol, name)) && name.length <= LIMITS.maxSymbolLength && !credentialShaped(name));
              if (used.length) uses.push({ peer, path: light.path, source, names: used });
            }
            if (uses.length && !(await isMoved(peer, light.path, reply.text, deadline))) found.added.push(...uses);
          }
          const moves = await crossed(peer, deadline);
          const all = moves || graph.lost(light.path, text, deleted, [...mine]).size ? await mergeWith(peer) : undefined;
          for (const { source, at } of all ? await leadNowhere(graph, all, light.path, 'theirs', peer) : []) hits.push({ consumer: light.path, source, peer, missing: [''], adoptable: true, ...(at ? { at } : {}), ...(apart ? { apart } : {}) });
          const placed = moves && all ? inMerge(all, light.path) : undefined;
          if (placed) ({ text, sides } = placed);
          const { at, from } = placed ?? { at: light.path, from: light.path };
          const how = { adoptable: true, ...(apart ? { apart } : {}) };
          const [here = '', other] = sides;
          const gone = other !== undefined && mine.has(from) ? await undeclaredBy(graph, at, text, other, here, () => fileAt(repo.root, base, from)) : [];
          if (gone.length) hits.push({ consumer: light.path, source: mine.has(at) ? at : from, peer, missing: gone, ...how });
          for (const [source, imports] of graph.mergedImports(at, text, sides, mine, from)) {
            if (!mine.has(source)) continue;
            const here = readOwn(source);
            if ('error' in here || (here.text === null && !movesFreely(source))) continue;
            if (!before.has(source)) before.set(source, fileAt(repo.root, base, source));
            const was = await before.get(source);
            if (was == null) continue;
            const fits = await misfit(graph, { path: at, text }, source, was, here.text ?? '', imports, peer, deadline);
            const missing = fits.missing.filter((name) => name.length <= LIMITS.maxSymbolLength && !credentialShaped(name));
            if (missing.length) hits.push({ consumer: light.path, source, peer, missing, ...how });
            for (const [of, parts] of fits.gained) {
              const asked = parts.filter((name) => name.length <= LIMITS.maxSymbolLength && !credentialShaped(name));
              if (asked.length) hits.push({ consumer: light.path, source, peer, missing: asked, ...how, of });
            }
          }
        }),
      );
    }
    // What is found later is told at the next look: past the deadline the hook may be gone, and what it was to say would count as told.
    await Promise.race([Promise.all([...checks, ...gone, ...stranded]), deadline]);
    return found;
  };

  // git asks for half of the larger one: a little more here, since a hold too many costs a turn and one too few the merge.
  const mostlySame = (one: string, other: string): boolean => Math.min(landedScore(null, one, other), landedScore(null, other, one)) >= LANDED;

  /** Whether a test they added is one this branch has had already, which they moved: like one they changed in place, it is no news. */
  const isMoved = async (peer: Presence, path: string, text: string, deadline: Promise<void>): Promise<boolean> => {
    const candidate = (old: string): boolean => old !== path && isTest(old) && extname(old) === extname(path);
    // One of their own that was taken here is no change of theirs any more once they moved it.
    const taken = stack.adopted(own.branch).filter((item) => item.from === peer.clientId && candidate(item.path) && !peer.lights.some((light) => light.kind === 'edit' && light.path === item.path));
    if (taken.some((item) => mostlySame(stack.snapshot(item.hash) ?? '', text))) return true;
    const named = (light: Light): number => Number(basename(light.path) === basename(path));
    const lights = peer.lights.filter((light) => light.kind === 'edit' && candidate(light.path)).sort((a, b) => named(b) - named(a));
    // shortcut: only the first MAX_STOP_TRIALS, those of the same name first; past these, a test moved and renamed is held for once.
    for (const light of lights.slice(0, MAX_STOP_TRIALS)) {
      const gone = await Promise.race([theirVersion(peer, light), deadline]);
      // Out of time: nothing is claimed.
      if (!gone) return true;
      if (gone.ok && gone.status === 'deleted' && mostlySame((await sharedBase(light.path, gone, peer)) ?? '', text)) return true;
    }
    return false;
  };

  /** What a clean merge of the two versions has twice. */
  const twiceIn = (path: string, trial: Trial, mine: string | null, theirs: CodeReply): { twice?: string[] } => {
    const twice = code?.isSupported(path) && trial.merged != null && !conflictCount(trial) ? code.doubled(trial.moved?.to ?? path, trial.merged, trial.moved?.sides ?? [mine ?? '', theirs.text]) : [];
    return twice.length ? { twice } : {};
  };

  const clashIn = (path: string, source: string, peer: Presence, names: string[]): Clash[] => {
    const told = names.filter((name) => name.length <= LIMITS.maxSymbolLength && !credentialShaped(name));
    return told.length ? [{ path, source, peer, names: told, adoptable: canAdoptFrom(peer, source) }] : [];
  };

  /** Go: names that `path` adds to its package and that a sharing teammate adds in another file of it. Fails open, like checkImports. */
  const checkPackage = async (path: string, deadline: Promise<void>, edit?: { tool: string; call: Record<string, unknown> }, since = Infinity): Promise<Clash[]> => {
    const graph = code;
    if (!graph || !path.endsWith('.go')) return [];
    const near = [...peers.values()].flatMap((peer) =>
      peer.online && peer.code ? changesOf(peer).filter((light) => light.kind === 'edit' && light.path !== path && light.path.endsWith('.go') && packageFolder(light.path) === packageFolder(path) && light.touchedAt <= since && !unsafeToWrite(light.path)).map((light) => ({ peer, light })) : [],
    );
    if (!near.length) return [];
    const look = async (): Promise<Clash[]> => {
      const disk = readOwn(path);
      const text = 'error' in disk ? null : edit ? afterEdit(edit.tool, edit.call, disk.text) : disk.text;
      if (!text || Buffer.byteLength(text) > LIMITS.maxCodeBytes) return [];
      const names = graph.adds(path, text);
      // Their lights say what they changed: nobody is asked for a file that has none of these names.
      const asked = near.filter(({ light }) => !light.symbols || light.symbols.length >= LIMITS.maxSymbols || names.some((name) => light.symbols?.includes(name))).slice(0, MAX_IMPORT_SOURCES);
      if (!names.length || !asked.length) return [];
      // A name this file had from the start, or in the version taken from a teammate, may have moved on their side.
      const [item] = takenAt(path);
      const before = item ? (stack.snapshot(item.hash) ?? null) : (await startOf(path)()).text;
      const had = before === null ? [] : graph.adds(path, before);
      const fresh = names.filter((name) => !had.includes(name));
      const found = await Promise.all(
        asked.map(async ({ peer, light }) => {
          const theirs = await theirVersion(peer, light);
          if (!fresh.length || !theirs.ok || theirs.truncated || theirs.status === 'deleted') return [];
          const both = graph.sameInPackage(path, text, fresh, light.path, theirs.text, await sharedBase(light.path, theirs, peer));
          if (!both.length) return [];
          // A name in the version of this file that both branches have, taken from here or in a commit of both, may have moved too.
          const shared = sharedSnapshot(path, peer);
          const commit = shared === undefined ? sharedCommit(peer, theirs) : undefined;
          const common = commit ? await checkedOutAt(repo.root, commit, path) : shared;
          const moved = common ? graph.declares(path, common) : [];
          // One that moved within this file here is in the merge of it all the same.
          const there = both.some((name) => moved.includes(name)) ? peer.lights.find((other) => other.kind === 'edit' && other.path === path) : undefined;
          const version = there && (await theirVersion(peer, there));
          const trial = version?.ok ? await tryMerge(path, text, version, peer) : undefined;
          // Theirs may be this very file, moved.
          const still = trial?.merged && trial.moved?.to !== light.path ? graph.declares(path, trial.merged) : [];
          return clashIn(path, light.path, peer, both.filter((name) => !moved.includes(name) || still.includes(name)));
        }),
      );
      return found.flat();
    };
    return Promise.race([look(), deadline.then((): Clash[] => [])]).catch((error) => {
      log(`could not compare the names of ${path} with teammates': ${String(error)}`);
      return [];
    });
  };

  /** At the end of a turn: the same for every file changed here, of a teammate who changed theirs before. One who came later is told at their edit. */
  const findClashes = async (deadline: Promise<void>): Promise<Clash[]> => {
    const found = await Promise.all(
      own.lights.filter((light) => light.kind === 'edit' && code?.isSupported(light.path)).slice(0, MAX_STOP_TRIALS).map(async ({ path, touchedAt }) => {
        const mine = readOwn(path);
        const same = sharingOn(path).filter(({ light }) => light.touchedAt <= touchedAt).map(async ({ peer, light }) => {
          const theirs = await Promise.race([theirVersion(peer, light), deadline]);
          if (!theirs?.ok || theirs.truncated || 'error' in mine) return [];
          return clashIn(path, path, peer, twiceIn(path, await tryMerge(path, mine.text, theirs, peer, undefined, deadline), mine.text, theirs).twice ?? []);
        });
        return [...(await Promise.all(same)).flat(), ...(await checkPackage(path, deadline, undefined, touchedAt))];
      }),
    );
    return found.flat();
  };

  /**
   * Before an edit is made: would the file still merge with each sharing
   * teammate's version once it is? Put in `forecasts` as it is known; nothing
   * when nobody shares, or the edit cannot be worked out ahead of time.
   * `at`: where the file is here, when this branch moved it. Then only what conflicts is put there.
   */
  const forecastEdit = async (tool: string, input: Record<string, unknown>, path: string, forecasts: Map<string, EditForecast & { from: string; to: string }>, at = path): Promise<void> => {
    const sharing = sharingOn(path);
    if (sharing.length === 0) return;
    const mine = readOwn(at);
    if ('error' in mine) return;
    const next = afterEdit(tool, input, mine.text);
    if (next === undefined || Buffer.byteLength(next ?? '') > largest(path)) return;
    if (at !== path && (mine.text === null || next === null)) return;
    const start = startOf(path);
    // What git makes of a file that was moved is worth half the wait: past it the hook would be left without the rest.
    const half = sleep(TRIAL_WAIT_MS / 2).then(() => undefined);
    const toCome = (await stillToCome(repo.root, repo.gitDir)).includes(at);
    // Each by their own answer: one who does not answer holds up nothing of what is known of the others (#425).
    const unsure = await Promise.all(
      sharing.map(async ({ peer, light }) => {
        const theirs = await theirVersion(peer, light);
        if (!theirs.ok) return;
        const [before, after] = await Promise.all([tryMerge(path, mine.text, theirs, peer, start, half), tryMerge(path, next, theirs, peer, start, half)]);
        // Not known before this side has that main: said so, as of any file they deleted, and not that it merges.
        if (after.behind && after.at === null) {
          if (next === null) return;
          after.whole = 'deleted-there';
        }
        // Their side of the conflicts that were not there before the edit.
        const known = new Set(before.conflicts.map((conflict) => conflict.theirs.join('\n')));
        const added = after.conflicts.filter((conflict) => !known.has(conflict.theirs.join('\n')));
        const grew = after.conflicts.length > before.conflicts.length;
        if (at !== path) {
          // Whether theirs still goes there, with this edit in it, only git can say.
          const all = grew || added.length ? await together(peer, half, { path: at, text: next }, start) : undefined;
          if (all?.moved.get(path) !== at || !all.conflicts.has(at)) return;
        }
        // Past half the wait, or when git fails, there is no answer to this one alone.
        const ask = async (trial: Trial['beside']) => (next === null ? undefined : Promise.race([trial?.(next).catch(() => undefined), half]));
        let alone = added.length && !grew ? await ask(before.beside) : undefined;
        const tell = (rewrite?: EditForecast['rewrite'], unsure = false): void => {
          const beside = grew ? [] : (alone?.conflicts ?? []);
          // A block that reaches over an open conflict is not as they have it.
          const text = `\n${toLf(theirs.text)}\n`;
          // What conflicts already may be what a rebase has still to bring.
          const open = toCome ? before.conflicts.length : 0;
          const shown = beside.length && beside.every((conflict) => text.includes(['', ...conflict.theirs, ''].join('\n'))) ? beside : added;
          forecasts.set(peer.clientId, {
            from: digest(mine.text ?? '\0'),
            to: digest(next ?? '\0'),
            before: conflictCount(before) - open,
            after: (beside.length ? before.conflicts.length + beside.length : conflictCount(after)) - open,
            ...(beside.length ? { count: conflictCount(after) - open } : {}),
            // One of main's is not told from hers once git has made one of both.
            mains: mainsIn(beside.length ? before : after),
            once: onceOf(after),
            ends: after.ends,
            ...(rewrite ? { rewrite } : {}),
            ...(unsure ? { unsure } : {}),
            theirs: shown.flatMap((conflict, i) => (i > 0 && conflict.theirs.length ? ['...', ...conflict.theirs] : conflict.theirs)),
            ...twiceIn(path, after, next, theirs),
            ...(after.whole === 'deleted-here' ? { deletes: true } : {}),
            ...(after.whole === 'deleted-there' ? { gone: true, unsure: after.at === null, movedTo: movedTo(peer, path) } : {}),
          });
        };
        // Told at once: the wait may be over before git answers what more it is asked, for the words above all (#425).
        const found = grew || !added.length || alone?.conflicts.length;
        if (found) tell();
        const more = grew || added.length ? await ask(before.alike) : undefined;
        // Without both answers it is not known that it adds none, and that is said: while someone does not answer, the place is guessed.
        if (!found && !(alone && more)) return () => tell(undefined, true);
        if (more?.conflicts.length) alone = more;
        tell();
        if (after.whole || theirs.status === 'deleted' || !(grew || alone?.conflicts.length)) return;
        // Two additions side by side can be moved apart; a rewrite of the same lines cannot. A file both sides created never merges, wherever its lines are put.
        const sides = await sidesOf(path, theirs, peer, start);
        const on = alone?.conflicts.length ? alone : sides;
        tell(sides.base === null || next === null ? 'mine' : await collision(next, on.base ?? '', on.theirs ?? '', mine.text ?? '').catch(() => undefined));
      }),
    );
    for (const tell of unsure) tell?.();
  };

  /** `path#Symbol`, a path, or a declaration's name that this checkout's graph knows exactly once. */
  const locate = (node: string): { path: string; symbol: string } => {
    const clean = node.trim().replace(/^\.\//, '');
    // First: a file can have a # in its name.
    const isChanged = [...peers.values()].some((peer) => peer.lights.some((light) => light.path === clean)) || own.lights.some((light) => light.path === clean);
    if (!isChanged && clean.includes('#')) return splitNodeId(clean);
    if (isChanged || clean.includes('/')) return { path: clean, symbol: '' };
    const ids = code?.code.find(clean, 2) ?? [];
    return ids.length === 1 && ids[0] ? splitNodeId(ids[0]) : { path: clean, symbol: '' };
  };

  const showCode = async (node: string, from: string, diff: boolean): Promise<ShowResult> => {
    const { path, symbol } = locate(node);
    const blank: ShowResult = { ok: false, user: from, branch: '', path, symbol, diff: false, status: 'modified', text: '', lines: null, truncated: false };
    if (!path) return { ...blank, error: 'say what to show: coop show <file> or <file#Declaration>' };
    if (!relay?.connected) return { ...blank, error: 'not connected to the relay' };
    const peer = checkoutFrom(from, path);
    if (typeof peer === 'string') return { ...blank, error: peer };
    const want: CodeRequest['want'] = symbol ? 'symbol' : diff ? 'diff' : 'text';
    const answer = await askCode(peer, path, symbol, want);
    return {
      ok: answer.ok,
      ...(answer.ok ? {} : { error: answer.error }),
      user: fromName(peer),
      branch: peer.branch,
      path,
      symbol,
      diff: want === 'diff' && answer.status === 'modified',
      status: answer.status,
      ...(answer.status === 'deleted' ? { movedTo: movedTo(peer, path) } : {}),
      text: answer.text,
      lines: answer.lines,
      truncated: answer.truncated,
    };
  };

  const mergeCheck = async (only: string, from: string): Promise<MergeCheckReport> => {
    // In `note` too: the command of 1.4.1 reads only that.
    const failed = (error: string): MergeCheckReport => ({ error, note: error, files: [] });
    if (!relay?.connected) return failed('not connected to the relay');
    await rescan();
    const ids = new Set(called(from).map((peer) => peer.clientId));
    if (from && !ids.size) return failed(nobodyCalled(from));
    const wanted = only.trim().replace(/^\.\//, '');
    const paths = own.lights.filter((light) => light.kind === 'edit' && (!wanted || light.path === wanted)).map((light) => light.path);
    const files: MergeCheckFile[] = [];
    // Who asks has more time for git than a hook, and each file as long as an answer may take (#353).
    const until = Date.now() + 6 * CODE_TIMEOUT_MS;
    const toCome = await stillToCome(repo.root, repo.gitDir);
    for (const path of paths) {
      const start = startOf(path);
      // As `codeLines` cuts them, which is too late for the memory they take until every file is looked at.
      const cut = (lines: string[]) => (lines.length > MAX_CHECK_LINES ? [...lines.slice(0, MAX_CHECK_LINES - 1), `... (${lines.length - MAX_CHECK_LINES + 1} more lines)`] : lines);
      const check = async ({ peer, light }: { peer: Presence; light: Light }): Promise<MergeCheckFile> => {
        const mine = toCome.includes(path) ? { error: 'not all there yet: first finish the rebase that is under way' } : readOwn(path);
        const theirs = 'error' in mine ? null : await theirVersion(peer, light);
        if ('error' in mine || !theirs?.ok) {
          return { path, user: fromName(peer), error: 'error' in mine ? `your ${safeName(path)} is ${mine.error}` : (theirs?.error ?? 'no answer'), conflicts: [] };
        }
        const trial = await tryMerge(path, mine.text, theirs, peer, start, sleep(Math.max(CODE_TIMEOUT_MS, until - Date.now())));
        if (trial.at === null && trial.whole) return { path, user: fromName(peer), error: 'it is not known yet whether git carries the change over to where that code is now', conflicts: [], first: await fetchFirst(path, [peer]) };
        if (trial.at === null && !trial.conflicts.length) return { path, user: fromName(peer), error: `${!trial.behind ? 'you both' : mine.text === null ? 'you' : 'they'} deleted or moved it, and it is not known whether git can merge that`, conflicts: [], first: await fetchFirst(path, [peer]) };
        await markTaken(path, peer, trial);
        const again = !trial.whole && !trial.ends && trial.conflicts.some((one) => !one.main && !one.taken) && !isLockFile(path) && (await isGenerated(path, mine.text ?? ''));
        return { path, user: fromName(peer), ...(again ? { way: `A tool writes ${safeName(path)}: ${generateAgain()}` } : {}), ...(trial.whole ? { whole: trial.whole } : {}), ...(trial.split ? { split: trial.split, way: waySplit(peer, trial.split, canAdoptFrom(peer, path), await follows(peer)) } : {}), conflicts: located(path, trial.conflicts).map((one) => ({ ...one, ours: cut(one.ours), theirs: cut(one.theirs) })), once: onceOf(trial), first: trial.ends ? noteEnds(path, fromName(peer), trial.ends) : conflictCount(trial) ? await fetchFirst(path, [peer]) : undefined };
      };
      // Who cannot be asked is named as well: a merge that is not known is not a clean one (#1206). Not for what this branch or `main` has too, nor for what a finished CI run leaves: offline, on no branch.
      const unasked = [...peers.values()].filter((peer) => (peer.online ? !peer.code : !isDetached(peer.branch))).flatMap((peer) => peer.lights.flatMap((light) => (light.kind === 'edit' && light.path === path && !isHere(light) && !(light.commit && isPassed(peer)) ? { peer, light } : [])));
      const refused = async ({ peer }: { peer: Presence }): Promise<MergeCheckFile> => ({ path, user: fromName(peer), error: (await askCode(peer, path, '', 'text')).error, conflicts: [] });
      const asked = ({ peer }: { peer: Presence }): boolean => !from || ids.has(peer.clientId);
      files.push(...(await Promise.all([...sharingOn(path, Infinity).filter(asked).map(check), ...unasked.filter(asked).map(refused)])));
    }
    const unlisted = new Set(files.filter((file) => !file.error && !file.whole && !file.conflicts.length).slice(MAX_GRAPH_LIST));
    if (files.length > 0) return { files: files.filter((file) => !unlisted.has(file)), ...(unlisted.size ? { clean: unlisted.size } : {}) };
    if (paths.length === 0) return { note: wanted ? `you have no unmerged change to ${wanted}: there is nothing of yours to merge there` : 'you have no unmerged changes', files };
    return {
      note: `${from ? `no checkout of ${from}'s that` : 'no teammate who'} is online has unmerged changes to the same files${[...peers.values()].map((peer) => amongCompared(peer.lights)).find(Boolean) ?? amongCompared(own.lights)}`,
      files,
    };
  };

  // ---- building on a teammate's unmerged work --------------------------------------------------

  /** Why coop will not write `path` into this working tree from another machine; null when it may. */
  const unsafeToWrite = (path: string): string | null => {
    if (!path || path.startsWith('/') || path.includes('\\') || path.split('/').some((part) => part === '' || part === '.' || part === '..')) return 'is not a path inside this repository';
    if (OTHER_ON_WINDOWS.test(path)) return 'has a name that Windows reads as another one: coop never writes those from another machine';
    // As a Mac's disk compares names: `ſ` is an `s` to it.
    if (NEVER_ADOPTED.test(path.normalize('NFKC'))) return 'is a hidden file or one an agent reads as instructions: coop never writes those from another machine';
    if (secretFile(path)) return 'looks like it holds secrets: coop never writes it';
    // Through a linked directory the file would land somewhere else.
    if (!isInside(path)) return 'leads out of this repository through a link';
    try {
      if (!lstatSync(join(repo.root, path)).isFile()) return 'is not a regular file here';
    } catch {
      // Not there yet: it will be created.
    }
    return null;
  };

  /**
   * Where the code of a file that teammate deleted probably lives now: a file
   * of the same name they added elsewhere. Null when there is none, or several. One that is here was there all along, unless it was taken.
   */
  const movedTo = (peer: Presence, path: string): string | null => {
    const recased = peer.lights.find((light) => light.kind === 'edit' && onlyCase(light.path, path));
    if (recased) return recased.path;
    const name = path.slice(path.lastIndexOf('/') + 1);
    // Every folder may have one.
    if (/^(index\.|__init__\.py$)/.test(name)) return null;
    const same = peer.lights.filter((light) => light.kind === 'edit' && light.path !== path && light.path.slice(light.path.lastIndexOf('/') + 1) === name && (!existsSync(join(repo.root, light.path)) || takenAt(light.path).length > 0));
    return same.length === 1 ? (same[0] as Light).path : null;
  };
  const movedNote = (peer: Presence, path: string): string => {
    const place = movedTo(peer, path);
    return place ? ` (${sameName(place)})` : '';
  };

  /** Why `path` cannot be taken from that teammate because it is here from another one, or from another branch of theirs; null when it can. `apart`: of a newer answer than the last. */
  const takenElsewhere = (peer: Presence, path: string, apart?: string[]): string | null => {
    const again = (what: string, files: string) => `once that work is on ${mainName} and you ran coop restack, take ${what} again. If they gave it up, or that branch was merged without it, run coop adopt --drop ${files} first`;
    // `hasLeft` does not know it of a lock file, which says nothing true without its manifest.
    const manifest = isLockFile(path) && manifestsOf(path, peer.lights.map((light) => light.path)).find((one) => hasLeft(peer, one));
    if (manifest) return `goes with ${safeName(manifest)}, which is here from another branch of theirs: ${again('both', `${shellPath(manifest)} ${shellPath(path)}`)}`;
    const here = stack.adopted(own.branch).find((item) => item.path === path);
    if (!here) return null;
    if (here.from === peer.clientId) return hasLeft(peer, path, apart) ? `is here from another branch of theirs, whose work in it this would take out: ${again('it', '<file>')}` : null;
    // Deleted here after it was taken: with no text to keep, it can be built on what each of them changed.
    if (here.hash !== GONE_HASH && !existsSync(join(repo.root, path))) return null;
    if (within(path).some((on) => on.clientId === peer.clientId)) return `is here inside ${here.user}'s version, which is built on theirs: take it from ${here.user}`;
    const theirs = buildsOn(peer).find((on) => on.clientId === here.from)?.files.find((file) => file.path === path);
    // Theirs is made from the very version that is here: it replaces it, and nothing is lost.
    if (theirs?.hash === here.hash) return null;
    return theirs
      ? `is here from ${here.user}, in another version than the one ${peer.user} built on: both of you take ${here.user}'s latest first (coop adopt ${shellPath(path)} --from ${shellName(fromName(peers.get(here.from) ?? here))})`
      : `is here as ${here.user}'s version, and one file is built on one teammate: once ${here.user}'s branch is on ${mainName} and you ran coop restack, take it again`;
  };

  /** The tool that keeps HEAD off the user's own branches here, if any: what is taken is remembered by the branch HEAD is on, and coop restack merges there. */
  const headOf = (): string => (own.branch.startsWith('gitbutler/') ? 'GitButler' : isDetached(own.branch) && existsSync(join(repo.root, '.jj')) ? 'jj' : '');

  /** Whether this checkout could build on that teammate's version of a file right now. */
  const canAdoptFrom = (peer: Presence, path: string): boolean =>
    config?.adopt === true &&
    !headOf() &&
    peer.online &&
    peer.code === true &&
    !pathTo(peer.clientId, clientId) &&
    !takenElsewhere(peer, path) &&
    !notToBuildOn.has(peer.clientId) &&
    !unsafeToWrite(path) &&
    // `coop adopt` leaves out a file that is another one on this disk.
    !(foldsCase && [...own.lights, ...peer.lights].some((light) => onlyCase(light.path, path)));

  /**
   * Files this branch took that are part of main as this checkout now has it
   * (their branch was merged, and main was merged in here by any means): from
   * here on they are main's, and nothing of them needs remembering.
   */
  const settleLanded = async (branch: string, fork: string): Promise<void> => {
    // A merge or a rebase of main that was given up after its commit: nothing of it counts.
    const at = `${branch}|${head}`;
    for (const main of settledAt === at ? [] : stack.cameIn(branch).reverse()) {
      if (main === fork || (await stillOn(main, 'HEAD')) || !(await resolveCommit(repo.root, main))) break;
      stack.giveUp(branch);
      log(`stack: ${branch} is not on ${main.slice(0, 10)} any more: what it was built on is as before that came in`);
    }
    settledAt = at;
    const back: Parameters<Stack['refork']>[2] = [];
    const done: { path: string; hash: string }[] = [];
    const names = new Map<string, Map<string, string>>();
    for (const item of stack.recorded(branch)) {
      const key = `${fork}|${item.baseHash}`;
      if (!item.fork || item.fork === fork || notLanded.get(item.path) === key) continue;
      const versions = stack.versions(item.under, item.baseHash);
      if (versions === null) continue;
      const [before, now] = [await fileAt(repo.root, item.fork, item.path), await fileAt(repo.root, fork, item.path)];
      // Taken after a merge of main that was then undone (git reset, git merge --abort): put on the main the branch is on.
      if (!(await stillOn(item.fork, 'HEAD')) && (await resolveCommit(repo.root, item.fork))) {
        const under = await onMain(versions, before, now);
        if (under) {
          back.push({ path: item.path, from: item.from, hash: item.hash, text: under.pop() as string, under, before: await earlierOn(item, now), without: await withoutOn(item, now) });
          continue;
        }
      }
      // Main moved it: see `restack`.
      const gone = before !== null && now === null && item.hash !== GONE_HASH;
      if (gone && !names.has(item.fork)) names.set(item.fork, await movedBetween(repo.root, await stack.effectiveBase(branch, item.fork), fork));
      const name = gone && names.get(item.fork)?.get(item.path);
      const there = name ? await fileAt(repo.root, fork, name) : now;
      const landed = (count: number): boolean => landedShare(before, versions.slice(0, count), there) >= LANDED;
      if (landed(versions.length)) {
        done.push(item);
        continue;
      }
      notLanded.set(item.path, key);
      // Main came in by a plain merge or a rebase: what it brought to a file that still waits is nobody's change here.
      let count = versions.length - 1;
      while (count > 0 && !landed(count)) count--;
      const moved = await onMain(versions.slice(count), count ? asFile(versions[count - 1] as string) : before, now);
      if (moved) back.push({ path: item.path, from: item.from, hash: item.hash, text: moved.pop() as string, under: moved, before: await earlierOn(item, now), without: await withoutOn(item, now) });
    }
    if (back.length) stack.refork(branch, fork, back);
    if (done.length === 0) return;
    stack.settle(branch, fork, done);
    log(`stack: ${done.length} file(s) ${branch} was built on are on main now`);
  };

  /** Whether `head` has the main `fork` a version was taken or given on. Unknown, as in older records, counts as yes. */
  const stillOn = async (fork: string, head: string): Promise<boolean> => !fork || (await gitResult(repo.root, ['merge-base', '--is-ancestor', fork, head])).code === 0;

  /** The versions an adoption replaced, on a main that has the file as `now`; null where that does not merge. */
  const earlierOn = (item: Adopted, now: string | null): Promise<(string | null)[]> =>
    Promise.all(
      item.before.map(async (old) => {
        const version = stack.snapshot(old.baseHash);
        return version === null || !old.fork ? null : ((await onMain([version], await fileAt(repo.root, old.fork, item.path), now))?.[0] ?? null);
      }),
    );

  /** The same of the version without the lines that both wrote. */
  const withoutOn = async (item: Adopted, now: string | null): Promise<string | null> => (await earlierOn({ ...item, before: [{ ...item, baseHash: item.without }] }, now))[0] ?? null;

  /** The files taken that the working tree has as they are on main, and those it has at an earlier version: see `Stack.setUndone`. */
  const undoneFiles = async (branch: string, fork: string, rebasing: boolean): Promise<[Set<string>, Map<Adopted, Adopted>, Set<string>, Set<string>]> => {
    const undone = new Set<string>();
    const [guessed, proven] = [new Set<string>(), new Set<string>()];
    const back = new Map<Adopted, Adopted>();
    const [gone, stands]: [Adopted[], Set<string>] = [[], new Set()];
    for (const item of stack.recorded(branch)) {
      const stat = statSync(join(repo.root, item.path), { throwIfNoEntry: false });
      const [of, key] = [[item.path, item.baseHash, item.was, ...item.before.map((old) => old.baseHash)].join('|'), `${fork}|${rebasing}|${item.left}|${stat ? `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}` : digest(hidden.get(item.path) ?? '')}`];
      let known = undoneAt.get(of);
      if (known?.key !== key || (known.head !== null && known.head !== head)) {
        const disk = readOwn(item.path);
        let [taken, at] = [stack.snapshot(item.baseHash), item];
        if ('error' in disk || taken === null) continue;
        const [start, text] = [await fileAt(repo.root, fork, item.path), toLf(disk.text)];
        const is = text === null ? '' : textHash(text);
        let asked: string | null = null;
        let guess = false;
        let proof: boolean | undefined;
        const undoneTo = (before: string | null, taken: string, reset = false, into?: string): boolean => isUndone(before, taken, text, reset, at.was !== '', into);
        /**
         * Whether git took `taken` out of the file and `before`, which `since` replaced, is back. `guess` is set when only the text says so.
         * Whoever changes a line back leaves the same text as git, so `proof` takes a commit without it that git went to: see `others` in `restack`.
         */
        const wentBack = async (before: string | null, taken: string, since: Adopted, version = ''): Promise<boolean> => {
          const asBefore = is !== '' && since.was === is;
          // All of it is there, as after most adoptions: git is not asked.
          if (!asBefore && landedScore(before, taken, text) === 1) return false;
          // Over one version only: of one further back, an equal one may have been taken before, and taken out here.
          const mark = version !== '' && since === at ? since.mark?.split('\t', 1)[0] : undefined;
          const then = mark ? await fileAt(repo.root, mark, item.path) : null;
          // As in the commit HEAD was on, and with something back that `taken` had replaced: else they only went back to a version which that commit has.
          const exact = asBefore || (then !== null && text === then && undoneTo(before, taken, false, then));
          const seen = version !== '' && (exact || item.seen === version);
          // Where the file was seen exactly as it was right before the version was taken, or as in the commit HEAD was on, a commit older than that does not have it: it lacks the same lines for a reason of its own (#281).
          const older = seen && mark ? await resolveCommit(repo.root, mark) : null;
          // Nor does one made since that lacks no more of them than that commit: it amended or rebased, or what he went on to from there (#517).
          const into = (seen && then) || undefined;
          if (!exact && !undoneTo(before, taken, true, into)) return false;
          asked = head;
          // Nor is it in the file as it was right before it came: lines that both wrote since the version before are there too.
          const has = (text: string | null): boolean => (text === null || textHash(text) !== since.was) && holds(before, taken, text, into);
          // A version that a commit of this branch has was built on, and what is gone of it since was taken out here; also when that commit was amended or squashed since.
          if ((await fileSteps(repo.root, fork, 'HEAD', item.path, undefined, older)).some(({ after }) => has(after))) return false;
          // A commit with the file as on main is none of them: a line of the version before that this one took out was never in there.
          const out = tookOut(await headMoves(repo.root, item.path, at.mark, at.at), (text) => (text !== start || text === asFile(taken)) && has(text));
          if (out?.by === 'hand') return false;
          const sure = exact || seen || out?.by === 'git' || (out?.by === 'reset' && out.text === text);
          if (!sure && !out && !undoneTo(before, taken, false, into)) return false;
          guess ||= !sure;
          proof = proof !== false && out?.by === 'git';
          return true;
        };
        // As before one of them was taken, or to an earlier version as main is to the first.
        const chain = [...item.before, item];
        for (let i = chain.length - 2; i >= 0; i--) {
          const old = chain[i] as Adopted;
          const version = stack.snapshot(old.baseHash);
          // A file that is back from a deletion with nothing of that version in it is main's, unless it was seen exactly as that version.
          if (version === null || (taken === GONE && item.seen !== old.baseHash && !holds(start, version, text))) continue;
          if (await wentBack(asFile(version), taken, chain[i + 1] as Adopted, old.baseHash)) [taken, at] = [version, old];
        }
        if (!guess) stack.saw(item, at === item ? '' : at.baseHash);
        // Seen as main has it, it is as one never taken, whatever is written there next: a line of theirs that is changed then is a change to main's. So it is as it was before this was taken, when nothing was there of what was taken earlier (#911). Not on the way of a rebase.
        if (text !== null && (text === start || (item.anew && is === item.was)) && item.baseHash !== GONE_HASH && !item.left && !rebasing) {
          const last = known?.text ?? stack.snapshot(item.baseHash);
          // Without what this checkout had written itself, which is here still: counted as theirs, it would say that theirs is back (#1233).
          stack.leave(item, last === null || text === start ? last : (await mergeFile(last, text, start ?? '', ['--ours'])).merged);
        }
        const away = item.left !== '' && ![item.left, item.baseHash, at.baseHash].some((hash) => carries(start, stack.snapshot(hash), text));
        if (item.left && !away) stack.leave(item, null);
        if (away) guess = false;
        const undone = away || (asFile(taken) !== start && (undoneTo(start, taken) || (await wentBack(start, taken, at))));
        undoneAt.set(of, (known = { key, is: undone, at: at.baseHash, head: asked, guess, proof: proof === true, text: undone || is === textHash(stack.snapshot(item.baseHash) ?? '') ? null : text }));
      }
      if (known.guess) guessed.add(item.path);
      if (known.proof) proven.add(item.path);
      const earlier = known.at !== item.baseHash && item.before.findLast((old) => old.baseHash === known.at);
      if (earlier) back.set(item, earlier);
      if (!known.is) stands.add(item.from);
      else if (stat || hidden.get(item.path) != null || item.left) undone.add(item.path);
      else gone.push(item);
    }
    // A new file of theirs that is not here may have been deleted on purpose, which teammates are to know. It was undone when it is in the stash, or when all else that came with it was.
    for (const { path, from } of gone) {
      const together = !stands.has(from) && stack.recorded(branch).some((item) => item.from === from && undone.has(item.path) && !gone.some((one) => one.path === item.path));
      if (together || (await fileAt(repo.root, 'refs/stash^3', path)) !== null || (await fileAt(repo.root, 'refs/stash', path)) !== null) undone.add(path);
    }
    return [undone, back, guessed, proven];
  };

  const queueAdoptedCheck = (peerId: string, path: string): void => {
    const key = `${peerId}|${path}`;
    if (adoptedChecks.has(key)) return;
    adoptedChecks.set(
      key,
      setTimeout(() => {
        adoptedChecks.delete(key);
        void checkAdopted(peerId, path).catch((error) => log(`could not compare ${path} with the version it was taken from: ${String(error)}`));
      }, ADOPTED_CHECK_DEBOUNCE_MS),
    );
  };

  /** A file this branch is built on: is their version still the one that was taken? Said once for the version that was taken, and again when theirs merges no longer, or once more. */
  const checkAdopted = async (peerId: string, path: string): Promise<void> => {
    const peer = peers.get(peerId);
    const taken = () => stack.adopted(own.branch).find((entry) => entry.path === path && entry.from === peerId);
    const item = taken();
    if (!peer?.online || !item) return;
    const user = fromName(peer);
    const light = peer.lights.find((l) => l.kind === 'edit' && l.path === path);
    const prefix = `taken|${peerId}|${path}|`;
    const say = (id: string, text: string, moved?: Notice['moved'], state?: string) => {
      if (noticeIds.has(prefix + id)) return;
      notices = notices.filter((n) => !n.id.startsWith(prefix));
      addNotice(prefix + id, text, false, { ...(moved && { moved }), tried: { of: prefix, state: state ?? id } });
    };
    const theirs = light && (await theirVersion(peer, light));
    const left = theirs?.apart?.includes(item.hash) || hasLanded(peer, item);
    if (!light || left) {
      // In the middle of a rebase: what they changed is not all there.
      if (isDetached(peer.branch)) return;
      if (left || (item.branch && item.branch !== peer.branch)) {
        const deleted = theirs?.status === 'deleted' ? `, and deleted it there${movedNote(peer, path)}` : '';
        return say(
          `away|${item.hash}${deleted && '|deleted'}`,
          `coop: ${leftBranch(peer.user, `your ${safeName(path)}`, await fetchMain(repo.root), deleted)}`,
        );
      }
      return say(
        `gone|${item.hash}`,
        `coop: ${user} no longer has unmerged changes to ${safeName(path)}, which your branch is built on. If their branch was merged: commit your work, ${await fetchMain(repo.root)}, then coop restack. ` +
          `If they dropped that work or renamed the file, it is yours to keep or remove: coop adopt --drop ${shellPath(path)}`,
      );
    }
    if (!theirs?.ok) return;
    if (theirs.status === 'deleted') {
      // The deletion is what was taken: nothing moved.
      if (item.hash === GONE_HASH) return;
      return say(
        'deleted',
        `coop: ${user} deleted ${safeName(path)}, which your branch is built on${movedNote(peer, path)}. To take the deletion too: coop adopt ${shellPath(path)} --from ${shellName(user)} ` +
          `(your copy is removed if you have not changed it since, and stays if you have). Or ask them what replaces it: coop msg send ${shellName(peer.user)} "..."`,
      );
    }
    const hash = snapshotHash(theirs.text);
    // Asking takes time: it may have been taken meanwhile.
    if (hash === taken()?.hash) return void forgetTaken(peerId, path);
    const mine = readOwn(path);
    const trial = 'error' in mine ? null : await tryMerge(path, mine.text, theirs, peer);
    const fits = trial === null ? '' : conflictCount(trial) === 0 ? ' It still merges with yours.' : ` It no longer merges with yours (coop merge-check ${shellPath(path)}).`;
    say(
      hash,
      `coop: ${user} changed ${safeName(path)} after you built on it.${fits} To build on their latest version, merged with what you changed since: coop adopt ${shellPath(path)} --from ${shellName(user)}`,
      trial ? { peerId, path, merges: conflictCount(trial) === 0 } : undefined,
      `${own.branch}|${item.hash}|${trial && conflictCount(trial) === 0}`,
    );
  };

  /**
   * Of a file that is new on both sides, the text of the one that both moved here, which git merges the two from: what they have alike is from there, and
   * neither wrote it. Null when git does not merge them so, or when these commits do not all have that text: main changed it, and its change is nobody's here.
   * What does not depend on the file is asked once, for all those of one command.
   */
  const movedFrom = (peer: Presence, commits: string[]) => {
    // shortcut: past MAX_TOGETHER files of theirs, one whose version is not here yet is refused as a conflict; ask for those that are taken first if that is ever met.
    const look = async (path: string) => {
      const all = await together(peer, sleep(CODE_TIMEOUT_MS), undefined, startOf(path));
      const gone = [...(all?.ours ?? [])].flatMap(([old, text]) => (text === null && all?.theirs.get(old) === null ? [old] : []));
      const texts = (await filesAt(repo.root, gone.flatMap((old) => commits.map((commit) => `${commit}:${old}`)))) ?? [];
      return { all, olds: texts.flatMap((text, i) => (text === null || i % commits.length ? [] : [{ text, lines: toLf(text).split('\n'), same: texts.slice(i, i + commits.length).every((one) => one === text) }])) };
    };
    let asked: ReturnType<typeof look> | undefined;
    return async (path: string, mine: string, theirs: string, flags: string[] | null): Promise<string | null> => {
      const { all, olds } = await (asked ??= look(path));
      const both = all && inMerge(all, path);
      if (both?.at !== path) return null;
      const lines = new Set(toLf(mine).split('\n'));
      const alike = olds.map((old) => old.lines.filter((line) => lines.has(line)).length);
      // The most alike, as for git, and only if it gives what git made: of another file, or of a version that they changed since, it does not.
      const old = olds[alike.indexOf(Math.max(...alike))];
      return old?.same && toLf((await mergeFile(mine, old.text, theirs, flags)).merged) === toLf(both.text) ? old.text : null;
    };
  };

  /** null means absent. A missing object or a failed read must never look like a new file. */
  const readAt = async (commit: string, path: string): Promise<string | null | undefined> => {
    const blob = await gitResult(repo.root, ['cat-file', 'blob', `${commit}:${path}`]);
    if (blob.code === 0) return blob.stdout;
    const entry = await gitResult(repo.root, ['--literal-pathspecs', 'ls-tree', '-z', commit, '--', path]);
    return entry.code === 0 && !entry.stdout ? null : undefined;
  };

  /**
   * Take a teammate's unmerged version of some files into this working tree, to
   * build on it: the files named, and the files of theirs those import. Each is
   * merged with what this checkout changed in it. All of them, or none.
   * `all` takes every file they changed: what a rename needs, since a branch
   * with their declarations and its own old callers does not build.
   */
  const adopt = async (wanted: string[], from: string, deps: boolean, all = false): Promise<AdoptResult> => {
    const blank: AdoptResult = { ok: false, user: from, branch: '', files: [], skipped: [], lacking: [], lost: [], newer: [], conflicts: [], related: [], below: [] };
    // Two who write the same lines at the same moment are both told to undo theirs and run this: with both undone, or one built on by then, a change
    // is nowhere on its own branch (#525). Not beside another reason for a file: that says what to do.
    const makeAgain = (text: string): boolean => / has no unmerged change |yours goes first|may just have taken work|checkout is offline|^not connected to the relay/.test(text);
    const fail = (error: string, more: Partial<AdoptResult> = {}): AdoptResult => {
      if (!makeAgain(error) || !(more.skipped ?? []).every(({ why }) => makeAgain(why))) return { ...blank, ...more, ok: false, error };
      // Both may make it again at the same moment too: the way out of that conflict is then said in full once more (#624).
      for (const s of sessions.values()) for (const one of [s, ...(s.subagents?.values() ?? [])]) one.toldLast?.clear();
      // Not after another refusal: their version is still there and cannot be built on, and for that a stop promises that the same edit goes through.
      if (/ has no unmerged change /.test(error)) foundNothing += 1;
      return { ...blank, ...more, ok: false, error: `${error}. If you undid a change of yours to build on theirs, and it is still missing, make it again.` };
    };
    if (!config?.adopt) return fail("building on a teammate's unmerged work is switched off for this checkout (COOP_ADOPT, or \"adopt\" in .coop.json or in ~/.coop/config.json, or one of these files is not valid: see coop status)");
    if (!relay?.connected) return fail('not connected to the relay');
    const paths = [...new Set(wanted.map((path) => path.trim().replace(/^\.\//, '')).filter(Boolean))];
    const first = paths[0];
    if (all ? !from || first : !first) return fail('say which file: coop adopt <file> --from <user>, or all of theirs: coop adopt --all --from <user>');
    if (paths.length > LIMITS.maxAdopted) return fail(`that is more than ${LIMITS.maxAdopted} files: name fewer`);
    await rescan();
    const branch = own.branch;
    if (own.rebasing) return fail(duringRebase(branch));
    // What is taken is put on the main this branch is on, and that merge can still be aborted.
    if (merging(repo.root).length) return fail(duringMerge(branch));
    // `--abort` takes what came into those files out again, and the branch would still be said to be built on it.
    if (await hasUnmerged(repo.root)) return fail(duringConflict(branch));
    if (headOf()) return fail(`${headOf()} keeps HEAD off your branch in this checkout, so co-op could not restack it later: go on with your change and say in your final answer where it conflicts, or run this in a git worktree on a plain branch`);
    if (!branch || branch === 'no-commits' || isDetached(branch)) return fail('check out a branch first (git switch -c <name> keeps your changes), then run this again: what a branch is built on is remembered per branch');

    const peer = checkoutFrom(from, first);
    if (typeof peer === 'string') return fail(peer);
    const who = { user: fromName(peer), branch: peer.branch };
    if (!peer.code) return fail(`${peer.user} has not switched on code sharing for their checkout`, who);
    if (!peer.online) return fail(`${peer.user}'s checkout is offline`, who);
    // Never a ring: each branch in it would wait for the next.
    const ring = (): string | null => {
      const builder = pathTo(peer.clientId, clientId);
      // Given a file a moment ago: whether they took it is not known here, only that their board does not say so.
      const given = builder ? null : pathTo(peer.clientId, clientId, true);
      if (given) return `${given.user} may just have taken work from you${given.clientId === peer.clientId ? '' : `, and ${peer.user}'s branch is built on theirs`}. Two branches are never built on each other: try again in a minute`;
      if (builder?.clientId === peer.clientId) return `${peer.user}'s branch is built on your unmerged work, so yours goes first: it cannot be built on a teammate's at the same time`;
      return builder && `${peer.user}'s branch is built on your unmerged work, through ${builder.user}'s, so yours goes first: it cannot be built on theirs`;
    };
    const closed = ring();
    if (closed) return fail(closed, who);
    const others = new Set(stack.adopted(branch).map((item) => item.from).filter((id) => id !== peer.clientId));
    if (others.size >= LIMITS.maxBuiltOn) return fail(`this branch is already built on ${others.size} teammates' unmerged work, the most coop keeps track of`, who);
    if (adopting !== null) return fail('another coop adopt is running in this checkout', who);

    adopting = peer.clientId;
    lostLink = false;
    try {
      // On the board before the first file is asked for: see `taking` in the protocol.
      publish();
      const theirs = new Set(peer.lights.filter((light) => light.kind === 'edit').map((light) => light.path));
      const known = await knownFiles(repo.root);
      // Of another repository or a worktree in this folder git lists the folder alone, unless this repository has files there (#1046).
      const inner = known.filter((path) => path.endsWith('/'));
      const unseen = await hiddenFiles(repo.root, [...theirs]);
      if (!unseen) return fail('git cannot say which files it is told to leave alone in this checkout: try again', who);
      const aliases = loadAliases(repo.root, known, theirs);
      const everything = new Set([...known, ...theirs]);
      const spelled = new Map<string, string[]>();
      for (const path of new Set([...known, ...theirs])) spelled.set(path.toLowerCase(), [...(spelled.get(path.toLowerCase()) ?? []), path]);
      const folders = new Set<string>();
      for (const path of known) for (let folder = dirname(path); folder !== '.' && !folders.has(folder); folder = dirname(folder)) folders.add(folder);
      /** Another name of the same file, on a disk that does not tell upper from lower case: git would not see that it was renamed. */
      const sameFile = (path: string): string | undefined => {
        const at = (name: string) => statSync(join(repo.root, name), { throwIfNoEntry: false })?.ino;
        // One that git still has here is so too while it is deleted on disk only.
        const other = spelled.get(path.toLowerCase())?.find((name) => name !== path && (at(path) === undefined ? foldsCase && known.includes(name) : at(name) === at(path)));
        if (other) return other;
        // Or a new file in a folder that they renamed so.
        for (let folder = dirname(path); folder !== dirname(folder); folder = dirname(folder)) {
          if (folders.has(folder)) return undefined;
          const same = [...folders].find((name) => name.toLowerCase() === folder.toLowerCase() && at(folder) !== undefined && at(name) === at(folder));
          if (same) return same + path.slice(folder.length);
        }
        return undefined;
      };
      const noCommonBase = async (): Promise<AdoptResult> => fail(`cannot find a common base with ${peer.user}: ${await fetchStart(repo.root)} and try again`, who);
      const got = new Map<string, { reply: CodeReply; because: string }>();
      let bytes = 0;
      const skipped: AdoptResult['skipped'] = [];
      // A file that cannot be taken stops the command when it was named, and is left out otherwise.
      const queue = (all ? [...theirs].sort() : paths).map((path) => ({ path, because: '', named: !all }));
      const add = (needs: string, because: string) => queue.some((item) => item.path === needs) || queue.push({ path: needs, because, named: false });
      /** From the second on, files share their checkout's line and processor: each may take as long as all that are asked for at once. */
      const ask = (path: string) => askCode(peer, path, '', 'adopt', true, undefined, (got.size ? MAX_ASKED_AT_ONCE : 1) * CODE_TIMEOUT_MS);
      /** Why a file cannot be taken, or their version of it. Done for a few ahead of their turn: one that may be too many is asked for when it is reached. */
      const look = async ({ path }: { path: string }, i: number): Promise<{ problem?: string; asked?: CodeReply }> => {
        if (!theirs.has(path)) return {};
        // A file git ignores here would be written where no diff and no commit ever shows it.
        const ignored = await isIgnored(repo.root, path);
        // Nor one a sparse checkout keeps away: it is not deleted here, and `git add -A` would leave what is written out of the commit without a word.
        const away = !existsSync(join(repo.root, path)) && ((await hiddenFiles(repo.root, [path]))?.length || (await outsideSparse(repo.root, path)));
        const unsafe = unsafeToWrite(path);
        const other = unsafe ? undefined : sameFile(path);
        // Only their checkout knows whether the version that is here is of the branch they are on now (#387).
        for (const one of [path, ...manifestsOf(path, [...theirs])]) {
          const light = takenAt(one).some(({ from }) => from === peer.clientId) && peer.lights.find((light) => light.kind === 'edit' && light.path === one);
          if (light) await theirVersion(peer, light);
        }
        const problem =
          unsafe ??
          (inner.some((folder) => nameOnDisk(repo, join(repo.root, path))?.startsWith(folder)) ? 'is in another repository or worktree inside this checkout: coop only writes files that are part of the repository' : null) ??
          (other ? `differs from ${safeName(other)} only in upper and lower case, and on this disk the two are one file: it comes with ${mainName}, once their branch is merged` : null) ??
          (ignored ? 'is ignored by git in this checkout: coop only writes files that are part of the repository' : null) ??
          // Git does not say it of a file in a submodule, where neither a diff nor a commit of this repository would show what is written.
          (ignored === null ? 'is in a submodule, or git cannot say whether it ignores it: coop only writes files that are part of the repository' : null) ??
          (away ? 'is outside your sparse checkout: add its folder first (git sparse-checkout add), then take it' : null) ??
          (!away && unseen.includes(path) ? 'is marked in this checkout to be left alone (git update-index): git would show what coop writes there in no diff and no commit' : null) ??
          takenElsewhere(peer, path);
        // Not before one came: having given one keeps their checkout from building on this one for a while.
        return problem ? { problem } : got.size && i < LIMITS.maxAdopted ? { asked: await ask(path) } : {};
      };
      for await (const [{ path, because, named }, { problem, asked }] of inTurn(queue, look, MAX_ASKED_AT_ONCE)) {
        if (!theirs.has(path)) return fail(`${peer.user} has no unmerged change to ${safeName(path)}${amongCompared(peer.lights)}`, who);
        if (problem && named) return fail(`${safeName(path)} ${problem}`, who);
        if (problem) {
          skipped.push({ path, why: problem });
          continue;
        }
        if (got.size >= LIMITS.maxAdopted) {
          return fail(all ? `${peer.user} changed more than ${LIMITS.maxAdopted} files: take the ones you need by name, up to ${LIMITS.maxAdopted} at a time, starting with the file you were stopped on or told about: coop adopt <file>... --from ${shellName(fromName(peer))} (the files of theirs it imports come with it)` : `with the files they import, that is more than ${LIMITS.maxAdopted} files: name fewer, or add --no-deps`, who);
        }
        const reply = asked ?? (await ask(path));
        // One they moved since this began has its new name on their board by now, which they send before the answer (#627).
        const newest = peers.get(peer.clientId);
        for (const light of newest?.branch === peer.branch ? newest.lights : []) {
          if (light.kind !== 'edit' || theirs.has(light.path)) continue;
          theirs.add(light.path);
          if (all) add(light.path, '');
        }
        bytes += [reply.text, ...(reply.under ?? [])].reduce((sum, text) => sum + text.length, 0);
        if (bytes > MAX_ADOPTED_BYTES) return fail(`the files of ${peer.user} are too large to take together: nothing was taken. Take the ones you need by name, a few at a time, starting with the file you were stopped on or told about: coop adopt <file>... --from ${shellName(fromName(peer))}`, who);
        // They can be on another branch since the look, or that one failed: this answer goes with the text.
        const left = reply.apart ? takenElsewhere(peer, path, reply.apart) : null;
        if (left && named) return fail(`${safeName(path)} ${left}`, who);
        if (left) {
          skipped.push({ path, why: left });
          continue;
        }
        if (!reply.ok && named) return fail(`${safeName(path)}: ${reply.error}`, who);
        if (!reply.ok && lostLink) return fail('the relay link went down meanwhile: try again', who);
        // Refused for the moment, not for what the file is: without it the others would be half of a change.
        if (!reply.ok && (unanswered.has(reply) || /^(limit reached|that checkout is not connected)| is (writing|resolving merge conflicts in|in the middle of a merge:|taking a teammate's version at) /.test(reply.error))) {
          return fail(`${safeName(path)}: ${reply.error}. Nothing was taken: try again later, or name the files you need (--no-deps leaves out what they import)`, who);
        }
        if (!reply.ok) {
          skipped.push({ path, why: reply.error });
          continue;
        }
        got.set(path, { reply, because });
        // Known with the first answer: the other files would be asked for in vain.
        if (got.size === 1) {
          const start = await baseCommit(repo.root);
          if (start && reply.base && !(await commonBase(repo.root, start, reply.base))) return noCommonBase();
        }
        if (!deps || all) continue;
        const byName = path.endsWith('.go') ? goNeeds(path, reply.text, peer.lights, aliases) : byNamespace(path) ? typeNeeds(path, reply.text, peer.lights) : path.endsWith('.rs') ? rustNeeds(path, reply.text, everything, aliases, !known.includes(path)).filter((needs) => theirs.has(needs)) : null;
        if (byName) for (const needs of byName) add(needs, path);
        else for (const specifier of importSpecifiers(reply.text, path.endsWith('.py'))) {
          const adds = (file: string, name: string) => theirs.has(file) && peer.lights.some((light) => light.path === file && light.symbols?.includes(name));
          const needs = resolveAmong(path, specifier, theirs, aliases, everything) ?? besideScript(path, specifier, (file) => theirs.has(file) || known.includes(file), adds);
          if (needs) add(needs, path);
        }
      }

      const fork = await baseCommit(repo.root);
      // They may have built on this branch since the look above, and refused every file for it.
      if (got.size === 0) return fail(ring() ?? `${peer.user} has no unmerged change that can be taken`, { ...who, skipped });
      const peerFork = got.values().next().value?.reply.base;
      if (!fork || !peerFork) return fail('cannot determine where both branches started: nothing was taken', who);
      if ([...got.values()].some(({ reply }) => reply.base !== peerFork)) return fail(`${peer.user}'s base changed during adoption: try again`, who);
      if (await isElsewhere(peerFork)) return fail(`${peer.user}'s branch did not start from ${mainName}, which yours goes to, and would bring its work there: nothing was taken. Make your change without theirs, and say in your final answer where the two conflict`, who);
      const common = await commonBase(repo.root, fork, peerFork);
      if (!common) return noCommonBase();

      let writes: (AdoptResult['files'][number] & { original: string | null; text: string | null; remove?: boolean; snapshot: string; onFork: string; under: string[]; beside?: boolean; had: string | null; own?: string; without?: string })[] = [];
      let conflicts: AdoptResult['conflicts'] = [];
      const landed: string[] = [];
      // In this repository once they have pushed it and a fetch brought it. Without it, one that was handed in can be missing too.
      const theirNewest = peers.get(peer.clientId)?.commits?.[0];
      const newest = theirNewest ? await resolveCommit(repo.root, theirNewest) : null;
      const read = new Map<string, ReturnType<typeof readAt>>();
      const adoptionFile = (commit: string, path: string): ReturnType<typeof readAt> => {
        const key = `${commit}:${path}`;
        const text = read.get(key) ?? readAt(commit, path);
        read.set(key, text);
        return text;
      };
      // What git says of each file is read a few files at a time. What to do with them is then decided one by one.
      const commits = [fork, common, sharedCommit(peer, got.values().next().value?.reply) ?? fork, common === fork ? peerFork : fork];
      const readAhead = async (path: string): Promise<void> => {
        await mergeAttribute(repo.root, path);
        for (const commit of commits) await adoptionFile(commit, path);
        // The scan at the end asks for it again, for one file after the other.
        const atFork = await adoptionFile(fork, path);
        if (atFork !== undefined) knownAt(repo.root, fork, path, atFork);
      };
      for await (const _ of inTurn([...got.keys()], readAhead));
      const oldText = movedFrom(peer, [...commits, peerFork]);
      for (const [path, { reply, because }] of got) {
        written.add(path);
        const mine = readOwn(path);
        if ('error' in mine) return fail(`your ${safeName(path)} is ${mine.error}`, who);
        const driver = await mergeAttribute(repo.root, path);
        const flags = driver === 'union' ? ['--union'] : driver === 'unset' || driver === 'binary' ? null : [];
        const atFork = await adoptionFile(fork, path);
        const ancestor = common === fork ? atFork : await adoptionFile(common, path);
        if (atFork === undefined || ancestor === undefined) return fail(`cannot read the base of ${safeName(path)}: ${await fetchMain(repo.root)} and try again`, who);
        // What this checkout's own edits are measured from: the previous adoption if there was one.
        const before = stack.adopted(branch).find((item) => item.path === path);
        const previous = before ? stack.snapshot(before.baseHash) : null;
        if (before && previous === null) return fail(`cannot read the previously adopted version of ${safeName(path)}: nothing was taken`, who);
        const had = before && !isLockFile(path) ? stack.snapshot(before.own) : null;
        // Or the newest commit both branches have, as for `coop merge-check`: what is in it is nobody's change.
        const shared = before ? undefined : sharedCommit(peer, reply);
        const atShared = shared ? await adoptionFile(shared, path) : atFork;
        if (atShared === undefined) return fail(`cannot read ${safeName(path)} at ${(shared as string).slice(0, 10)}, a commit both branches have: nothing was taken`, who);
        let base = before ? asFile(previous as string) : atShared;
        // What they share left the file as it was: what is new in it on main is no change of this checkout.
        if (shared && atShared === ancestor) base = atFork;
        else if (shared && atFork !== ancestor && atFork !== null && ancestor !== null && atShared !== null) {
          // Where main has other lines than what they share, this checkout has main's, and so has theirs, or it is refused below.
          base = (await mergeFile(atFork, ancestor, atShared, ['--ours'])).merged;
        }
        if (!before && base === null && mine.text !== null && reply.status !== 'deleted') base = await oldText(path, mine.text, reply.text, flags);
        // What theirs was made from, when that is not this fork: main as it is there, and the teammates they build on.
        const under = [...(reply.under ?? [])];
        if (common === fork && peerFork !== fork) {
          const atTheirs = await adoptionFile(peerFork, path);
          if (atTheirs === undefined) return fail(`cannot read the base of ${safeName(path)}: ${await fetchMain(repo.root)} and try again`, who);
          if (atTheirs !== atFork) under.unshift(atTheirs ?? GONE);
        }
        if (atFork !== ancestor && atFork !== null && ancestor !== null) {
          for (const [i, version] of under.entries()) {
            if (version === GONE || version === atFork) continue;
            const aligned = await onNewerMain(ancestor, atFork, version, flags);
            if (aligned.conflicts || aligned.twice) {
              conflicts.push({ path, count: aligned.conflicts, upstream: true });
              break;
            }
            under[i] = aligned.merged;
          }
          if (conflicts.some((conflict) => conflict.path === path)) continue;
        }

        if (reply.status === 'deleted') {
          // Their version has no such file. Here it goes too, unless this checkout changed it:
          // then it stays, and from now on all of it counts as this checkout's own.
          if (!before && atFork !== ancestor && atFork !== null) {
            conflicts.push({ path, count: 1, upstream: true });
            continue;
          }
          // Not on this checkout's main either: nothing of theirs to take.
          if (!before && atFork === null && !reply.under) continue;
          // Deleted here too, on top of what another teammate changed in it: that is what counts.
          if (before && before.from !== peer.clientId && mine.text === null) continue;
          const gone = { path, original: mine.text, snapshot: GONE, onFork: GONE, under, added: false, because, text: null, had };
          if (mine.text === null) writes.push({ ...gone, state: 'same' });
          else if (toLf(mine.text) === toLf(base)) writes.push({ ...gone, remove: true, state: 'deleted' });
          else writes.push({ ...gone, state: 'orphan' });
          continue;
        }

        // First put their work on our fork, preserving changes already on main.
        // The board should attribute only the edits made on top of that result.
        let onFork = reply.text;
        if (atFork !== ancestor && atFork !== reply.text) {
          if (atFork === null || (ancestor === null && under.length)) {
            conflicts.push({ path, count: 1, upstream: true });
            continue;
          }
          let unfetched = false;
          const aligned = await onNewerMain(ancestor, atFork, reply.text, flags, async () => {
            unfetched = !!theirNewest && !newest && landedScore(ancestor, reply.text, atFork) > 0;
            if (!newest) return null;
            const most = Math.min(50, Math.max(1, Math.floor(MAX_STEPS_BYTES / (atFork.length + 1)) - 1));
            const landed = await landedWhole(ancestor, atFork, reply.text, await fileSteps(repo.root, common, newest, path, most), await fileSteps(repo.root, common, fork, path, most));
            return landed && (await writtenSince(repo.root, common, (await mainRef(repo.root)) ?? fork, newest, landed.commit, path)) ? landed.after : null;
          });
          if (aligned.conflicts || aligned.twice) {
            conflicts.push({ path, count: aligned.conflicts, upstream: true, ...(unfetched ? { unfetched } : {}) });
            continue;
          }
          onFork = aligned.merged;
        }

        // Now replay only this checkout's edits. Keep the original text for the peer.
        const also = alsoOwn(had, base, mine.text ?? '', onFork);
        // Their version with the change made here taken out of it again.
        const from = before?.own ? stack.snapshot(before.without) : (base ?? '');
        const apart = also && mine.text !== null && from !== null && !isLockFile(path) ? await mergeFile(onFork, mine.text, from) : null;
        const entry = { path, original: mine.text, snapshot: reply.text, onFork, under, added: atFork === null, because, had, own: also, without: (apart?.conflicts === 0 && apart.merged) || undefined };
        if (mine.text === onFork) writes.push({ ...entry, text: null, state: 'same' });
        else if (mine.text === base) writes.push({ ...entry, text: onFork, state: onFork === reply.text ? 'taken' : 'merged' });
        // Deleted or moved here: it stays so, and against their version as the base that deletion merges.
        else if (mine.text === null) writes.push({ ...entry, text: null, state: 'gone', beside: true });
        else if (base === onFork) writes.push({ ...entry, text: null, state: 'kept' });
        else {
          const merged = await mergeFile(mine.text, base ?? '', onFork, flags);
          // Written again by the next install, from the manifests (#121). go.sum is a set of lines: it needs those of both.
          if (merged.conflicts > 0 && /(^|\/)go\.sum$/.test(path)) writes.push({ ...entry, text: (await mergeFile(mine.text, base ?? '', onFork, ['--union'])).merged, state: 'merged' });
          else if (merged.conflicts > 0 && isLockFile(path)) writes.push({ ...entry, text: onFork, state: 'replaced' });
          else if (merged.conflicts > 0) conflicts.push({ path, count: merged.conflicts });
          else writes.push({ ...entry, text: merged.merged, state: 'merged' });
        }
        // As it is on this checkout's main, with nothing to write: it is no work of theirs any more, and it would be waited for without end.
        const write = writes.at(-1);
        if (!before && onFork === atFork && write?.path === path && (write.text ?? mine.text) === mine.text) {
          writes.pop();
          landed.push(path);
        }
      }
      if (writes.length === 0 && conflicts.length === 0) return fail(`${peer.user} has no unmerged change that can be taken${landed.length ? `: your branch has that work from ${mainName} already` : ''}`, { ...who, skipped });
      for (const path of landed) skipped.push({ path, why: `your branch has it from ${mainName} already` });
      // As above: left out when it was not named (#311). It waits for them to merge main, and the others do not have to.
      const late = conflicts.filter((conflict) => conflict.upstream && !paths.includes(conflict.path));
      // Nor do those that would not build here without it (#363).
      const sides: Parameters<typeof keepTogether>[0] = new Map();
      if (all && late.length) {
        for (const { path, original, text, remove } of writes) if (remove || text !== null) sides.set(path, { here: original, there: text });
        for (const { path, upstream } of conflicts) {
          const here = readOwn(path);
          const { status, text } = (got.get(path) as { reply: CodeReply }).reply;
          sides.set(path, { here: 'text' in here ? here.text : null, there: status === 'deleted' ? null : text, waits: upstream ? path : undefined });
        }
        await keepTogether(sides).catch((error) => log(`could not check what needs a file left out: ${String(error)}`));
        writes = writes.filter(({ path }) => !sides.get(path)?.waits);
        // One of those that also conflicts with what was changed here is no reason to refuse the others (#371).
        for (const clash of conflicts.filter(({ path, upstream }) => !upstream && sides.get(path)?.waits)) {
          const { path, count } = clash;
          skipped.push({ path, why: `waits for ${safeName(sides.get(path)?.waits ?? '')}, and your version does not merge with ${peer.user}'s (${count} conflict${count === 1 ? '' : 's'}): move your change off their lines (coop merge-check shows both sides), or undo it, take this file by name and make it again there` });
          conflicts = conflicts.filter((conflict) => conflict !== clash);
          sides.delete(path);
        }
      }
      if (writes.length || late.length < conflicts.length) {
        for (const { path, unfetched } of late) {
          skipped.push({ path, why: `does not fit ${mainName} yet: ${unfetched ? `${await fetchMain(repo.root)} and run this again, or ` : ''}${peer.user} has to merge ${mainName} first, and until then the build here may fail for lack of it` });
        }
        conflicts = conflicts.filter((conflict) => !late.includes(conflict));
      }
      // The answer names the first: one that an edit was stopped on, or that is changed here, if there is any.
      const wanted = (path: string) => Number([...sessions.values()].some((s) => s.stops.has(`${path}|${peer.clientId}`)) || own.lights.some((light) => light.kind === 'edit' && light.path === path));
      for (const [path, { waits }] of [...sides].sort(([a], [b]) => wanted(b) - wanted(a))) {
        if (waits && waits !== path) skipped.push({ path, why: `waits for ${safeName(waits)}: without that one the build here would fail; taken all the same when named`, waits });
      }
      if (conflicts.length > 0) {
        return fail(`nothing was taken: your version of ${conflicts.map((c) => safeName(c.path)).join(', ')} does not merge cleanly with ${peer.user}'s`, { ...who, conflicts, skipped });
      }

      // Lines of this checkout that count as theirs since both had them go without a conflict, as in git. No commit has these: the file stays where git finds it.
      const last = await headCommit(repo.root);
      for (const write of writes) {
        const { path, original, text, remove, had } = write;
        if (!had || original === null || (text === null && !remove)) continue;
        const lines = ownLost(had, original, text, last && (await fileAt(repo.root, last, path)));
        // A file they moved has them under its other name.
        if (!lines || (remove && writes.some((to) => to.added && !ownLost(had, original, to.text ?? to.original, null) && movedAway(original, null, [{ before: null, now: to.text ?? to.original ?? '' }])))) continue;
        const blob = await gitResult(repo.root, ['hash-object', '-w', '--stdin'], { input: original });
        if (blob.code !== 0) return fail(`cannot keep a copy of your ${safeName(path)}, which has lines of yours that ${peer.user}'s version takes out: nothing was taken`, who);
        write.yours = { lines, blob: blob.stdout.trim() };
      }

      const fits = new Map(writes.map(({ path, original, text, remove }) => [path, { here: original, there: remove ? null : (text ?? original) }]));
      const newer = common === fork && peerFork !== fork ? await newerMain(fork, peerFork, fits, theirs).catch(() => []) : [];
      const mark = await headMark(repo.root);
      if ((await branchNow(repo.root)) !== branch) return fail(`${branch} is not checked out any more: nothing was taken`, who);
      // Merging and asking for files can take time. Check again before the
      // synchronous batch so a local edit made while waiting is not lost.
      for (const { path, original } of writes) {
        const problem = unsafeToWrite(path);
        if (problem) return fail(`${safeName(path)} ${problem}`, who);
        const current = readOwn(path);
        if ('error' in current || current.text !== original) return fail(`${safeName(path)} changed during adoption. Check your changes and try again.`, who);
      }
      // As late as it can be, with nothing awaited before it is written: a ring that closed meanwhile is on the board by now.
      const closedNow = ring();
      if (closedNow) return fail(closedNow, who);
      if (lostLink) return fail('the relay link went down meanwhile: try again', who);
      if (merging(repo.root).length) return fail(duringMerge(branch), who);
      const theirPresence = peers.get(peer.clientId) ?? peer;
      const below = buildsOn(theirPresence);
      const several = others.size > 0 || below.length > 0 || [...peers.keys()].some((id) => id !== peer.clientId && pathTo(id, clientId, true));
      if (several && [...got.values()].some(({ reply }) => !reply.stack)) {
        return fail(`this would build on more than one branch, and ${peer.user}'s co-op or the relay is too old for that: update them, or wait until one branch is on ${mainName}`, who);
      }
      try {
        stack.adopt(branch, peer.clientId, peer.user, fork, writes, isDetached(theirPresence.branch) ? '' : theirPresence.branch, mark);
      } catch (error) {
        return fail((error as Error).message, { ...who, skipped });
      }
      log(`stack: ${branch} now builds on ${peer.user}'s version of ${writes.map((write) => write.path).join(', ')}`);
      // What was to be said is of the version before. One that moved since is looked at again.
      for (const { path } of writes) {
        // A new file of theirs is no change of this branch: the scan would not look at it.
        code?.refresh(path);
        edited.add(path);
        if (forgetTaken(peer.clientId, path)) queueAdoptedCheck(peer.clientId, path);
      }
      // What does not fit the version taken now is not what the end of a turn was held for. With nothing newer in it, it is.
      if (writes.some(({ text, remove }) => text !== null || remove)) for (const s of sessions.values()) for (const one of [s, ...(s.subagents?.values() ?? [])]) one.seen.delete(`above-stop|${peer.clientId}`);
      lastPublished = '';
      await rescan();
      const taken = new Set(stack.adopted(branch).map((item) => item.path));
      const related = [...new Set(writes.flatMap((write) => siblingsOf(write.path, theirs)))].filter((path) => !taken.has(path) && !unsafeToWrite(path) && !skipped.some((item) => item.path === path)).slice(0, 8);
      return {
        ok: true,
        ...who,
        files: writes.map(({ path, state, added, because, yours }) => ({ path, state, added, because, yours })),
        skipped,
        lacking: await lackingIn(peer, writes.map((write) => write.path), skipped.map((item) => item.path)),
        lost: await lostIn(peer, writes.map((write) => write.path)).catch((error) => {
          log(`could not check the imports of what was taken: ${String(error)}`);
          return [];
        }),
        newer,
        conflicts: [],
        related,
        below: below.map((on) => ({ user: builtOnName(on), missing: on.files.filter((file) => !taken.has(file.path) && !unsafeToWrite(file.path)).length })),
      };
    } finally {
      adopting = null;
      publish();
    }
  };

  /**
   * `sides`: a teammate's files as they are here and as `coop adopt` would write them. One that `waits` stays as it is here. This
   * marks the others that have to stay with it for this branch to build (#363): those that use what only their version of it has,
   * and those that no longer have what it uses here.
   */
  const keepTogether = async (sides: Map<string, { here: string | null; there: string | null; waits?: string }>): Promise<void> => {
    const graph = code;
    for (let more = true; graph && more; ) {
      more = false;
      const tree = new Map([...sides].map(([path, { here, there, waits }]) => [path, waits ? here : there]));
      const gone = new Set([...sides.keys()].filter((path) => tree.get(path) === null));
      const there = new Set([...sides.keys()].filter((path) => !gone.has(path)));
      for (const [path, file] of sides) {
        const text = tree.get(path);
        if (typeof text !== 'string' || !graph.isSupported(path)) continue;
        // Hooks are answered meanwhile.
        await new Promise(setImmediate);
        const lost = graph.lost(path, text, gone, [...sides.keys()]);
        const uses = graph.imports(path, text, sides.keys(), true);
        for (const source of new Set([...lost, ...uses.keys()])) {
          const used = sides.get(source);
          if (!used || !used.waits === !file.waits) continue;
          // They deleted it and put another in its place: `./util` leads to util/index.ts now.
          if (gone.has(source) && !movesFreely(source) && uses.get(source)?.every((item) => graph.code.resolve(path, item.from, there))) continue;
          const [was, is] = used.waits ? [used.there, used.here] : [used.here, used.there ?? (movesFreely(source) ? null : graph.inMovedPackage(path, source, uses.get(source) ?? [], tree))];
          const { missing, gained } = await misfit(graph, { path, text }, source, was ?? '', is ?? '', uses.get(source) ?? [], undefined, undefined, tree);
          if (!lost.has(source) && !missing.length && !gained.size) continue;
          file.waits = used.waits = file.waits ?? used.waits;
          more = true;
        }
      }
    }
  };

  /** Of the files `taken` from that teammate, those that use names which only their version of a file in `left` has (#176). */
  const lackingIn = async (peer: Presence, taken: string[], left: string[]): Promise<AdoptResult['lacking']> => {
    const graph = code;
    const lacking: AdoptResult['lacking'] = [];
    const sources = new Set(left.filter((path) => graph?.isSupported(path)).slice(0, MAX_STOP_TRIALS));
    if (!graph || !sources.size) return lacking;
    for (const path of taken) {
      const file = readOwn(path);
      if ('error' in file || file.text === null || !graph.isSupported(path)) continue;
      for (const [source, imports] of graph.imports(path, file.text, sources, true)) {
        const light = sources.has(source) && peer.lights.find((one) => one.kind === 'edit' && one.path === source);
        const here = readOwn(source);
        if (!light || 'error' in here || here.text === null) continue;
        const theirs = await theirVersion(peer, light);
        if (!theirs.ok || theirs.truncated || theirs.status === 'deleted') continue;
        const { missing } = await misfit(graph, { path, text: file.text }, source, theirs.text, here.text, imports);
        const names = missing.filter((name) => name.length <= LIMITS.maxSymbolLength && !credentialShaped(name));
        if (names.length) lacking.push({ path, source, names });
      }
    }
    return lacking;
  };

  /** What the files `taken` from that teammate import of those that this branch deleted or moved (#326). Not what they deleted too: that is theirs to correct. */
  const lostIn = async (peer: Presence, taken: string[]): Promise<AdoptResult['lost']> => {
    const graph = code;
    const lost: AdoptResult['lost'] = [];
    const mine = own.lights.filter((light) => light.kind === 'edit').map((light) => light.path);
    const gone = new Set(mine.filter((path) => {
      const here = readOwn(path);
      return 'text' in here && here.text === null;
    }));
    if (!graph || !gone.size) return lost;
    for (const path of taken) {
      const file = readOwn(path);
      if ('error' in file || file.text === null || !graph.isSupported(path)) continue;
      for (const source of graph.lost(path, file.text, gone, [...mine, ...taken])) {
        const light = peer.lights.find((one) => one.kind === 'edit' && one.path === source);
        if (light && (await theirVersion(peer, light)).status === 'deleted') continue;
        // One that git ignores from now on, in the index still or not, is made by the build here.
        if ((await gitResult(repo.root, ['check-ignore', '--no-index', '-q', '--', source])).code === 0) continue;
        // Or a folder with an index that git ignores stands in for it.
        if (['index.ts', 'index.tsx', 'index.js', '__init__.py'].some((name) => existsSync(join(repo.root, source.replace(/\.\w+$/, ''), name)))) continue;
        lost.push({ path, source });
      }
    }
    return lost;
  };

  /** What a teammate's files, `sides`, need of the `main` their branch starts from, on the older `fork` of this one (#366). `theirs`: all they changed. */
  const newerMain = async (fork: string, main: string, sides: Parameters<typeof keepTogether>[0], theirs: ReadonlySet<string>): Promise<string[]> => {
    const graph = code;
    if (!graph) return [];
    const changed = (await gitResult(repo.root, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', fork, main])).stdout.split('\0');
    const taken = new Set(sides.keys());
    const uses = new Set([...sides].flatMap(([path, { there }]) => (there === null ? [] : [...graph.imports(path, there, changed, true).keys()])));
    // Main may have moved in thousands: only those that a file taken imports, or that import one, and of the latter as many as are read in a moment.
    let users = 0;
    const near = changed.filter((path) => graph.isSupported(path) && !theirs.has(path) && (uses.has(path) || !graph.code.has(path) || (users < LIMITS.maxAdopted && graph.code.reaches(path, taken) && ++users)));
    for await (const { path } of readTogether(repo.root, [main], near.map((path) => ({ path })))) {
      const here = readOwn(path);
      sides.set(path, { here: 'text' in here ? here.text : null, there: await fileAt(repo.root, main, path), waits: path });
    }
    await keepTogether(sides);
    return [...new Set([...taken].flatMap((path) => sides.get(path)?.waits ?? []))];
  };

  /** Stop treating files as a teammate's: from here on they count as this branch's own changes. */
  const dropAdopted = async (paths: string[], all: boolean): Promise<{ dropped: string[] }> => {
    await rescan();
    const dropped = stack.drop(own.branch, all ? 'all' : paths.map((path) => path.trim().replace(/^\.\//, '')));
    if (dropped.length > 0) {
      log(`stack: ${own.branch} no longer builds on a teammate's version of ${dropped.join(', ')}`);
      lastPublished = '';
      await rescan();
    }
    return { dropped };
  };

  /**
   * This branch's own change: the working tree against main, or against main with the teammate's
   * files it is built on. What a developer reviews when the tree also holds a teammate's work.
   */
  const ownDiff = async (stat: boolean): Promise<OwnDiff> => {
    await rescan();
    const taken = stack.adopted(own.branch);
    const first = taken[0];
    const blank: OwnDiff = { ok: false, branch: own.branch, builtOn: first ? { user: [...new Set(taken.map((item) => item.user))].join(' and '), files: taken.length } : null, diff: '', added: [] };
    if (!ownBase) return { ...blank, error: 'no main branch found to compare with' };
    // Where they deleted the file, a new one of that name is this branch's own.
    const theirs = new Map(taken.filter((item) => item.baseHash !== GONE_HASH).map((item) => [item.path, item]));
    const untracked = await untrackedFiles(repo.root);
    // A file of theirs that git does not track here: git would call it deleted. It is compared with what was taken.
    const loose = untracked.filter((path) => theirs.has(path));
    // One that is back from a deletion is on main: git would call it deleted too. It is named among the new files.
    const recorded = new Set(stack.recorded(own.branch).map((item) => item.path));
    const tracked = await treeDiff(repo.root, ownBase, untracked.filter((path) => recorded.has(path)), stat);
    if (tracked === null) return { ...blank, error: 'git could not compare the working tree with what this branch is built on' };
    const parts = [tracked];
    for (const path of loose) {
      const item = theirs.get(path);
      const disk = readOwn(path);
      if (!item || 'error' in disk || disk.text === null || snapshotHash(disk.text) === item.baseHash) continue;
      const changed = await diffBetween(repo.root, stack.snapshotPath(item.baseHash), join(repo.root, path), path);
      if (changed) parts.push(stat ? ` ${path} (a new file of ${item.user}'s, changed here)\n` : changed);
    }
    return { ...blank, ok: true, diff: parts.join(''), added: untracked.filter((path) => !theirs.has(path)).slice(0, LIMITS.maxLights) };
  };

  const stackReport = async (): Promise<StackReport> => {
    await rescan();
    const taken = stack.adopted(own.branch);
    const changed = new Set(own.lights.filter((light) => light.kind === 'edit').map((light) => light.path));
    const builders = new Map<string, StackReport['builders'][number]>();
    const given = stack.builders(own.branch);
    const landed = await Promise.all(given.map(async ({ path, hash }) => (await lookForLanded(path, ownFork)).includes(hash)));
    for (const [i, item] of given.entries()) {
      const over = !buildsHere(item);
      if (!over && landed[i]) continue;
      const peer = peers.get(item.to);
      let entry = builders.get(`${item.to}|${over}`);
      if (!entry) builders.set(`${item.to}|${over}`, (entry = { clientId: item.to, user: fromName(peer?.branch === item.branch ? peer : item), over, files: [] }));
      entry.files.push({ path: item.path, hash: item.hash });
    }
    const [builtOn = null, ...also] = [...new Set(taken.map((item) => item.from))].map((from) => {
      const files = taken.filter((item) => item.from === from);
      const peer = peers.get(from);
      const left = peer && isOver(peer);
      return {
        clientId: from,
        user: files[0]?.user ?? '',
        // Who has left the board, as after twelve hours offline, is known by what was taken.
        branch: left || !peer ? ([...files].sort((a, b) => b.at - a.at)[0]?.branch ?? '') : peer.branch,
        ...(left ? { left: peer?.branch } : {}),
        online: peer?.online ?? false,
        files: files.map((item) => ({ path: item.path, hash: item.hash, at: item.at, branch: item.branch, added: item.added, changed: changed.has(item.path) })),
        on: peer ? buildsOn(peer).map(builtOnName) : [],
      };
    });
    return {
      branch: own.branch,
      adopt: config?.adopt ?? false,
      builtOn,
      also,
      builders: [...builders.values()],
    };
  };

  /** This daemon, as the parts of it in files of their own see it. */
  const checkout: Checkout = {
    repo,
    stack,
    get own() {
      return own;
    },
    get ownBase() {
      return ownBase;
    },
    get code() {
      return code;
    },
    get graphLoad() {
      return graphLoad;
    },
    peers,
    log,
    rescan,
    publishAnew: () => {
      lastPublished = '';
    },
    readOwn,
    misfit,
    stillOn,
    earlierOn,
  };

  // ---- loopback API for the hook handlers and the CLI -----------------------------------------
  // Sessions of an older version ask it too: routes and fields of an answer are only added.

  const link = (): Link => ({ server: config?.server ?? null, connected: relay?.connected ?? false, key, relayProblem: relayProblem() });

  const orderHere = (): MergeTurn[] => {
    if (!relay?.connected) return [];
    const builtOn = ownBuiltOn();
    const branch = branchName(cleanText(own.rebasing ?? own.branch, LIMITS.maxBranchLength));
    // An older relay does not say what name the others see: the one set here may be nobody to them.
    return mergeOrder([{ clientId, user: person(knownAs || 'you'), branch, lights: own.lights, ...(builtOn ? { builtOn: named(builtOn) } : {}) }, ...peers.values()]);
  };

  const board = (): BoardReport => ({
    build: BUILD,
    clientId,
    user: ownName() ?? '',
    branch: own.branch,
    ...link(),
    relayVersion,
    now: serverNow(),
    own: own.lights.map((light) => readLight(light)),
    ownPlan: ownPlan && config?.sharePlan ? { title: ownPlan.title, text: ownPlan.text, tasks: ownPlan.tasks, nodes: ownPlan.nodes } : null,
    peers: unmerged().map((peer) => ({ ...peer, lights: peer.lights.map((light) => readLight(light)) })),
    mergeOrder: orderHere(),
    plans: [...plans.values()],
    notes: noteHistory,
    graph: graphState(),
    decisions: decisions.size,
    notApplied: config?.notApplied ?? null,
    switchedOff,
    oldGit,
    shareCode: config?.shareCode ?? false,
  });

  /** Lights on `path`, own and others', that fall on `symbol` (any of them when it is empty). */
  const activityOn = (path: string, symbol: string): GraphActivity[] => {
    const found: GraphActivity[] = [];
    const add = (light: Light, who: { user: string; branch: string; online: boolean; own: boolean }) => {
      if (light.path !== path) return;
      if (symbol && light.symbols?.length && !light.symbols.some((name) => symbolsOverlap(name, symbol))) return;
      found.push({ ...who, kind: light.kind, touchedAt: lastChange(light), symbols: readLight(light).symbols ?? [] });
    };
    for (const light of own.lights) add(light, { user: ownName() ?? 'you', branch: own.branch, online: true, own: true });
    for (const peer of unmerged()) for (const light of peer.lights) add(light, { user: peer.user, branch: peer.branch, online: peer.online, own: false });
    return found;
  };

  const graphState = (): GraphState =>
    code ? { available: true, loading: false, ...code.progress } : { available: false, loading: graphLoading, indexed: 0, total: 0, leftOut: 0, indexing: false };

  const graphReport = async (query: string): Promise<GraphReport> => {
    const report: GraphReport = { ...graphState(), now: serverNow(), query, matches: [], part: false, node: null };
    if (!code) return report;
    report.matches = code.code.find(query, MAX_GRAPH_LIST);
    const unread = !report.matches.length && !code.isSupported(query) && (await knownFiles(repo.root)).includes(query);
    if (!report.matches.length && !unread) {
      // Never the report of a node, not even for one match: it is another name than the one asked for.
      report.matches = code.code.containing(query, MAX_GRAPH_LIST);
      report.part = report.matches.length > 0;
      return report;
    }
    const id = unread ? query : report.matches.length === 1 ? report.matches[0] : undefined;
    if (!id) return report;

    const { path, symbol } = splitNodeId(id);
    code.refresh(path);
    const info = code.code.file(path);
    const found = symbol ? code.code.symbol(id) : null;
    const uses = code.code.uses(id);
    const usedBy = code.code.usedBy(id);
    const near: GraphNode['near'] = [];
    for (const [relation, ids] of [['uses', uses], ['usedBy', usedBy]] as const) {
      for (const other of ids) {
        const target = splitNodeId(other);
        if (target.path === path) continue;
        for (const activity of activityOn(target.path, target.symbol)) if (activity.kind === 'edit') near.push({ id: other, relation, activity });
      }
    }
    report.node = {
      id,
      path,
      symbol,
      kind: found?.kind ?? 'file',
      ...(unread ? { unread: true as const } : {}),
      lines: found ? [found.startLine, found.endLine] : null,
      exported: found?.exported ?? false,
      declares: symbol
        ? []
        : (info?.symbols ?? []).slice(0, MAX_GRAPH_LIST).map((s) => ({ name: s.name, kind: s.kind, lines: [s.startLine, s.endLine], changing: activityOn(path, s.name).filter((a) => a.symbols.length > 0) })),
      uses: uses.slice(0, MAX_GRAPH_LIST),
      usedBy: usedBy.slice(0, MAX_GRAPH_LIST),
      changing: activityOn(path, symbol),
      near: near.slice(0, MAX_GRAPH_LIST),
      plans: [...plans.values()].filter((plan) => plan.nodes.includes(path)).map((plan) => plan.user),
      decisions: (await decisionsReport(id)).decisions,
    };
    return report;
  };

  const viewState = async (focus: string[]): Promise<ViewState> => {
    const now = serverNow();
    const b = board();
    const people: ViewPerson[] = [
      { id: 'me', user: b.user || 'you', own: true, online: true, branch: b.branch, what: currentWhat(), updatedAt: now, plan: b.ownPlan, lights: b.own },
      ...b.peers
        .filter((peer) => peer.online || peer.lights.length > 0)
        .sort((x, y) => x.user.localeCompare(y.user) || x.clientId.localeCompare(y.clientId))
        .map((peer): ViewPerson => {
          const plan = plans.get(peer.clientId);
          return {
            id: peer.clientId,
            user: peer.user,
            own: false,
            online: peer.online,
            branch: peer.branch,
            what: peer.what,
            updatedAt: peer.updatedAt,
            plan: plan && (plan.title || plan.text || plan.tasks.length) ? { title: plan.title, text: plan.text, tasks: plan.tasks, nodes: plan.nodes } : null,
            lights: peer.lights,
          };
        }),
    ];
    const listedDecisions = (await decisionsReport('')).decisions;
    // Only nodes this checkout knows are worth a place in the picture on request.
    const known = focus.flatMap((id) => (code?.code.find(id, 2).length === 1 ? code.code.find(id, 2) : [])).slice(0, 8);
    return {
      build: BUILD,
      repo: basename(repo.root),
      user: b.user,
      branch: b.branch,
      server: b.server,
      connected: b.connected,
      relayProblem: b.relayProblem,
      now,
      graph: b.graph,
      people,
      decisions: listedDecisions,
      notes: b.notes.slice(-30),
      ...buildViewGraph({ now, people, decisions: listedDecisions.filter((d) => !d.gone), focus: known, graph: code?.code ?? null, commits: ownCommits.commits }),
    };
  };

  let viewPage: { html: string; mtime: number } | null = null;
  /** The page is one self-contained file next to this module. */
  const readViewPage = (): string => {
    const file = new URL('./view.html', import.meta.url);
    const mtime = statSync(file).mtimeMs;
    if (viewPage?.mtime !== mtime) viewPage = { html: readFileSync(file, 'utf8'), mtime };
    return viewPage.html;
  };

  /** What the page may ask for with its own key: reads only. */
  const VIEW_ROUTES = new Set(['GET /view/state', 'GET /graph', 'GET /decisions']);
  /** What asks for nothing of the board or the code, or, a hook, waits by itself. */
  const OWN_ROUTES = new Set(['GET /ping', 'POST /hook', 'POST /stop', 'GET /view/key']);

  const reply = (res: ServerResponse, body: unknown) => {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  };

  // ---- joining the board ---------------------------------------------------------------------

  let joining: Promise<void> | null = null;
  /** Whether what names this repository was looked for, found or not. */
  let joined = false;
  /** Connects to the repository's room. While nothing names the repository (no origin and no commit yet), it is asked for again. */
  const joinBoard = (): Promise<void> => {
    if (key || !config) return joining ?? Promise.resolve();
    joining ??= (async () => {
      const base = baseCommit(repo.root).then((fork) => (startedAt = fork));
      // The branch goes with the first word: the board shows this checkout before its first scan ends.
      const [name, branch] = await Promise.all([repoKey(repo.root), branchNow(repo.root)]);
      startedOn = branch;
      // Waited for where this branch took something: an edit that comes before the answer would be stopped for the very lines that were taken.
      if (stack.adopted(branch).length) await base;
      key = name;
      joined = true;
      if (!config.server || config.serverProblem || !key) return;
      const hello = { t: 'hello' as const, v: PROTOCOL_VERSION, room: roomFor(key), token: config.token, clientId, user: config.user, changes: true, branch };
      relay = new Relay(
        config.server,
        hello,
        {
          onMessage: onRelayMessage,
          onDown: (replaced) => {
            // The relay takes one link per checkout: a daemon that took this one over has it now.
            if (!isOurs()) return leave();
            // Or a copy of this checkout, in the same folder of another computer: with one id the two would take the link from each other for ever.
            if (replaced) {
              rmSync(clientIdPath(repo), { force: true });
              hello.clientId = clientId = loadClientId(repo, place);
              idAtStart = idFile();
              log('a copy of this checkout has its id: this one goes on with a new one');
            }
            // Without the relay we know nothing current about anyone: stay silent rather than act on stale lights.
            peers.clear();
            plans.clear();
            takers.clear();
            lostLink = true;
            joinedAt = Date.now();
            // What was asked over this link gets no answer any more: nobody waits for one, or takes the teammate for silent.
            for (const { lost } of awaitingCode.values()) lost?.();
            for (const done of awaitingSent.values()) done({ ok: false, online: 0, error: NO_ANSWER });
            for (const done of awaitingDecided.values()) done(NO_ANSWER);
          },
          log,
        },
      );
      relay.start();
    })().finally(() => {
      joining = null;
    });
    return joining;
  };

  // Loaded here and not at the top: every hook reads this file, and none needs it.
  const { createServer } = await import('node:http');
  const http = createServer((req, res) => {
    // `//` is a path to HTTP and no address to URL: thrown here, it would end the daemon.
    if (!URL.canParse(req.url ?? '/', 'http://localhost')) return void res.writeHead(400).end();
    const url = new URL(req.url ?? '/', 'http://localhost');
    const route = `${req.method} ${url.pathname}`;
    // A page on another site that resolves its own name to this machine would send that name here.
    const port = (http.address() as AddressInfo | null)?.port;
    if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) {
      res.writeHead(403).end();
      return;
    }
    if (route === 'GET /view') {
      // The page itself holds nothing: it asks for the data with the key it was opened with.
      try {
        res
          .writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
            'x-content-type-options': 'nosniff',
            'referrer-policy': 'no-referrer',
          })
          .end(readViewPage());
      } catch (error) {
        log(`could not read the view page: ${String(error)}`);
        res.writeHead(500).end();
      }
      return;
    }
    // Asked before the secret is given: see `ping`.
    if (route === 'GET /proof') return void reply(res, proofOf(secret, url.search.slice(1)));
    const key = req.headers['x-coop-secret'];
    if (key !== secret && !(key === viewKey && VIEW_ROUTES.has(route))) {
      res.writeHead(403).end();
      return;
    }
    // An open page asks for ever, also when nobody works here any more.
    if (key === secret) idleMinutes = 0;
    void (async () => {
      try {
        if (!OWN_ROUTES.has(route)) {
          await firstBoard(key === secret ? COMMAND_BOARD_MS : 0);
          loadGraph();
        }
        if (route === 'GET /ping') reply(res, { ok: true, build: BUILD, settings, origin, oldGit });
        else if (route === 'POST /hook') {
          const isThere = async () => {
            // A process that was held hears that the other side has closed only after a whole turn of its loop.
            for (let i = 0; i < 2; i++) await new Promise((resolve) => setImmediate(resolve));
            if (req.socket.readableEnded || req.socket.destroyed) throw new Error('the hook did not wait for its answer, and what it was to be told waits for the next one');
          };
          const output = await answerHook(JSON.parse(await readBody(req)) as HookInput, isThere);
          reply(res, { output });
          // Not before it is said, nor where a conflict ends: until that is told, the next daemon has it to tell.
          if (output) remember();
        }
        else if (route === 'GET /board') reply(res, board());
        else if (route === 'GET /view/key') reply(res, { key: viewKey });
        else if (route === 'GET /view/state') reply(res, await viewState((url.searchParams.get('focus') ?? '').split(',').filter(Boolean)));
        else if (route === 'GET /graph') reply(res, await graphReport(url.searchParams.get('q') ?? ''));
        else if (route === 'GET /decisions') reply(res, await decisionsReport(url.searchParams.get('q') ?? ''));
        else if (route === 'POST /decide') {
          const body = JSON.parse(await readBody(req)) as { node?: unknown; text?: unknown };
          reply(res, await recordDecision(String(body.node ?? ''), String(body.text ?? '')));
        } else if (route === 'POST /undecide') {
          const body = JSON.parse(await readBody(req)) as { id?: unknown };
          reply(res, await forgetDecision(String(body.id ?? '')));
        }
        else if (route === 'POST /show') {
          const body = JSON.parse(await readBody(req)) as { node?: unknown; from?: unknown; diff?: unknown };
          reply(res, await showCode(String(body.node ?? ''), whose(body.from), body.diff === true));
        } else if (route === 'POST /merge-check') {
          const body = JSON.parse(await readBody(req)) as { path?: unknown; from?: unknown };
          reply(res, await mergeCheck(String(body.path ?? ''), whose(body.from)));
        } else if (route === 'POST /adopt') {
          const body = JSON.parse(await readBody(req)) as { paths?: unknown; from?: unknown; deps?: unknown; drop?: unknown; all?: unknown };
          const paths = (Array.isArray(body.paths) ? body.paths : []).filter((path): path is string => typeof path === 'string');
          reply(res, body.drop === true ? await dropAdopted(paths, body.all === true) : await adopt(paths, whose(body.from), body.deps !== false, body.all === true));
        } else if (route === 'POST /restack') {
          const body = JSON.parse(await readBody(req)) as { onto?: unknown; landed?: unknown; whose?: unknown; joins?: unknown };
          // A command from before `joined` and `why` would be silent about the one, and wrong about the other.
          const error = "this session's co-op is older than the background process: start a new session of your agent, then run coop restack";
          if (body.joins !== true) reply(res, { ok: false, error, status: 'refused', files: [], conflicts: [] });
          else reply(res, await restack(checkout, typeof body.onto === 'string' ? body.onto.trim().slice(0, 200) : '', body.landed === true, person(body.whose)));
        } else if (route === 'GET /diff') {
          reply(res, await ownDiff(url.searchParams.get('stat') === '1'));
        } else if (route === 'GET /stack') {
          reply(res, await stackReport());
        } else if (route === 'POST /rescan') {
          await rescan();
          await joinBoard();
          reply(res, board());
        } else if (route === 'POST /note') {
          const body = JSON.parse(await readBody(req)) as { to?: unknown; text?: unknown; about?: unknown };
          const [name, text] = [body.to === '@all' ? '@all' : whose(body.to), String(body.text ?? '')];
          const colon = name.lastIndexOf(':');
          let peer = called(whose(name))[0];
          let branch = peer && name.endsWith(`:${peer.branch}`) ? peer.branch : '';
          // That checkout may be on another branch by now: the note is for the person all the same.
          if (!peer && colon > 0 && (peer = called(whose(name.slice(0, colon)))[0])) branch = name.slice(colon + 1);
          // The relay knows people, not their checkouts: all of theirs get it, so it says which one it is for.
          const sent = await sendNote(peer?.user ?? name, text.trim() && branch ? `(for ${branch}) ${text}` : text, String(body.about ?? ''));
          reply(res, peer && branch ? { ...sent, of: peer.user } : sent);
        } else if (route === 'POST /stop') {
          reply(res, { ok: true });
          shutdown();
        } else res.writeHead(404).end();
      } catch (error) {
        log(`${route} failed: ${String(error)}`);
        if (!res.headersSent) res.writeHead(500).end();
      }
    })();
  });

  let stopping = false;
  /** `keepFiles`: another daemon has taken this checkout over, so its state files are not ours to remove. */
  const shutdown = (keepFiles = false) => {
    if (stopping) return;
    stopping = true;
    const closed = relay?.stop();
    if (!keepFiles) {
      for (const path of [statePath(repo), lockPath(repo)]) {
        try {
          unlinkSync(path);
        } catch {
          // Already removed.
        }
      }
    }
    http.close();
    // Give the last HTTP reply a moment to flush.
    setTimeout(async () => {
      // Whoever still waits for an answer is not kept waiting for the relay.
      http.closeAllConnections();
      setTimeout(() => process.exit(0), RELAY_CLOSE_MS);
      // Windows takes back what the relay has not read when the process ends (#669).
      await closed;
      process.exit(0);
    }, 50);
  };
  process.on('SIGTERM', () => shutdown());
  process.on('SIGINT', () => shutdown());
  process.on('uncaughtException', (error) => {
    log(`fatal: ${error.stack ?? String(error)}`);
    shutdown();
  });

  // Listen first, so the hook that started us gets its answer; everything slower follows.
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(0, '127.0.0.1', () => resolve());
  });
  const state: DaemonState = { pid: process.pid, port: (http.address() as AddressInfo).port, secret, build: BUILD, root: place, proves: true };
  writeFileSync(statePath(repo), JSON.stringify(state), { mode: 0o600 });
  process.off('exit', unlock);
  // `coop stop` came while this one was starting, and found none to stop.
  if (existsSync(stoppedPath(repo))) return shutdown();
  log(`daemon ${BUILD} up on port ${state.port} for ${repo.root} (started by ${origin === 'start' ? 'a session starting' : `a ${origin}`})`);

  void findGit();
  recall();
  const [read, itsGit] = await Promise.all([resolveConfig(repo), gitVersion(repo.root)]);
  oldGit = itsGit && tooOldGit(itsGit) ? needsGit(itsGit) : null;
  config = read;
  settings = settingsDigest(config);
  remember();
  await joinBoard();
  joinedAt = Date.now();
  if (!relay) log(config.serverProblem ? `not connecting to ${config.server}: ${config.serverProblem}` : config.server ? 'no origin remote and no commits: cannot join a room yet' : 'no relay configured: running local only');

  // node keeps 30 MB for what is soon thrown away, in each of ten worktrees' daemons too: it does not grow to that, and is no slower here.
  (await import('node:v8')).setFlagsFromString('--semi-space-growth-factor=1');
  void rescan();
  setInterval(() => {
    void rescan(true);
    void joinBoard();
  }, RESCAN_MS);
  setInterval(() => {
    const owner = readState(repo);
    // Taken over by another daemon, or no longer to be found: the checkout was moved or deleted.
    if (owner?.pid !== process.pid) shutdown(true);
    else if (++idleMinutes > IDLE_EXIT_MS / 60_000) shutdown();
  }, 60_000);
}
