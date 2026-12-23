/**
 * The checkout's code graph, as the daemon uses it: kept up to date in the
 * background, asked which symbols a change touches and what is near them.
 *
 * The parser (tree-sitter, a few MB of WebAssembly) lives in its own bundle and
 * is loaded here, by the daemon only: the hook client that runs at every tool
 * call never pays for it. If it cannot be loaded, coop works at file level.
 */
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { Aliases, CodeGraph, Extractor, FileInfo, ImportInfo } from '@coop/graph';
import { TOP_LEVEL, nodeId, symbolsAt } from '@coop/graph/model';
import { LIMITS } from '@coop/protocol';
import { fileAt, knownFiles, type FileHunks } from './git.ts';
import { lineEnds } from './merge.ts';
import type { Repo } from './repo.ts';

const MAX_FILES = 8000;
const MAX_SOURCE_BYTES = 512 * 1024;
const MAX_BASE_VERSIONS = 400;
/** How long one slice of background indexing may keep the daemon busy. */
const SLICE_MS = 25;
const MAX_RELATED_SYMBOLS = 30;
const MAX_PLAN_NAMES = 60;

/** What one symbol being edited is connected to. */
export interface Relations {
  symbol: string;
  uses: Set<string>;
  usedBy: Set<string>;
}

/** JSON with comments and trailing commas, as tsconfig files are written. */
function parseLooseJson(text: string): unknown {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i] as string;
    if (inString) {
      out += char;
      if (char === '\\') out += text[++i] ?? '';
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
      out += char;
    } else if (char === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (char === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
    } else out += char;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

interface Options {
  baseUrl?: string;
  paths?: Record<string, unknown>;
  /** Folder of the config that declares `paths`: what they are relative to without a `baseUrl`. */
  pathsDir?: string;
}

/**
 * `baseUrl` and `paths` of one config, repository-relative, with those it `extends`
 * by a relative path underneath: what the child declares wins, as in TypeScript.
 * shortcut: `extends` naming a package (`@tsconfig/node22`) is skipped, read node_modules when one with `paths` shows up.
 */
function readOptions(root: string, file: string, depth = 0): Options {
  const config = parseLooseJson(readFileSync(join(root, file), 'utf8')) as { extends?: unknown; compilerOptions?: { baseUrl?: unknown; paths?: unknown } };
  const dir = posix.dirname(file);
  const merged: Options = {};
  for (const parent of [config.extends].flat()) {
    // The depth limit also ends a cycle.
    if (typeof parent !== 'string' || !/^\.\.?\//.test(parent) || depth >= 8) continue;
    const path = posix.join(dir, parent.endsWith('.json') ? parent : `${parent}.json`);
    try {
      if (!path.startsWith('../')) Object.assign(merged, readOptions(root, path, depth + 1));
    } catch {
      // A parent that cannot be read takes nothing from the child.
    }
  }
  const options = config.compilerOptions ?? {};
  if (typeof options.baseUrl === 'string') merged.baseUrl = posix.join(dir, options.baseUrl.replace(/\\/g, '/'));
  if (options.paths && typeof options.paths === 'object') Object.assign(merged, { paths: options.paths, pathsDir: dir });
  return merged;
}

function aliasesIn(root: string, dir: string): Aliases | null {
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    try {
      const options = readOptions(root, posix.join(dir, name));
      const paths: Aliases['paths'] = [];
      for (const [pattern, targets] of Object.entries(options.paths ?? {})) {
        if (!Array.isArray(targets)) continue;
        const star = pattern.indexOf('*');
        paths.push({
          prefix: star < 0 ? pattern : pattern.slice(0, star),
          suffix: star < 0 ? '' : pattern.slice(star + 1),
          exact: star < 0,
          targets: targets.filter((t): t is string => typeof t === 'string').map((t) => posix.join(options.baseUrl ?? options.pathsDir ?? '.', t.replace(/\\/g, '/'))),
        });
      }
      return { baseUrl: options.baseUrl ?? null, paths };
    } catch {
      // No such file, or not readable as JSON: try the next one.
    }
  }
  return null;
}

/**
 * `baseUrl` and `paths` of the root tsconfig or jsconfig, and of every other
 * folder of `files` that has one of its own.
 */
export function loadAliases(root: string, files: readonly string[] = []): Aliases {
  const dirs = new Set(files.filter((file) => /\/[tj]sconfig\.json$/.test(file)).map((file) => posix.dirname(file)));
  const nested: [string, Aliases][] = [];
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    const aliases = aliasesIn(root, dir);
    if (aliases) nested.push([dir, aliases]);
  }
  return { ...(aliasesIn(root, '.') ?? { baseUrl: null, paths: [] }), nested };
}

export class LocalGraph {
  private stats = new Map<string, string>();
  private queue: string[] = [];
  private pumping = false;
  private total = 0;
  private leftOut = 0;
  private baseVersions = new Map<string, FileInfo | null>();
  private checked = new Map<string, FileInfo | null>();
  private readonly repo: Repo;
  private readonly graph: CodeGraph;
  private readonly extract: Extractor;
  private readonly supported: (path: string) => boolean;
  private readonly log: (line: string) => void;

  private constructor(repo: Repo, graph: CodeGraph, extract: Extractor, supported: (path: string) => boolean, log: (line: string) => void) {
    this.repo = repo;
    this.graph = graph;
    this.extract = extract;
    this.supported = supported;
    this.log = log;
  }

  /** Null when the graph is switched off (`COOP_GRAPH=off`) or its bundle cannot be loaded. */
  static async load(repo: Repo, log: (line: string) => void): Promise<LocalGraph | null> {
    if (/^(off|0|false|no)$/i.test(process.env.COOP_GRAPH?.trim() ?? '')) return null;
    try {
      // A sibling file of the bundle, resolved at run time so that it is not bundled into the hook client.
      const location = new URL('./graph.mjs', import.meta.url).href;
      const module = (await import(location)) as typeof import('@coop/graph');
      // The first rescan after this fills it: see `sync`.
      return new LocalGraph(repo, new module.CodeGraph(), await module.loadExtractor(), module.isSupported, log);
    } catch (error) {
      log(`code graph unavailable, working at file level: ${String(error)}`);
      return null;
    }
  }

  get progress(): { indexed: number; total: number; leftOut: number; indexing: boolean } {
    return { indexed: Math.max(0, this.total - this.queue.length), total: this.total, leftOut: this.leftOut, indexing: this.queue.length > 0 };
  }

  get code(): CodeGraph {
    return this.graph;
  }

  isSupported(path: string): boolean {
    return this.supported(path);
  }

  /** Reuse unchanged consumers and providers across hooks. Neither side enters the live graph. */
  private inspect(path: string, text: string, check: 'imports' | 'exports'): FileInfo | null {
    const key = `${check}:${path}:${createHash('sha1').update(text).digest('base64url')}`;
    const cached = this.checked.get(key);
    if (cached !== undefined) return cached;
    let info: FileInfo | null = null;
    try {
      info = this.extract(path, text, check);
    } catch {
      // Even if parsing fails, the normal trial merge and edit policy must still run.
    }
    if (this.checked.size >= 32) this.checked.delete(this.checked.keys().next().value as string);
    this.checked.set(key, info);
    return info;
  }

  /** Resolve named imports in a proposed file without putting it in the checkout's graph. */
  imports(path: string, text: string): Map<string, ImportInfo[]> {
    const result = new Map<string, ImportInfo[]>();
    const add = (source: string, item: ImportInfo) => {
      if (!result.has(source)) result.set(source, []);
      result.get(source)!.push(item);
    };
    for (const item of this.inspect(path, text, 'imports')?.imports ?? []) {
      if (item.imported === 'default' || item.imported === '*') continue;
      // Python: `from pkg import sub` is the module pkg/sub.py when there is one, whatever pkg/__init__.py binds.
      if (path.endsWith('.py') && this.graph.resolve(path, `${item.from}/${item.imported}`)) continue;
      const source = this.graph.resolve(path, item.from);
      if (!source || source === path) continue;
      add(source, item);
      // `from models import Loan`, where models/__init__.py has it from models/loan.py: its fields are declared there.
      const origin = this.graph.origin(source, item.imported);
      if (origin.symbol && origin.path !== source && origin.path !== path) add(origin.path, { ...item, imported: origin.symbol, indirect: true });
    }
    return result;
  }

  /** The files of `gone`, no longer in the checkout, that this file imports and nothing here stands in for (#93). */
  lost(path: string, text: string, gone: ReadonlySet<string>): Set<string> {
    const found = new Set<string>();
    if (!gone.size) return found;
    const dir = posix.dirname(path);
    const inPackage = path.endsWith('.py') && this.graph.resolve('x.py', dir) === `${dir}/__init__.py`;
    for (const { from, names } of this.inspect(path, text, 'imports')?.modules ?? []) {
      // In a package `import redis` is never the redis.py next to the file: look from the root only.
      const at = inPackage && !from.startsWith('.') ? 'x.py' : path;
      const now = this.graph.resolve(at, from);
      const whole = now ? null : this.graph.resolve(at, from, gone);
      if (whole && !names.length) found.add(whole);
      for (const name of names) {
        if (this.graph.resolve(at, `${from}/${name}`)) continue;
        const source = this.graph.resolve(at, `${from}/${name}`, gone) ?? whole;
        // `from pkg import name`: pkg/__init__.py may supply what pkg/name.py was.
        if (source && !(now && this.mayExport(now, name))) found.add(source);
      }
    }
    return found;
  }

  private mayExport(path: string, name: string): boolean {
    const exports = this.inspect(path, readFileSync(join(this.repo.root, path), 'utf8'), 'exports')?.namedExports;
    return !exports || exports.has(name) || exports.has('*');
  }

  /** Only report names present here and absent there. A star re-export could still supply a name. */
  removed(path: string, here: string, there: string, imports: ImportInfo[]): string[] {
    const before = this.inspect(path, here, 'exports')?.namedExports;
    const after = this.inspect(path, there, 'exports')?.namedExports;
    if (!before || !after || after.has('*')) return [];
    const missing = new Set<string>();
    for (const { imported, fields, indirect } of imports) {
      if (!before.has(imported)) continue;
      if (!after.has(imported)) {
        if (!indirect) missing.add(imported);
      } else {
        const oldFields = before.get(imported);
        const newFields = after.get(imported);
        if (!oldFields || !newFields) continue;
        for (const key of fields ?? []) if (oldFields.has(key) && !newFields.has(key) && !newFields.has(`${key}()`)) missing.add(`${imported}.${key}`);
      }
    }
    return [...missing];
  }

  /**
   * What an imported function asks for in `now` and not in `was`, and a use in the importing file does not give:
   * required props missing from a `<Name />`, required parameters past the arguments of a call that `was` accepted.
   * By imported name. Not for JavaScript, where a missing argument still runs.
   */
  gained(path: string, was: string, now: string, imports: ImportInfo[]): Map<string, string[]> {
    const found = new Map<string, string[]>();
    const before = /\.([mc]?tsx?|py)$/.test(path) ? this.inspect(path, was, 'exports')?.signatures : undefined;
    const after = before && this.inspect(path, now, 'exports')?.signatures;
    if (!before || !after) return found;
    for (const { imported, jsx = [], calls = [] } of imports) {
      const old = before.get(imported);
      const next = after.get(imported);
      if (!old || !next) continue;
      const parts = new Set<string>();
      if (old.props && next.props) for (const given of jsx) for (const prop of next.props) if (!old.props.has(prop) && !given.includes(prop)) parts.add(prop);
      // A parameter put in the middle: the new ones by name, not the last ones.
      const added = next.params.filter((param) => !old.params.includes(param));
      for (const count of calls) {
        if (count < old.params.length) continue;
        const short = next.params.slice(count);
        for (const param of short.length === added.length ? added : short) parts.add(param);
      }
      if (parts.size) found.set(imported, [...parts]);
    }
    return found;
  }

  /** Look at the whole repository again: new and removed files, and anything changed behind our back. */
  async sync(): Promise<void> {
    const known = await knownFiles(this.repo.root);
    const sources = known.filter(this.supported);
    const files = sources.slice(0, MAX_FILES);
    this.graph.setUniverse(files);
    this.graph.setAliases(loadAliases(this.repo.root, known));
    const present = new Set(files);
    for (const path of this.stats.keys()) if (!present.has(path)) this.stats.delete(path);
    this.total = files.length;
    this.leftOut = sources.length - files.length;
    this.queue = files;
    this.pump();
  }

  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    const slice = () => {
      const until = Date.now() + SLICE_MS;
      while (this.queue.length > 0 && Date.now() < until) this.refresh(this.queue.pop() as string);
      if (this.queue.length > 0) setImmediate(slice);
      else this.pumping = false;
    };
    setImmediate(slice);
  }

  /** Re-read one file if it changed on disk since it was last parsed. */
  refresh(path: string): void {
    let signature: string;
    try {
      const stat = statSync(join(this.repo.root, path));
      if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) throw new Error('not a source file');
      signature = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      this.stats.delete(path);
      this.graph.delete(path);
      return;
    }
    if (this.stats.get(path) === signature) return;
    this.stats.set(path, signature);
    let info: FileInfo | null = null;
    try {
      info = this.extract(path, readFileSync(join(this.repo.root, path), 'utf8'));
    } catch (error) {
      this.log(`could not parse ${path}: ${String(error)}`);
    }
    if (info) this.graph.set(path, info);
    else this.graph.delete(path);
  }

  private async baseVersion(base: string, path: string): Promise<FileInfo | null> {
    const key = `${base}:${path}`;
    const known = this.baseVersions.get(key);
    if (known !== undefined) return known;
    const text = await fileAt(this.repo.root, base, path);
    let info: FileInfo | null = null;
    try {
      if (text !== null && text.length <= MAX_SOURCE_BYTES) info = this.extract(path, text);
    } catch {
      // Unparseable at the base: only the current side is used.
    }
    if (this.baseVersions.size >= MAX_BASE_VERSIONS) this.baseVersions.delete(this.baseVersions.keys().next().value as string);
    this.baseVersions.set(key, info);
    return info;
  }

  /**
   * The declarations a changed file's diff touches: on the current side, and on
   * the base side, so that a function that was removed or renamed is still
   * named. Undefined when nothing can be said and the whole file must be assumed.
   */
  async changedSymbols(path: string, base: string | null, hunks: FileHunks | undefined): Promise<string[] | undefined> {
    if (!this.supported(path)) return undefined;
    this.refresh(path);
    const current = this.graph.file(path);
    const names = new Set<string>();
    if (!hunks) {
      // New and untracked: everything it declares.
      if (!current) return undefined;
      for (const symbol of current.symbols) if (!symbol.name.includes('.')) names.add(symbol.name);
      if (names.size === 0) names.add(TOP_LEVEL);
    } else {
      if (current) for (const name of symbolsAt(current, hunks.newRanges, LIMITS.maxSymbols)) names.add(name);
      if (base && hunks.oldRanges.length > 0) {
        const before = await this.baseVersion(base, path);
        if (before) for (const name of symbolsAt(before, hunks.oldRanges, LIMITS.maxSymbols)) names.add(name);
        else if (!current) return undefined;
      }
    }
    if (names.size === 0) return undefined;
    const ordered = [...names].filter((name) => name !== TOP_LEVEL);
    if (names.has(TOP_LEVEL)) ordered.push(TOP_LEVEL);
    return ordered.slice(0, LIMITS.maxSymbols);
  }

  /**
   * Which declarations an Edit is about to touch, found by locating the text it
   * replaces in the file as it is now. Null when that cannot be told (a whole-file
   * Write, a notebook, text that is not there): the whole file is then assumed.
   */
  editTargets(tool: string, input: Record<string, unknown>, path: string): string[] | null {
    if (!this.supported(path)) return null;
    const edits: { old: unknown; all: unknown }[] =
      tool === 'Edit'
        ? [{ old: input.old_string, all: input.replace_all }]
        : tool === 'MultiEdit' && Array.isArray(input.edits)
          ? (input.edits as Record<string, unknown>[]).map((edit) => ({ old: edit?.old_string, all: edit?.replace_all }))
          : [];
    // A translated patch says which lines it changes (translate.ts).
    const known = Array.isArray(input.lines) ? (input.lines as [number, number][]) : [];
    if (edits.length === 0 && known.length === 0) return null;
    let text: string;
    try {
      text = readFileSync(join(this.repo.root, path), 'utf8');
    } catch {
      return null;
    }
    this.refresh(path);
    const info = this.graph.file(path);
    if (!info) return null;

    const lineOf = (offset: number): number => {
      let line = 1;
      for (let i = text.indexOf('\n'); i >= 0 && i < offset; i = text.indexOf('\n', i + 1)) line++;
      return line;
    };
    // Claude Code's Edit matches `\n` against a CRLF file: look in LF, where the lines are the same.
    const crlf = lineEnds(text) === 'crlf';
    if (crlf) text = text.replace(/\r\n/g, '\n');
    const ranges: [number, number][] = [...known];
    for (const edit of edits) {
      const all = edit.all;
      const old = crlf && typeof edit.old === 'string' ? edit.old.replace(/\r\n/g, '\n') : edit.old;
      if (typeof old !== 'string' || !old.trim()) return null;
      const lead = old.length - old.trimStart().length;
      const body = old.trim().length;
      let at = text.indexOf(old);
      if (at < 0) return null;
      while (at >= 0) {
        ranges.push([lineOf(at + lead), lineOf(at + lead + body - 1)]);
        if (all !== true) break;
        at = text.indexOf(old, at + old.length);
      }
    }
    return symbolsAt(info, ranges, LIMITS.maxSymbols);
  }

  /** What the symbols being edited use and are used by. With no known targets: every top-level declaration of the file. */
  relations(path: string, targets: string[] | null): Relations[] {
    const info = this.graph.file(path);
    if (!info) return [];
    const names = (targets ?? info.symbols.filter((s) => !s.name.includes('.')).map((s) => s.name)).filter((name) => name !== TOP_LEVEL);
    return names.slice(0, MAX_RELATED_SYMBOLS).map((symbol) => {
      const id = nodeId(path, symbol);
      return { symbol, uses: new Set(this.graph.uses(id)), usedBy: new Set(this.graph.usedBy(id)) };
    });
  }

  /**
   * Declarations a plan names in code spans (`Toolbar`, `Store.add`), by file.
   * Only a name that identifies exactly one declaration of the repository counts.
   */
  namedIn(text: string): Map<string, string[]> {
    const found = new Map<string, string[]>();
    const tried = new Set<string>();
    for (const match of text.matchAll(/`([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)(?:\(\))?`/g)) {
      const name = match[1] as string;
      if (name.length < 3 || tried.has(name)) continue;
      if (tried.size >= MAX_PLAN_NAMES) break;
      tried.add(name);
      const ids = this.graph.find(name, 2);
      const hash = ids[0]?.indexOf('#') ?? -1;
      if (ids.length !== 1 || !ids[0] || hash < 0) continue;
      const path = ids[0].slice(0, hash);
      found.set(path, [...(found.get(path) ?? []), ids[0].slice(hash + 1)]);
    }
    return found;
  }
}
