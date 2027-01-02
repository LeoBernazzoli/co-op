/**
 * Other coding agents' tool calls, turned into the calls the daemon knows, which are Claude Code's. And those of its own that do not say what comes of them.
 * Codex's `apply_patch`, one call that changes several files, and the inputs and answers of Cursor, Copilot, OpenCode, Droid, Antigravity, Amp, Cline, Devin, Junie and Kiro.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { LIMITS } from '@coop/protocol';
import type { HookInput, HookOutput } from './daemon.ts';

/** A `Write` here can also have `content: null`, for a file that goes, and `lines`, the ranges it changes in the file as it is now. */
export type ToolCall = Pick<HookInput, 'tool_name' | 'tool_input'>;

interface Chunk {
  /** A line to find first, from which the search for `old` goes on. */
  after?: string;
  /** Each line with its mark: ' ' kept, '-' removed, '+' added. */
  lines: string[];
  atEnd: boolean;
}

type Hunk = { path: string; to?: string } & ({ kind: 'add'; content: string } | { kind: 'delete' } | { kind: 'update'; chunks: Chunk[] });

/**
 * The files a patch names, by the rules of Codex's own parser (codex-rs/apply-patch, 0.179.0).
 * Null when it is malformed: Codex refuses it then, so there is nothing to say about it.
 */
function parsePatch(patch: string): Hunk[] | null {
  let lines = patch.trim().split(/\r?\n/);
  // `cat <<'EOF'` and on the last line `EOF`, with any word: OpenCode takes that off (packages/util/src/patch.ts, 2.6.7).
  const word = /^(?:cat\s+)?<<(['"]?)(\w+)\1\s*$/.exec(lines[0] as string)?.[2];
  if (word && lines.at(-1) === word) lines = lines.slice(1, -1);
  if (lines.length >= 4 && /^<<(['"]?)EOF\1$/.test(lines[0] as string) && lines.at(-1)?.endsWith('EOF')) lines = lines.slice(1, -1);
  if (lines.length < 2 || lines[0]?.trim() !== '*** Begin Patch' || lines.at(-1)?.trim() !== '*** End Patch') return null;
  lines = lines.slice(lines[1]?.trim().startsWith('*** Environment ID:') ? 2 : 1, -1);

  const hunks: Hunk[] = [];
  for (const line of lines) {
    const hunk = hunks.at(-1);
    // Within an update a leading space marks a kept line, whatever follows it.
    const head = hunk?.kind === 'update' ? line.trimEnd() : line.trim();
    const [, verb, path] = /^\*\*\* (Add|Delete|Update) File: (.+)$/.exec(head) ?? [];
    if (verb && path) {
      hunks.push(verb === 'Add' ? { kind: 'add', path, content: '' } : verb === 'Delete' ? { kind: 'delete', path } : { kind: 'update', path, chunks: [] });
    } else if (hunk?.kind === 'add' && line.startsWith('+')) hunk.content += `${line.slice(1)}\n`;
    else if (hunk?.kind === 'update') {
      const chunk = hunk.chunks.at(-1);
      if (!chunk && !hunk.to && head.startsWith('*** Move to: ')) hunk.to = head.slice(13);
      else if (head === '@@' || head.startsWith('@@ ')) hunk.chunks.push({ ...(head === '@@' ? {} : { after: head.slice(3) }), lines: [], atEnd: false });
      else if (head === '*** End of File' && chunk) chunk.atEnd = true;
      else if (chunk?.atEnd && !head) continue;
      else if (!chunk?.atEnd && (!line || ' +-'.includes(line[0] as string))) {
        if (!chunk) hunk.chunks.push({ lines: [line || ' '], atEnd: false });
        else chunk.lines.push(line || ' ');
      } else return null;
    } else return null;
  }
  return hunks.some((hunk) => hunk.kind === 'update' && (!hunk.chunks.length || hunk.chunks.some((chunk) => !chunk.lines.length))) ? null : hunks;
}

/** `text` with its curly quotes, long dashes and special spaces taken for plain ones: as long as before. */
const typed = (text: string): string =>
  text
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u2018-\u201b]/g, "'")
    .replace(/[\u201c-\u201f]/g, '"')
    .replace(/[\u00a0\u2002-\u200a\u202f\u205f\u3000]/g, ' ');

const plain = (text: string): string => typed(text.trim());

/** Where `wanted` is in `lines` from `start` on, exactly or, failing that, by looser and looser comparisons, as Codex looks for it; -1 when it is not. */
function seek(lines: string[], wanted: string[], start: number, atEnd = false): number {
  const last = lines.length - wanted.length;
  for (const same of [(text: string) => text, (text: string) => text.trimEnd(), (text: string) => text.trim(), plain]) {
    const goal = wanted.map(same);
    for (let at = atEnd ? Math.max(last, start) : start; at <= last; at++) if (goal.every((line, i) => same(lines[at + i] as string) === line)) return at;
  }
  return -1;
}

/** `text` with the chunks applied as Codex applies them, and the lines of `text` they change; null when one does not fit, which makes the patch fail. */
function applyChunks(text: string, chunks: Chunk[]): { content: string; lines: [number, number][] } | null {
  const full = text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
  const bare = full.map((line) => line.replace(/[\r\n]+$/, ''));
  const end = /\r\n|\r|\n/.exec(text)?.[0] ?? '\n';
  const edits: { at: number; removed: number; added: string[] }[] = [];
  let from = 0;
  for (const { after, lines, atEnd } of chunks) {
    if (after !== undefined) {
      const found = seek(bare, [after], from);
      if (found < 0) return null;
      from = found + 1;
    }
    let marked = lines;
    let old = marked.filter((line) => line[0] !== '+').map((line) => line.slice(1));
    if (!old.length) {
      edits.push({ at: bare.length, removed: 0, added: marked.map((line) => line.slice(1)) });
      continue;
    }
    let at = seek(bare, old, from, atEnd);
    if (at < 0 && old.at(-1) === '') {
      // A last empty line can stand for the line end the file closes with.
      old = old.slice(0, -1);
      const lastOld = marked.findLastIndex((line) => line[0] !== '+');
      const lastNew = marked.findLastIndex((line) => line[0] !== '-');
      marked = marked.flatMap((line, i) => {
        if (i === lastNew && line.length === 1) return [];
        return i !== lastOld ? [line] : line[0] === ' ' ? ['+'] : [];
      });
      at = seek(bare, old, from, atEnd);
    }
    if (at < 0) return null;
    from = at + old.length;
    let edit: (typeof edits)[number] | null = null;
    for (const line of marked) {
      if (line[0] === ' ') {
        // Kept as the file has it, which the patch may spell with other spaces.
        edit = null;
        at++;
        continue;
      }
      if (!edit) edits.push((edit = { at, removed: 0, added: [] }));
      if (line[0] === '+') edit.added.push(line.slice(1));
      else {
        edit.removed++;
        at++;
      }
    }
  }
  edits.sort((a, b) => a.at - b.at);
  const out: string[] = [];
  let done = 0;
  for (const { at, removed, added } of edits) {
    out.push(...full.slice(done, at), ...added.map((line) => line + end));
    done = at + removed;
  }
  out.push(...full.slice(done));
  return {
    content: out.map((line) => (/[\r\n]$/.test(line) ? line : line + end)).join(''),
    // An insertion ends before it starts: see `editTargets`.
    lines: edits.map(({ at, removed }) => [at + 1, at + removed]),
  };
}

/**
 * Claude Code's own edits whose outcome the call does not say (tried in 2.1.341): a cell of a notebook, and a text that the file has with
 * curly quotes or that goes with the end of its line. Undefined where that cannot be told: the call is then judged as it came.
 */
function asMade({ tool_name: tool, tool_input: call = {} }: HookInput, cwd: string): ToolCall[] | undefined {
  const path = resolve(cwd, String(call.file_path ?? call.notebook_path));
  try {
    const text = readFileSync(path, 'utf8');
    if (tool === 'Edit') {
      const { old_string: wanted, new_string: next } = call;
      if (!wanted || typeof wanted !== 'string' || typeof next !== 'string') return undefined;
      const old = asInFile(path, wanted, call.replace_all === true);
      let now = next;
      if (old !== wanted && /[\u201c\u201d]/.test(old)) now = now.replace(/(?<=^|[ \t\r\n([{\u2013\u2014])"/g, '\u201c').replace(/"/g, '\u201d');
      if (old !== wanted && /[\u2018\u2019]/.test(old)) now = now.replace(/(?<=^|[ \t\r\n([{\u2013\u2014])'/g, '\u2018').replace(/'/g, '\u2019');
      const line = !now && !old.endsWith('\n') && text.replace(/\r\n/g, '\n').includes(`${old}\n`);
      return [{ tool_name: tool, tool_input: { ...call, file_path: path, old_string: line ? `${old}\n` : old, new_string: now } }];
    }
    // No larger one is compared.
    if (text.length > LIMITS.maxEditedBytes) return undefined;
    const notebook = JSON.parse(text) as { cells: Record<string, unknown>[] };
    const { cells } = notebook;
    const { cell_id: id, new_source: source, cell_type: type, edit_mode: mode } = call;
    // A cell without an id goes by its place.
    const at = id ? cells.findIndex((cell, i) => cell.id === id || (cell.id === undefined && id === `cell-${i}`)) : -1;
    const cell = cells[at];
    if (!cell && (id || mode !== 'insert')) return undefined;
    const empty = { execution_count: null, outputs: [] };
    if (mode === 'insert') cells.splice(at + 1, 0, { cell_type: type, id: 'new', source, metadata: {}, ...(type === 'code' ? empty : {}) });
    else if (mode === 'delete') cells.splice(at, 1);
    else if (cell) Object.assign(cell, { source }, cell.cell_type === 'code' ? empty : {}, type ? { cell_type: type } : {});
    const end = text.includes('\r\n') ? '\r\n' : '\n';
    return [{ tool_name: 'Write', tool_input: { file_path: path, content: JSON.stringify(notebook, null, 1).replace(/\n/g, end) + (text.endsWith('\n') ? end : '') } }];
  } catch {
    // No such file, or no notebook.
    return undefined;
  }
}

/**
 * The calls `input` amounts to: one `Write` per file for a patch, none when the patch would fail.
 * With `loose` (Cline), a patch that cannot be followed is one `Write` of unknown content per file it names.
 * Undefined for a call that needs no translation.
 */
export function translate(input: HookInput, cwd: string): ToolCall[] | undefined {
  // Codex runs its hooks here for a file it changes on another machine: it is not in this checkout.
  if (input.tool_target_is_remote === true) return undefined;
  if (!input.agent && input.hook_event_name === 'PreToolUse' && /^(Notebook)?Edit$/.test(input.tool_name ?? '')) return asMade(input, cwd);
  if (input.tool_name !== 'apply_patch') return undefined;
  const patch = input.tool_input?.command;
  const hunks = typeof patch === 'string' ? parsePatch(patch) : null;
  // After the call the files are as the patch left them: only which ones matters.
  const before = input.hook_event_name === 'PreToolUse';
  const calls: ToolCall[] = [];
  const write = (path: string, rest: object) => calls.push({ tool_name: 'Write', tool_input: { file_path: resolve(cwd, path), ...rest } });
  // Cline takes more than Codex's parser: what cannot be followed counts as a change to the whole of each file it names.
  const named = (): ToolCall[] => {
    if (input.tool_input?.loose !== true || typeof patch !== 'string') return [];
    calls.length = 0;
    for (const [, path = ''] of patch.matchAll(/^[ \t]*\*\*\* (?:(?:Add|Delete|Update) File|Move to): *(\S.*)$/gm)) write(path.trim(), {});
    return calls;
  };
  for (const hunk of hunks ?? []) {
    if (hunk.kind === 'add') write(hunk.path, { content: hunk.content });
    else if (hunk.kind === 'delete') write(hunk.path, { content: null });
    else {
      let result: ReturnType<typeof applyChunks> = null;
      if (before) {
        try {
          result = applyChunks(readFileSync(resolve(cwd, hunk.path), 'utf8'), hunk.chunks);
        } catch {
          // No such file: the patch fails.
        }
        if (!result) return named();
      }
      if (hunk.to) {
        write(hunk.path, { content: null });
        write(hunk.to, { content: result?.content });
      } else write(hunk.path, { ...result });
    }
  }
  return calls.length ? calls : named();
}

const CURSOR_EVENTS: Record<string, string> = {
  sessionStart: 'SessionStart',
  beforeSubmitPrompt: 'UserPromptSubmit',
  preToolUse: 'PreToolUse',
  postToolUse: 'PostToolUse',
  stop: 'Stop',
  sessionEnd: 'SessionEnd',
};

/**
 * Cursor's hook input (its documentation's "Common schema"), the same whether Cursor loaded this
 * plugin as its own or found it installed in Claude Code. Null when there is nothing to do.
 */
export function fromCursor(sent: HookInput): HookInput | null {
  const input = sent as HookInput & Record<string, unknown>;
  if (typeof input.cursor_version !== 'string') return input;
  // Stopped by the user or by an error: a follow-up would start the agent again.
  if (input.status !== undefined && input.status !== 'completed') return null;
  const event = CURSOR_EVENTS[input.hook_event_name ?? ''] ?? input.hook_event_name;
  // `cwd` comes empty, and the hook runs in the plugin's own folder: only these name the checkout.
  const root = Array.isArray(input.workspace_roots) ? input.workspace_roots[0] : undefined;
  const cwd = [input.cwd, root, process.env.CURSOR_PROJECT_DIR].find((dir): dir is string => typeof dir === 'string' && dir !== '');
  if (!cwd) return null;
  const call = input.tool_input ?? {};
  return {
    ...input,
    agent: 'cursor',
    hook_event_name: event,
    // On Windows: /c:/Users/...
    cwd: cwd.replace(/^\/(?=[a-z]:)/i, ''),
    // One call reaches this hook twice when the plugin is installed both in Cursor and in Claude Code.
    call_id: input.tool_use_id ? `${event} ${input.tool_use_id}` : event === 'Stop' && input.generation_id ? `${event} ${input.generation_id} ${input.loop_count}` : undefined,
    ...(input.tool_name === 'Delete' ? { tool_name: 'Write', tool_input: { file_path: call.file_path ?? call.path, content: null } } : {}),
  };
}

/** A file's text with `added` after its line `after`, its line ends as they are; null when there is no such file. */
function withInserted(input: HookInput, path: string, after: number, added: unknown): string | null {
  try {
    const lines = readFileSync(resolve(String(input.cwd ?? ''), path), 'utf8').split('\n');
    lines.splice(after, 0, String(added ?? ''));
    return lines.join('\n');
  } catch {
    return null;
  }
}

/** A file's text with `added` at its end; `added` alone when there is no such file, which the call then makes. */
function withAppended(path: string, added: unknown): string {
  const text = String(added ?? '');
  try {
    return readFileSync(path, 'utf8') + text;
  } catch {
    return text;
  }
}

/**
 * GitHub Copilot's hook input (@github/copilot 1.0.129): Claude Code's events and tool names, with the
 * arguments of Copilot's own tools, `view`, `create`, `edit`, `str_replace_editor` and `apply_patch`.
 */
export function fromCopilot(input: HookInput): HookInput {
  if (!process.env.COPILOT_PLUGIN_ROOT) return input;
  const from: HookInput = { ...input, agent: 'copilot' };
  const call = (input.tool_input ?? {}) as Record<string, unknown> | string;
  const as = (tool: string, toolInput: HookInput['tool_input']): HookInput => ({ ...from, tool_name: tool, tool_input: toolInput });
  if (!['Read', 'Write', 'Edit'].includes(input.tool_name ?? '')) return from;
  const patch = typeof call === 'string' ? call : (call.input ?? call.patch);
  if (typeof patch === 'string') return as('apply_patch', { command: patch });
  if (typeof call === 'string' || typeof call.path !== 'string') return from;
  const { path, command } = call;
  if (input.tool_name === 'Read' || command === 'view') return as('Read', { file_path: path });
  if (input.tool_name === 'Write' || command === 'create') return as('Write', { file_path: path, content: call.file_text });
  if (command !== 'insert') return as('Edit', { file_path: path, old_string: call.old_str, new_string: call.new_str ?? '' });
  if (input.hook_event_name !== 'PreToolUse') return as('Write', { file_path: path });
  const content = withInserted(input, path, Number(call.insert_line), call.new_str);
  // No such file: the call fails.
  return content === null ? from : as('Write', { file_path: path, content });
}

/**
 * The text OpenCode's `edit` replaces when the file does not have `old` letter by letter (packages/core/src/tool/plugin/edit.ts, 2.6.7):
 * it looks again with the quotes, dashes and spaces of both taken for plain ones, then line by line, without the spaces at the end of each.
 * `old` itself when OpenCode would not find it either.
 */
function asInFile(path: string, old: string, all: boolean): string {
  let text: string;
  try {
    text = readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
  } catch {
    return old;
  }
  const wanted = old.replace(/\r\n/g, '\n');
  if (!wanted || text.includes(wanted)) return old;
  const found: string[] = [];
  const view = typed(text);
  const goal = typed(wanted);
  for (let at = view.indexOf(goal); at >= 0; at = view.indexOf(goal, at + goal.length)) found.push(text.slice(at, at + goal.length));
  if (!found.length) {
    const bare = (line: string): string => typed(line.trimEnd());
    const end = wanted.endsWith('\n') ? '\n' : '';
    const rows = (end ? wanted.slice(0, -1) : wanted).split('\n').map(bare);
    const lines = text.split('\n');
    const same = lines.map(bare);
    // What follows the last line end is no line, and a last line without one does not match a text that has it.
    const last = lines.length - rows.length - (end || text.endsWith('\n') ? 1 : 0);
    for (let at = 0; at <= last; at++) {
      if (!rows.every((row, i) => same[at + i] === row)) continue;
      found.push(lines.slice(at, at + rows.length).join('\n') + end);
      at += rows.length - 1;
    }
  }
  const [first] = found;
  // shortcut: a text that is elsewhere too, or spelled in two ways, stays as it came, and the whole file counts as changed. An Edit cannot say which place it means.
  return first && (all || found.length === 1) && found.every((one) => one === first) && text.split(first).length - 1 === found.length ? first : old;
}

/**
 * What plugin/opencode.js sends: OpenCode's own tool names and arguments (2.6.7, packages/core/src/tool/plugin).
 * Its agent can be told what Copilot's can, so from here on it is answered as Copilot is.
 */
export function fromOpenCode(input: HookInput): HookInput {
  if ((input.agent as string | undefined) !== 'opencode') return input;
  const from: HookInput = { ...input, agent: 'copilot' };
  const call = (input.tool_input ?? {}) as Record<string, unknown>;
  const as = (tool: string, toolInput: HookInput['tool_input']): HookInput => ({ ...from, tool_name: tool, tool_input: toolInput });
  if (input.tool_name === 'patch') return as('apply_patch', { command: call.patchText });
  // A task that was cancelled is not one still to do.
  if (input.tool_name === 'todowrite' && Array.isArray(call.todos)) return as('TodoWrite', { todos: call.todos.filter((todo) => todo?.status !== 'cancelled') });
  if (typeof call.path !== 'string') return from;
  const file = { file_path: resolve(String(input.cwd ?? ''), call.path.replace(/^~(?=[/\\])/, homedir())) };
  if (input.tool_name === 'read') return as('Read', file);
  if (input.tool_name === 'write') return as('Write', { ...file, content: call.content });
  if (input.tool_name === 'edit') {
    // After the call the old text is gone: only which file matters.
    const old = input.hook_event_name === 'PreToolUse' && typeof call.oldString === 'string' ? asInFile(file.file_path, call.oldString, call.replaceAll === true) : call.oldString;
    return as('Edit', { ...file, old_string: old, new_string: call.newString, replace_all: call.replaceAll });
  }
  return from;
}

/**
 * What plugin/amp.js sends: Amp's own tool names and arguments (@sourcegraph/amp of 14 May 2026, the last release with readable source;
 * `path` and `patchText` also in @ampcode/cli of 23 December 2026). Answered as Copilot is, like OpenCode.
 */
export function fromAmp(input: HookInput): HookInput {
  if ((input.agent as string | undefined) !== 'amp') return input;
  const from: HookInput = { ...input, agent: 'copilot' };
  const call = (input.tool_input ?? {}) as Record<string, unknown>;
  const as = (tool: string, toolInput: HookInput['tool_input']): HookInput => ({ ...from, tool_name: tool, tool_input: toolInput });
  if (input.tool_name === 'apply_patch') return as('apply_patch', { command: call.patchText });
  const { path } = call;
  if (typeof path !== 'string') return from;
  if (input.tool_name === 'create_file') return as('Write', { file_path: path, content: call.content });
  if (input.tool_name === 'edit_file') return as('Edit', { file_path: path, old_string: call.old_str, new_string: call.new_str, replace_all: call.replace_all });
  return input.tool_name === 'Read' ? as('Read', { file_path: path }) : from;
}

/**
 * What plugin/cline.js sends: Cline's own tool names and arguments (cli-v3.0.77, sdk/packages/core/src/extensions/tools/schemas.ts),
 * a read as one call per file. Answered as Copilot is, like OpenCode.
 */
export function fromCline(input: HookInput): HookInput {
  if ((input.agent as string | undefined) !== 'cline') return input;
  const from: HookInput = { ...input, agent: 'copilot' };
  const call = (input.tool_input ?? {}) as Record<string, unknown> | string;
  const as = (tool: string, toolInput: HookInput['tool_input']): HookInput => ({ ...from, tool_name: tool, tool_input: toolInput });
  if (input.tool_name === 'apply_patch') return as('apply_patch', { command: typeof call === 'string' ? call : call.input, loose: true });
  if (typeof call === 'string' || typeof call.path !== 'string') return from;
  const { path, old_text: old, new_text: text, insert_line: line } = call;
  if (input.tool_name === 'read_files') return as('Read', { file_path: path });
  if (input.tool_name !== 'editor') return from;
  if (line != null) {
    // `new_text` goes before line `insert_line`.
    const content = input.hook_event_name === 'PreToolUse' ? withInserted(input, path, Number(line) - 1, text) : undefined;
    return content === null ? from : as('Write', { file_path: path, content });
  }
  return old == null ? as('Write', { file_path: path, content: text }) : as('Edit', { file_path: path, old_string: old, new_string: text });
}

/**
 * Factory Droid's hook input (docs.factory.com/harness/hooks and the program of @factory/cli 1.40.0): Claude Code's
 * events and fields, with the names and arguments of Droid's own tools.
 */
export function fromDroid(input: HookInput): HookInput {
  if (!process.env.DROID_PLUGIN_ROOT) return input;
  // Its agent is told what Copilot's is, except before a call that goes through: that waits for the end of the call, as in Cursor.
  const from: HookInput = { ...input, agent: input.hook_event_name === 'PreToolUse' ? 'cursor' : 'copilot' };
  const call = (input.tool_input ?? {}) as Record<string, unknown>;
  const as = (tool: string, toolInput: HookInput['tool_input']): HookInput => ({ ...from, tool_name: tool, tool_input: toolInput });
  if (input.tool_name === 'ApplyPatch') return as('apply_patch', { command: call.input });
  if (input.tool_name === 'Create') return as('Write', { file_path: call.file_path, content: call.content });
  if (input.tool_name === 'Edit') return as('Edit', { file_path: call.file_path, old_string: call.old_str, new_string: call.new_str, replace_all: call.change_all });
  return from;
}

/** What the daemon answers, for Droid: Claude Code's fields, but a stop reaches its agent only as the reason. */
export function toDroid(output: HookOutput): object {
  const said = output.hookSpecificOutput;
  if (said?.permissionDecision !== 'deny' || !said.additionalContext) return output;
  const { additionalContext, ...stop } = said;
  return { ...output, hookSpecificOutput: { ...stop, permissionDecisionReason: [stop.permissionDecisionReason, additionalContext].join('\n') } };
}

/**
 * Google Antigravity's hook input (antigravity.google/docs/hooks, App 2.43.0 and CLI 1.5.30), told apart by `conversationId`.
 * Null when there is nothing to do.
 */
export function fromAntigravity(sent: HookInput): HookInput | null {
  const input = sent as HookInput & Record<string, unknown>;
  if (typeof input.conversationId !== 'string') return input;
  const own = input.conversationId;
  const root = typeof input.rootConversationId === 'string' ? input.rootConversationId : own;
  const workspace = Array.isArray(input.workspacePaths) ? input.workspacePaths[0] : undefined;
  // The hook itself runs in the plugin's folder, a repository too: only these name the checkout.
  const cwd = [input.cwd, workspace].find((dir): dir is string => typeof dir === 'string' && dir !== '');
  if (!cwd) return null;
  const event = input.hookEventName as string;
  // As for Droid: nothing reaches its agent before a call that goes through.
  const from: HookInput = { agent: event === 'PreToolUse' ? 'cursor' : 'copilot', hook_event_name: event, session_id: root, cwd };
  if (event === 'PreToolUse' || event === 'PostToolUse') {
    const { name, args } = (input.toolCall ?? {}) as { name?: string; args?: Record<string, unknown> };
    const writes = name === 'write_file' || name === 'edit_file';
    // A note replaces the result: one without text may be an image, so the note waits for another call.
    if (event === 'PostToolUse' && (input.error || (!writes && !input.result))) return null;
    const as = (tool: string, toolInput: HookInput['tool_input']): HookInput => ({ ...from, tool_name: tool, tool_input: toolInput });
    if (typeof args?.Path !== 'string') return { ...from, tool_name: name };
    const path = resolve(cwd, args.Path);
    if (name === 'read_file') return as('Read', { file_path: path });
    if (name === 'edit_file') return as('Edit', { file_path: path, old_string: args.Target, new_string: args.Replacement });
    if (name !== 'write_file') return { ...from, tool_name: name };
    return as('Write', { file_path: path, content: args.Append === true && event === 'PreToolUse' ? withAppended(path, args.Content) : args.Content });
  }
  // A subagent is part of the conversation that started it, whose prompt and end count.
  if (root !== own) return null;
  // There is no event for a prompt: it is the first call of the model in a turn.
  if (event === 'PreInvocation') return input.invocationNum ? null : { ...from, hook_event_name: 'UserPromptSubmit', prompt: input.lastUserInput as string | undefined };
  // Stopped by the user, by an error or by a limit: nothing should start it again.
  if (event === 'Stop') return input.terminationReason === 'NO_TOOL_CALL' ? { ...from, stop_hook_active: input.continuationActive === true } : null;
  return from;
}

/** What the daemon answers to `sent`, in Antigravity's fields; `{}` is its way to say nothing. */
export function toAntigravity(sent: HookInput, { hookSpecificOutput: said, decision, reason }: HookOutput): object {
  const { hookEventName: event, result } = sent as HookInput & Record<string, unknown>;
  const text = [said?.permissionDecisionReason, said?.additionalContext].filter(Boolean).join('\n');
  if (said?.permissionDecision === 'deny') return { decision: 'deny', reason: text };
  if (decision === 'block') return { decision: 'continue', reason };
  if (!text) return {};
  if (event === 'PreInvocation') return { injectSteps: [{ systemMessage: { systemMessage: text } }] };
  // Without `result`, as in versions before App 2.38 and CLI 1.5.22, the note would take its place.
  return event === 'PostToolUse' && typeof result === 'string' ? { overwriteResult: [result, text].filter(Boolean).join('\n\n') } : {};
}

/** The patch among a call's arguments, whatever its name: Devin documents the tool, not the argument. */
const patchIn = (call: Record<string, unknown>): unknown => Object.values(call).find((value) => typeof value === 'string' && value.trimStart().startsWith('*** Begin Patch'));

/**
 * Devin's hook input (docs.devin.ai/cli/extensibility/hooks, December 2026): Claude Code's events and arguments, with names of its own
 * for the tools. It names the checkout in the environment, not in a `cwd`, which every other agent sends, save Cursor at times.
 * Undefined for another agent's.
 */
export function fromDevin(input: HookInput): HookInput | undefined {
  const cwd = process.env.DEVIN_PROJECT_DIR;
  if (!cwd || input.cwd !== undefined || 'cursor_version' in input) return undefined;
  // As for Droid: nothing reaches its agent before a call that goes through.
  const from: HookInput = { ...input, cwd, agent: input.hook_event_name === 'PreToolUse' ? 'cursor' : 'copilot' };
  if (input.tool_name === 'apply_patch') return { ...from, tool_input: { command: patchIn(input.tool_input ?? {}) } };
  const tool = { read: 'Read', write: 'Write', edit: 'Edit' }[input.tool_name ?? ''];
  return tool ? { ...from, tool_name: tool } : from;
}

/**
 * JetBrains Junie's hook input (junie.jetbrains.com/docs/junie-cli-hooks.html, 21 December 2026): Claude Code's, told apart by
 * `project_path`, or by the folder Junie keeps its extensions in, this one included. Undefined for another agent's.
 */
export function fromJunie(sent: HookInput): HookInput | undefined {
  const input = sent as HookInput & Record<string, unknown>;
  const named = typeof input.project_path === 'string';
  if (!named && !/[\\/]\.junie[\\/]extensions[\\/]/.test(process.argv[1] ?? '')) return undefined;
  const from: HookInput = {
    ...input,
    agent: 'copilot',
    // Its `cwd` is ~/.junie. Without a project only an absolute path names a checkout.
    cwd: named ? (input.project_path as string) : '/',
    // shortcut: two Junie sessions in one checkout count as one, until its tool calls are documented to name theirs.
    session_id: 'junie',
  };
  const call = (input.tool_input ?? {}) as Record<string, unknown>;
  if (input.tool_name === 'apply_patch') return { ...from, tool_input: { command: patchIn(call) } };
  return input.tool_name === 'open_entire_file' ? { ...from, tool_name: 'Read', tool_input: { file_path: call.path } } : from;
}

/** What the daemon answers, for Devin and Junie: Claude Code's fields, but a refusal as both document it. */
export function toDevin(output: HookOutput): object {
  const said = output.hookSpecificOutput;
  return said?.permissionDecision === 'deny' ? { decision: 'block', reason: [said.permissionDecisionReason, said.additionalContext].filter(Boolean).join('\n') } : output;
}

/** For Junie, a note is a field of its own, except after a call. */
export function toJunie(output: HookOutput): object {
  const said = output.hookSpecificOutput;
  return said?.permissionDecision === 'deny' || !said?.additionalContext || said.hookEventName === 'PostToolUse' ? toDevin(output) : { additionalContext: said.additionalContext };
}

/** The hook input of Kiro's CLI V3 (kiro.dev/docs/hooks, 22 December 2026), whose hooks file, plugin/hooks/kiro.json, says it is Kiro's. */
export function fromKiro(input: HookInput): HookInput {
  const before = input.hook_event_name === 'PreToolUse';
  // As for Droid: nothing reaches its agent before a call that goes through.
  const from: HookInput = { ...input, agent: before ? 'cursor' : 'copilot' };
  const call = (input.tool_input ?? {}) as Record<string, unknown>;
  const as = (tool: string, toolInput: HookInput['tool_input']): HookInput => ({ ...from, tool_name: tool, tool_input: toolInput });
  if (input.tool_name === 'delete_file' && typeof call.targetFile === 'string') return as('Write', { file_path: call.targetFile, content: null });
  const { path } = call;
  if (typeof path !== 'string') return from;
  if (input.tool_name === 'read_file') return as('Read', { file_path: path });
  if (input.tool_name === 'fs_write') return as('Write', { file_path: path, content: call.text });
  if (input.tool_name === 'fs_append') return as('Write', { file_path: path, content: before ? withAppended(resolve(String(input.cwd ?? ''), path), call.text) : undefined });
  if (input.tool_name === 'str_replace') return as('Edit', { file_path: path, old_string: call.oldStr, new_string: call.newStr, replace_all: call.replace_all });
  return from;
}

/** What the daemon answers, for Kiro: a refusal goes to stderr with exit code 2, a note at a prompt is plain text, the rest is Claude Code's. */
export function toKiro(output: HookOutput): { stdout?: string; stderr?: string } {
  const said = output.hookSpecificOutput;
  if (said?.permissionDecision === 'deny') return { stderr: [said.permissionDecisionReason, said.additionalContext].filter(Boolean).join('\n') };
  return { stdout: said?.hookEventName === 'UserPromptSubmit' ? said.additionalContext : JSON.stringify(output) };
}

/** What the daemon answers, in the fields Copilot documents. */
export const toCopilot = ({ hookSpecificOutput, ...rest }: HookOutput): object => {
  const { hookEventName: _, ...said } = hookSpecificOutput ?? {};
  return { ...rest, ...said };
};

/** What the daemon answers, in Cursor's fields. */
export function toCursor({ hookSpecificOutput: said, decision, reason }: HookOutput): object | null {
  if (said?.permissionDecision === 'deny') {
    const text = [said.permissionDecisionReason, said.additionalContext].filter(Boolean).join('\n');
    return { permission: 'deny', user_message: text, agent_message: text };
  }
  if (decision === 'block') return { followup_message: reason };
  return said?.additionalContext ? { additional_context: said.additionalContext } : null;
}
