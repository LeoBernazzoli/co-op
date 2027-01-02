/** Reading an agent's plan: where plan files live, what the plan is called, which files it names, its task list. */
import { resolve, sep } from 'node:path';
import { LIMITS, type PlanTask } from '@coop/protocol';

const status = (value: unknown): PlanTask['status'] => (value === 'completed' || value === 'in_progress' ? value : 'pending');

/** What an invite's secret follows: the # of its line, also as an address encodes it, or the name of its setting. With a few breaks in it, which the settings leave out too (#688), only after the line's: after a space # is a heading. Also with `_` or `-` right after it, as in Markdown's `_italics_`. */
const INVITE = /(#|%23|(?:COOP_TOKEN|team_token)["'`]?[\s:=]+["'`]?)(?:[\w-]{43}|(?<=[^\s#]#|%23)(?:\s*[\w-]){43})(?=[_-]*(?![\w-]))/g;
/** The secrets of this checkout's own settings, wherever they stand, and with any breaks in them. */
let own: RegExp[] = [];
/** A team token is what a team made up: a shorter one can be an ordinary word. */
export const keepOut = (secrets: string[]): void => {
  own = secrets.map((secret) => [...secret.replace(/\s/g, '')]).filter((signs) => signs.length >= 16).map((signs) => new RegExp(signs.map((sign) => sign.replace(/\W/, '\\$&')).join('\\s*'), 'g'));
};
/** What an agent or its user writes, without the secret of an invite in it or of the own settings: for the team, and for the files co-op keeps. What follows a # in more than a few words is other text. */
export const withoutSecret = (text: string): string =>
  own.reduce((rest, secret) => rest.replace(secret, '…'), text.replace(INVITE, (found, sign: string) => (found.slice(sign.length).split(/\s+/).length > 4 ? found : `${sign}…`)));

/** A whole task list in one call, as the TodoWrite tool sends it. */
export function tasksFromTodos(todos: unknown): PlanTask[] | null {
  if (!Array.isArray(todos)) return null;
  const tasks: PlanTask[] = [];
  for (const item of todos) {
    if (typeof item !== 'object' || item === null) continue;
    const todo = item as Record<string, unknown>;
    const text = typeof todo.content === 'string' ? todo.content : typeof todo.subject === 'string' ? todo.subject : '';
    if (text) tasks.push({ text: withoutSecret(text), status: status(todo.status) });
  }
  return tasks;
}

/** The id Claude Code gave a new task, wherever its answer carries it. */
export function createdTaskId(response: unknown): string | null {
  if (typeof response === 'string') return /#(\d+)/.exec(response)?.[1] ?? null;
  if (typeof response !== 'object' || response === null) return null;
  const r = response as Record<string, unknown>;
  const task = typeof r.task === 'object' && r.task !== null ? (r.task as Record<string, unknown>) : {};
  for (const candidate of [task.id, r.taskId, r.id]) {
    if (typeof candidate === 'string' && candidate) return candidate;
    if (typeof candidate === 'number') return String(candidate);
  }
  return null;
}

/**
 * The task tools that change one task per call (TaskCreate, TaskUpdate): the
 * list is rebuilt here from the calls. Returns whether `tasks` changed.
 *
 * The shapes were checked against the hook input of a live session (Claude
 * Code 2.1.341): TaskCreate answers `{ task: { id, subject, description } }`,
 * TaskUpdate sends `taskId` as a string and a deletion as `status: 'deleted'`.
 * They are still read tolerantly. A new task whose id cannot be found is
 * numbered by position, which is how Claude Code numbers a list that starts
 * in the session.
 */
export function applyTaskCall(tasks: Map<string, PlanTask>, tool: string, input: Record<string, unknown>, response: unknown): boolean {
  const subject = typeof input.subject === 'string' ? withoutSecret(input.subject.trim()) : '';
  if (tool === 'TaskCreate') {
    if (!subject) return false;
    tasks.set(createdTaskId(response) ?? String(tasks.size + 1), { text: subject, status: 'pending' });
    return true;
  }
  if (tool !== 'TaskUpdate') return false;
  const id = typeof input.taskId === 'string' ? input.taskId : typeof input.taskId === 'number' ? String(input.taskId) : '';
  if (!id) return false;
  if (input.status === 'deleted') return tasks.delete(id);
  const known = tasks.get(id);
  if (!known && !subject) return false;
  tasks.set(id, { text: subject || known?.text || '', status: input.status === undefined ? (known?.status ?? 'pending') : status(input.status) });
  return true;
}

/**
 * Claude Code writes plans as Markdown under a `plans` directory in its config
 * folder (`~/.claude/plans/` by default). COOP_PLANS_DIR adds one more place.
 */
export function isPlanFile(absolutePath: string): boolean {
  if (!absolutePath.toLowerCase().endsWith('.md')) return false;
  const path = resolve(absolutePath);
  const extra = process.env.COOP_PLANS_DIR?.trim();
  if (extra && path.startsWith(resolve(extra) + sep)) return true;
  return path.split(sep).join('/').includes('/.claude/plans/');
}

/** Strip inline Markdown formatting while keeping underscores and asterisks inside identifiers and globs. */
function stripInlineMarkdown(text: string): string {
  let sep = '\0';
  while (text.includes(sep)) sep += '\0';
  const code: string[] = [];
  const masked = text.replace(/(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g, (_, _ticks, inner: string) => {
    const trimmed = inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ') && inner.trim() ? inner.slice(1, -1) : inner;
    return `${sep}${code.push(trimmed) - 1}${sep}`;
  });
  const emphasis = /(^|[\s(\[{"'—–])(\*{1,3}|_{1,3})(?!\s)(.+?)(?<!\s)\2(?=$|\s|[)\]}"'.,:;!?—–](?![\p{L}\p{N}_]))/gu;
  let plain = masked;
  for (;;) {
    const next = plain.replace(emphasis, (match, pre: string, _delim: string, inner: string) =>
      /^[*_]+$/.test(inner) ? match : `${pre}${inner}`,
    );
    if (next === plain) break;
    plain = next;
  }
  return plain.replace(new RegExp(`${sep}(\\d+)${sep}`, 'g'), (_, index: string) => code[Number(index)] ?? '');
}

/** The first Markdown heading, else the first line with text. */
export function planTitle(text: string): string {
  const lines = text.split('\n').map((line) => line.trim());
  const heading = lines.find((line) => /^#{1,6}\s+\S/.test(line));
  const title = stripInlineMarkdown((heading ?? lines.find(Boolean) ?? '').replace(/^#{1,6}\s+/, '').slice(0, 4 * LIMITS.maxPlanTitle));
  return title.slice(0, LIMITS.maxPlanTitle);
}

/** Expand shell-style `{a,b}` path alternatives; leaves `{id}` and spaced `{ a, b }` code spans intact. */
const expandBraces = (token: string): string[] => {
  if (!token.includes('{') || !token.includes('}') || !token.includes(',')) return [token];
  let out = [token];
  for (let i = 0; i < 8; i++) {
    const next: string[] = [];
    let changed = false;
    for (const item of out) {
      const m = /\{([^{}\s,]*,[^{}\s]*)\}/.exec(item);
      if (!m || m.index === undefined) {
        next.push(item);
        continue;
      }
      changed = true;
      const before = item.slice(0, m.index);
      const after = item.slice(m.index + m[0].length);
      for (const alt of (m[1] ?? '').split(',')) {
        // A long list in one word, such as JSON: read as it is written, or the last names would be lost.
        if (next.length >= 32) return [token];
        next.push(`${before}${alt}${after}`);
      }
    }
    out = next;
    if (!changed) break;
  }
  return out;
};

/**
 * Which of the repository's files a plan talks about. Pure string matching
 * against the known file list: no model call, and nothing is invented. A bare
 * file name or a partial path counts only when it identifies exactly one file.
 */
export function mentionedFiles(text: string, files: string[]): string[] {
  const exact = new Set(files);
  const bySuffix = new Map<string, string[]>();
  for (const file of files) {
    const parts = file.split('/');
    // Every trailing sub-path: `src/ui/Toolbar.tsx` is findable as `ui/Toolbar.tsx` and `Toolbar.tsx`.
    for (let i = 1; i < parts.length; i++) {
      const suffix = parts.slice(i).join('/');
      const list = bySuffix.get(suffix);
      if (list) list.push(file);
      else bySuffix.set(suffix, [file]);
    }
  }

  const found = new Set<string>();
  const match = (candidate: string): boolean => {
    if (!candidate.includes('.') && !candidate.includes('/')) return false;
    if (exact.has(candidate)) {
      found.add(candidate);
      return true;
    }
    const candidates = bySuffix.get(candidate);
    if (candidates?.length === 1 && candidates[0]) found.add(candidates[0]);
    return candidates !== undefined;
  };
  const stripLineSuffix = (value: string): string =>
    value.replace(/^\.\//, '').replace(/(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?|\(\d+(?:,\d+)?\))$/, '');
  const matchCandidate = (candidate: string): boolean =>
    match(candidate) || (candidate.startsWith('@') && match(candidate.slice(1)));
  /** Whether the repository has that name, also when two files share it. */
  const tryToken = (raw: string): boolean => {
    const norm = raw.replaceAll('\\', '/');
    if (!norm.includes('.') && !norm.includes('/')) return false;
    const plain = stripLineSuffix(norm);
    if (matchCandidate(plain)) return true;
    // Shed outer Markdown emphasis, quotes and sentence punctuation before brackets, so `(shop)/cart.ts` and `[id]/page.tsx` stay intact.
    const trimmed = norm.replace(/^[*<"']+/, '').replace(/[*>"'.,:;!?]+$/, '');
    if (matchCandidate(stripLineSuffix(trimmed))) return true;
    const inner = trimmed.replace(/^\((.*)\)$/, '$1').replace(/^\[(.*)\]$/, '$1');
    if (inner !== trimmed && matchCandidate(stripLineSuffix(inner))) return true;
    const unwrapped = stripLineSuffix(
      stripLineSuffix(trimmed)
        .replace(/^[([]+/, '')
        .replace(/[.,:;!?)\]]+$/, ''),
    );
    return matchCandidate(unwrapped);
  };

  // Backticked spans can name files with spaces, such as `my app/cart.ts`.
  const rest = text.replace(/`([^`\n]+)`/g, (span, inner: string) => {
    if (found.size >= LIMITS.maxPlanNodes) return span;
    const token = inner.trim();
    const root = token.replaceAll('\\', '/').replace(/^\.\//, '');
    // A dotless name in a code span counts only for an exact file at the root, not a suffix such as bin/deploy.
    if (!root.includes('.') && !root.includes('/') && exact.has(root)) {
      found.add(root);
      return ' ';
    }
    if (tryToken(token)) return ' ';
    const expanded = expandBraces(token);
    if (expanded.length > 1) {
      let matched = false;
      for (const candidate of expanded) {
        if (found.size >= LIMITS.maxPlanNodes) break;
        if (tryToken(candidate)) matched = true;
      }
      if (matched) return ' ';
    }
    return span;
  });

  // The text and the target of a Markdown link are two tokens.
  for (const raw of rest.replaceAll('](', ' ').match(/[^\s`]+/g) ?? []) {
    if (found.size >= LIMITS.maxPlanNodes) break;
    for (const item of expandBraces(raw)) {
      if (found.size >= LIMITS.maxPlanNodes) break;
      // More than a name: `src/pay.ts:42-50`, `src/a.ts,src/b.ts`, `("src/pay.ts")`.
      if (!tryToken(item)) {
        for (const part of item.match(/[\w@.+\-/[\]()$~&\\]+/g) ?? []) {
          if (!tryToken(part) && part.includes('\\')) for (const piece of part.split('\\')) tryToken(piece);
        }
      }
    }
  }
  return [...found].sort();
}
