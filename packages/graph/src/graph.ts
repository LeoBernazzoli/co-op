/**
 * The code graph of one checkout: files and symbols as nodes, "uses" as edges.
 *
 * It is built locally and never leaves the machine. What travels between
 * machines are node ids (`path#Symbol`), and each side looks them up in its own
 * graph to decide whether someone else's change is near what it is touching.
 *
 * Edges are kept per file in a raw form ("this symbol uses the name N imported
 * from file F") and turned into node ids when asked, so re-reading one file
 * after an edit never means recomputing the others.
 */
import { posix } from 'node:path';
import { nodeId, rootSymbol, splitNodeId, type FileInfo, type SymbolInfo } from './model.ts';

/** Import aliases from tsconfig: `baseUrl` and `paths`, already relative to the repository root. */
export interface Aliases {
  baseUrl: string | null;
  /** `@/*` -> prefix `@/`, suffix ``, targets `src/*`. A pattern without `*` is `exact`. */
  paths: { prefix: string; suffix: string; targets: string[]; exact?: boolean }[];
  /** Per-package configs, `[folder, its aliases]`, deepest folder first: a file takes those of the nearest folder above it. */
  nested?: [string, Aliases][];
}

const EXTENSIONS = ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '.mts', '.mjs', '.cts', '.cjs'];
/** TypeScript sources are imported by the name of the file they compile to. */
const COMPILED_FROM: Record<string, string[]> = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };
const MAX_REEXPORT_DEPTH = 5;

/** A use of `name` as exported by `file`; an empty name is the file as a whole. */
interface RawTarget {
  file: string;
  name: string;
}

interface Entry {
  info: FileInfo;
  top: Map<string, SymbolInfo>;
  /** symbol name -> what it uses */
  out: Map<string, RawTarget[]>;
  /** every import of the file, whoever uses it */
  fileOut: RawTarget[];
  /** resolved source file of each re-export, parallel to `info.reexports` */
  reexportFrom: (string | null)[];
}

export class CodeGraph {
  private universe = new Set<string>();
  private entries = new Map<string, Entry>();
  private aliases: Aliases = { baseUrl: null, paths: [] };
  /** target file -> name -> ids of the symbols using it */
  private incoming = new Map<string, Map<string, Set<string>>>();
  /** file -> files that re-export from it */
  private reexporters = new Map<string, Set<string>>();
  /** What import paths resolve to has changed: every file's edges are recomputed at the next question. */
  private stale = false;

  /** Every source file of the repository, parsed yet or not: what an import path can resolve to. */
  setUniverse(paths: Iterable<string>): void {
    const next = new Set(paths);
    if (next.size === this.universe.size && [...next].every((path) => this.universe.has(path))) return;
    this.universe = next;
    for (const path of [...this.entries.keys()]) if (!next.has(path)) this.entries.delete(path);
    this.stale = true;
  }

  setAliases(aliases: Aliases): void {
    this.aliases = aliases;
    this.stale = true;
  }

  set(path: string, info: FileInfo): void {
    if (!this.stale && this.entries.has(path)) this.unlink(path);
    const top = new Map<string, SymbolInfo>();
    for (const symbol of info.symbols) if (!top.has(symbol.name)) top.set(symbol.name, symbol);
    this.entries.set(path, { info, top, out: new Map(), fileOut: [], reexportFrom: [] });
    if (!this.universe.has(path)) {
      this.universe.add(path);
      this.stale = true;
    }
    if (!this.stale) this.link(path);
  }

  delete(path: string): void {
    if (!this.entries.has(path)) return;
    if (!this.stale) this.unlink(path);
    this.entries.delete(path);
  }

  has(path: string): boolean {
    return this.entries.has(path);
  }

  get size(): number {
    return this.entries.size;
  }

  file(path: string): FileInfo | null {
    return this.entries.get(path)?.info ?? null;
  }

  symbol(id: string): SymbolInfo | null {
    const { path, symbol } = splitNodeId(id);
    return (symbol && this.entries.get(path)?.top.get(symbol)) || null;
  }

  /** What this node uses: other symbols of the repository, or whole files when no symbol can be named. */
  uses(id: string): string[] {
    this.refresh();
    const { path, symbol } = splitNodeId(id);
    const entry = this.entries.get(path);
    if (!entry) return [];
    const raw = symbol ? (entry.out.get(symbol) ?? []) : [...entry.fileOut, ...[...entry.out.values()].flat()];
    const found = new Set<string>();
    for (const target of raw) {
      const resolved = this.canonical(target.file, target.name, 0);
      if (resolved !== id && splitNodeId(resolved).path !== (symbol ? '' : path)) found.add(resolved);
    }
    return [...found].sort();
  }

  /**
   * Who uses this node. Uses of a class member cannot be told apart by syntax
   * (`x.save()` could be anyone's `save`), so a member answers for its class.
   */
  usedBy(id: string): string[] {
    this.refresh();
    const { path, symbol } = splitNodeId(id);
    const found = new Set<string>();
    if (!symbol) {
      for (const users of this.incoming.get(path)?.values() ?? []) for (const user of users) if (splitNodeId(user).path !== path) found.add(user);
      return [...found].sort();
    }
    const root = rootSymbol(symbol);
    for (const [file, name] of this.knownAs(path, root)) {
      for (const user of this.incoming.get(file)?.get(name) ?? []) {
        const from = splitNodeId(user);
        if (from.path === path && rootSymbol(from.symbol) === root) continue;
        found.add(user);
      }
    }
    return [...found].sort();
  }

  /** Node ids for a file path, a `path#Symbol`, or a bare symbol or member name. */
  find(query: string, limit = 20): string[] {
    this.refresh();
    const q = query.trim().replace(/^\.\//, '');
    if (!q) return [];
    if (q.includes('#')) return this.symbol(q) ? [q] : [];
    if (this.entries.has(q)) return [q];
    const found: string[] = [];
    for (const [path, entry] of this.entries) {
      for (const name of entry.top.keys()) {
        if (name !== q && !name.endsWith(`.${q}`)) continue;
        found.push(nodeId(path, name));
        if (found.length >= limit) return found;
      }
    }
    if (found.length === 0) {
      // A partial path, when it names exactly one file.
      const files = [...this.entries.keys()].filter((path) => path.endsWith(`/${q}`));
      if (files.length === 1 && files[0]) return [files[0]];
    }
    return found;
  }

  // ---- building ------------------------------------------------------------------------------

  private refresh(): void {
    if (!this.stale) return;
    this.incoming.clear();
    this.reexporters.clear();
    this.stale = false;
    for (const path of this.entries.keys()) this.link(path);
  }

  private use(file: string, name: string, user: string): void {
    let byName = this.incoming.get(file);
    if (!byName) this.incoming.set(file, (byName = new Map()));
    let users = byName.get(name);
    if (!users) byName.set(name, (users = new Set()));
    users.add(user);
  }

  private link(path: string): void {
    const entry = this.entries.get(path);
    if (!entry) return;
    const { info } = entry;

    const imports = new Map<string, RawTarget>();
    entry.fileOut = [];
    for (const item of info.imports) {
      // Python: `from pkg import mod` names a module when there is one.
      const module = path.endsWith('.py') && item.imported !== '*' ? this.resolve(path, `${item.from}/${item.imported}`) : null;
      const file = module ?? this.resolve(path, item.from);
      if (!file || file === path) continue;
      const target = { file, name: module || item.imported === '*' ? '' : item.imported };
      imports.set(item.local, target);
      entry.fileOut.push(target);
    }

    entry.out = new Map();
    for (const symbol of info.symbols) {
      const user = nodeId(path, symbol.name);
      const root = rootSymbol(symbol.name);
      const targets = entry.out.get(symbol.name) ?? [];
      const seen = new Set(targets.map((t) => `${t.file}\n${t.name}`));
      const add = (file: string, name: string) => {
        const key = `${file}\n${name}`;
        if (seen.has(key)) return;
        seen.add(key);
        targets.push({ file, name });
        this.use(file, name, user);
      };
      for (const ref of symbol.refs) {
        if (ref === root) continue;
        // A declaration of this file wins over an import of the same name.
        if (entry.top.has(ref)) add(path, ref);
        else {
          const imported = imports.get(ref);
          // A namespace import counts as a use of the file only when no member of it can be named.
          if (imported && (imported.name !== '' || !symbol.memberRefs.some((member) => member.startsWith(`${ref}.`)))) add(imported.file, imported.name);
        }
      }
      for (const member of symbol.memberRefs) {
        const dot = member.indexOf('.');
        const namespace = imports.get(member.slice(0, dot));
        if (namespace && namespace.name === '') add(namespace.file, member.slice(dot + 1));
      }
      entry.out.set(symbol.name, targets);
    }

    entry.reexportFrom = info.reexports.map((item) => this.resolve(path, item.from));
    for (const file of entry.reexportFrom) {
      if (!file) continue;
      let set = this.reexporters.get(file);
      if (!set) this.reexporters.set(file, (set = new Set()));
      set.add(path);
    }
  }

  private unlink(path: string): void {
    const entry = this.entries.get(path);
    if (!entry) return;
    for (const [symbol, targets] of entry.out) {
      const user = nodeId(path, symbol);
      for (const target of targets) this.incoming.get(target.file)?.get(target.name)?.delete(user);
    }
    for (const file of entry.reexportFrom) if (file) this.reexporters.get(file)?.delete(path);
  }

  // ---- names to nodes ------------------------------------------------------------------------

  /** Resolve an import even when the importing file has not been written yet. */
  resolve(from: string, specifier: string): string | null {
    const bases: string[] = [];
    const python = from.endsWith('.py');
    if (specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../')) {
      bases.push(posix.join(posix.dirname(from), specifier));
    } else if (python) {
      // From the repository root, a `src/` layout, or next to a script run from its own folder.
      bases.push(specifier, `src/${specifier}`, posix.join(posix.dirname(from), specifier));
    } else {
      const aliases = this.aliases.nested?.find(([dir]) => from.startsWith(`${dir}/`))?.[1] ?? this.aliases;
      for (const alias of aliases.paths) {
        if (alias.exact ? specifier !== alias.prefix : specifier.length < alias.prefix.length + alias.suffix.length) continue;
        if (!specifier.startsWith(alias.prefix) || !specifier.endsWith(alias.suffix)) continue;
        const star = specifier.slice(alias.prefix.length, specifier.length - alias.suffix.length);
        for (const target of alias.targets) bases.push(posix.normalize(target.replace('*', star)));
      }
      if (aliases.baseUrl !== null) bases.push(posix.join(aliases.baseUrl, specifier));
    }
    for (const base of bases) {
      const hit = this.probe(base, python);
      if (hit) return hit;
    }
    return null;
  }

  private probe(base: string, python: boolean): string | null {
    const clean = posix.normalize(base).replace(/^\.\//, '').replace(/\/$/, '');
    if (!clean || clean === '.' || clean.startsWith('../')) return null;
    if (python) return [`${clean}.py`, `${clean}/__init__.py`].find((path) => this.universe.has(path)) ?? null;
    if (this.universe.has(clean)) return clean;
    for (const extension of EXTENSIONS) if (this.universe.has(clean + extension)) return clean + extension;
    const extension = posix.extname(clean);
    for (const source of COMPILED_FROM[extension] ?? []) {
      const candidate = clean.slice(0, -extension.length) + source;
      if (this.universe.has(candidate)) return candidate;
    }
    for (const index of EXTENSIONS) if (this.universe.has(`${clean}/index${index}`)) return `${clean}/index${index}`;
    return null;
  }

  /** The node that `name`, as exported by `file`, really is: follows default exports, aliases and re-exports. */
  private canonical(file: string, name: string, depth: number): string {
    const entry = this.entries.get(file);
    if (!name || !entry || depth > MAX_REEXPORT_DEPTH) return file;
    const { info } = entry;
    if (name === 'default' && info.defaultExport && entry.top.has(info.defaultExport)) return nodeId(file, info.defaultExport);
    if (name !== 'default' && entry.top.has(name)) return nodeId(file, name);
    const alias = info.exportAliases[name];
    if (alias && entry.top.has(alias)) return nodeId(file, alias);
    for (const [index, item] of info.reexports.entries()) {
      const source = entry.reexportFrom[index];
      if (!source || item.exported !== name) continue;
      return item.imported === '*' ? source : this.canonical(source, item.imported, depth + 1);
    }
    for (const [index, item] of info.reexports.entries()) {
      const source = entry.reexportFrom[index];
      if (!source || item.exported !== '*' || name === 'default') continue;
      const resolved = this.canonical(source, name, depth + 1);
      if (resolved.includes('#')) return resolved;
    }
    return file;
  }

  /** Every `(file, name)` an importer can write to reach this symbol: itself, its aliases, and re-exports of it. */
  private knownAs(path: string, symbol: string): [string, string][] {
    const found = new Map<string, [string, string]>();
    let frontier: [string, string][] = [[path, symbol]];
    const entry = this.entries.get(path);
    if (entry?.info.defaultExport === symbol) frontier.push([path, 'default']);
    for (const [exported, local] of Object.entries(entry?.info.exportAliases ?? {})) if (local === symbol) frontier.push([path, exported]);

    for (let depth = 0; depth <= MAX_REEXPORT_DEPTH && frontier.length > 0; depth++) {
      const next: [string, string][] = [];
      for (const pair of frontier) {
        const key = `${pair[0]}\n${pair[1]}`;
        if (found.has(key)) continue;
        found.set(key, pair);
        const [file, name] = pair;
        for (const barrel of this.reexporters.get(file) ?? []) {
          const via = this.entries.get(barrel);
          if (!via) continue;
          for (const [index, item] of via.info.reexports.entries()) {
            if (via.reexportFrom[index] !== file) continue;
            if (item.exported === '*' && name !== 'default') next.push([barrel, name]);
            else if (item.imported === name) next.push([barrel, item.exported]);
          }
        }
      }
      frontier = next;
    }
    return [...found.values()];
  }
}
