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
 *
 * Where a package is a folder and its files share their names without an import
 * (Go), such a name is an edge to the folder (`internal/stock/`), and which file
 * declares it is looked up when asked.
 */
import { nodeId, rootSymbol, splitNodeId, type FileInfo, type ImportInfo, type SymbolInfo } from './model.ts';
import { packageFolder, resolveAmong, type Aliases } from './resolve.ts';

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
  /** Go: folder -> its files, and the name of the package others import from it */
  private folders = new Map<string, { files: Set<string>; name: string | null }>();
  /** What import paths resolve to has changed: every file's edges are recomputed at the next question. */
  private stale = false;

  /** Every source file of the repository, parsed yet or not: what an import path can resolve to. */
  setUniverse(paths: Iterable<string>): void {
    const next = new Set(paths);
    if (next.size === this.universe.size && [...next].every((path) => this.universe.has(path))) return;
    this.universe = next;
    for (const path of [...this.entries.keys()]) if (!next.has(path)) this.forget(path);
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
    if (info.package) {
      const folder = packageFolder(path);
      let known = this.folders.get(folder);
      if (!known) this.folders.set(folder, (known = { files: new Set(), name: null }));
      known.files.add(path);
      if (!path.endsWith('_test.go') && info.package !== 'main' && known.name !== info.package) {
        known.name = info.package;
        this.stale = true;
      }
    }
    if (!this.universe.has(path)) {
      this.universe.add(path);
      this.stale = true;
    }
    if (!this.stale) this.link(path);
  }

  delete(path: string): void {
    if (!this.entries.has(path)) return;
    if (!this.stale) this.unlink(path);
    this.forget(path);
  }

  private forget(path: string): void {
    this.entries.delete(path);
    if (path.endsWith('.go')) this.folders.get(packageFolder(path))?.files.delete(path);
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
      // A name no file of the package declares: a predeclared one, or one that is not there yet.
      if (resolved.endsWith('/')) continue;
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
      const folder = this.incoming.get(packageFolder(path));
      const shared = folder ? [...(this.entries.get(path)?.top.keys() ?? [])].map((name) => folder.get(name) ?? []) : [];
      for (const users of [...(this.incoming.get(path)?.values() ?? []), ...shared]) for (const user of users) if (splitNodeId(user).path !== path) found.add(user);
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
    const folder = info.package ? packageFolder(path) : null;

    const imports = new Map<string, RawTarget>();
    entry.fileOut = [];
    for (const item of info.imports) {
      // Python: `from pkg import mod` names a module when there is one.
      const module = path.endsWith('.py') && item.imported !== '*' ? this.resolve(path, `${item.from}/${item.imported}`) : null;
      const file = module ?? this.resolve(path, item.from);
      if (!file || file === path) continue;
      const target = { file, name: module || item.imported === '*' ? '' : item.imported };
      imports.set(item.local || this.packageName(item, file), target);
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
        // A Go method may be in another file than its type.
        if (ref === root && !(folder && !entry.top.has(root))) continue;
        // A declaration of this file wins over an import of the same name.
        if (entry.top.has(ref)) add(path, ref);
        else {
          const imported = imports.get(ref);
          // A namespace import counts as a use of the file only when no member of it can be named.
          if (imported && (imported.name !== '' || !symbol.memberRefs.some((member) => member.startsWith(`${ref}.`)))) add(imported.file, imported.name);
          else if (folder && !imported) add(folder, ref);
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
  resolve(from: string, specifier: string, among: ReadonlySet<string> = this.universe): string | null {
    return resolveAmong(from, specifier, among, this.aliases);
  }

  /** The files of a Go package, as `packageFolder` writes it. */
  filesOf(folder: string): string[] {
    return [...(this.folders.get(folder)?.files ?? [])];
  }

  /** The name an import has when none is written: that of the package, or by custom the end of its path. */
  private packageName({ from }: ImportInfo, folder?: string | null): string {
    return (folder && this.folders.get(folder)?.name) || (from.replace(/\/v\d+$/, '').split('/').at(-1) as string);
  }

  /** Go: the folder of the package that `qualifier` stands for in a file with these imports; null when it is not in this repository. */
  qualified(path: string, imports: readonly ImportInfo[], qualifier: string): string | null {
    for (const item of imports) {
      if (item.local && item.local !== qualifier) continue;
      const folder = this.resolve(path, item.from);
      if (item.local || this.packageName(item, folder) === qualifier) return folder;
    }
    return null;
  }

  /** Whether this file may use something of one of `sources`: it imports one, or is of the same package. */
  reaches(path: string, sources: ReadonlySet<string>): boolean {
    const info = this.file(path);
    if (!info) return false;
    const targets = new Set(info.imports.map((item) => this.resolve(path, item.from)));
    if (info.package) targets.add(packageFolder(path));
    return [...sources].some((source) => targets.has(source) || (source.endsWith('.go') && targets.has(packageFolder(source))));
  }

  /** Where `name`, imported from `file`, is declared, by the files of this checkout; an empty symbol when that cannot be told. */
  origin(file: string, name: string): { path: string; symbol: string } {
    this.refresh();
    return splitNodeId(this.canonical(file, name, 0));
  }

  /** The node that `name`, as exported by `file`, really is: follows default exports, aliases and re-exports. */
  private canonical(file: string, name: string, depth: number): string {
    const entry = this.entries.get(file);
    if (name && file.endsWith('/')) {
      const files = [...(this.folders.get(file)?.files ?? [])].filter((path) => this.entries.get(path)?.top.has(name)).sort();
      const found = files.find((path) => !path.endsWith('_test.go')) ?? files[0];
      return found ? nodeId(found, name) : file;
    }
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
    if (entry?.info.package) frontier.push([packageFolder(path), symbol]);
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
