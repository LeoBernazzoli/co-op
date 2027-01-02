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
 * declares it is looked up when asked. Where a namespace is in no path at all (Java, C#), it is an edge to the
 * language (`*.java`), and `declarers` tells whose it is.
 */
import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { nodeId, rootSymbol, splitNodeId, type FileInfo, type ImportInfo, type SymbolInfo } from './model.ts';
import { besideScript, hasPlatformSuffix, packageFolder, resolveAllAmong, resolveAmong, type Aliases } from './resolve.ts';

const MAX_REEXPORT_DEPTH = 5;

/** A use of `name` as exported by `file`; an empty name is the file as a whole. */
interface RawTarget {
  file: string;
  name: string;
  /** Rust: it may come from this file, of which everything is imported. */
  maybe?: true;
}

const languageOf = (path: string): string => path.slice(path.lastIndexOf('.')).toLowerCase();
/** How many folders two paths have in common, from the root. */
const nearness = (a: string, b: string): number => {
  const [x, y] = [a.split('/'), b.split('/')];
  const at = x.findIndex((part, i) => part !== y[i]);
  return at < 0 ? x.length : at;
};

interface Entry {
  info: FileInfo;
  top: Map<string, SymbolInfo>;
  /** symbol name -> what it uses */
  out: Map<string, RawTarget[]>;
  /** every import of the file, whoever uses it */
  fileOut: RawTarget[];
  /** resolved source file of each re-export, parallel to `info.reexports` */
  reexportFrom: string[][];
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
  /** Java, C#: language and name of an outermost type -> the files that declare it */
  private types = new Map<string, Set<string>>();
  /** C#: file -> the namespaces of its `global using`s */
  private globalUsings = new Map<string, string[]>();
  /** What import paths resolve to has changed: every file's edges are recomputed at the next question. */
  private stale = false;
  /** Whether any file in `this.universe` has a React Native platform suffix. */
  private hasPlatforms = false;

  /** Every source file of the repository, parsed yet or not: what an import path can resolve to. */
  setUniverse(paths: Iterable<string>): void {
    const next = new Set(paths);
    if (next.size === this.universe.size && [...next].every((path) => this.universe.has(path))) return;
    this.universe = next;
    this.hasPlatforms = [...next].some(hasPlatformSuffix);
    for (const path of [...this.entries.keys()]) if (!next.has(path)) this.forget(path);
    this.stale = true;
  }

  setAliases(aliases: Aliases): void {
    // Set again at every sync: every edge would be recomputed at the next edit.
    if (isDeepStrictEqual(aliases, this.aliases)) return;
    this.aliases = aliases;
    this.stale = true;
  }

  set(path: string, info: FileInfo): void {
    if (!this.stale && this.entries.has(path)) this.unlink(path);
    const wrapped = this.wraps(path);
    const top = new Map<string, SymbolInfo>();
    for (const symbol of info.symbols) if (!top.has(symbol.name)) top.set(symbol.name, symbol);
    if (info.sees) {
      this.forget(path);
      if (info.global) this.globalUsings.set(path, info.global);
      for (const name of top.keys()) {
        if (name.includes('.')) continue;
        const key = languageOf(path) + name;
        if (!this.types.has(key)) this.types.set(key, new Set());
        this.types.get(key)!.add(path);
      }
    }
    this.entries.set(path, { info, top, out: new Map(), fileOut: [], reexportFrom: [] });
    if (this.wraps(path) !== wrapped) this.stale = true;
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
      if (hasPlatformSuffix(path)) this.hasPlatforms = true;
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
    const entry = this.entries.get(path);
    if (entry?.info.sees) for (const name of entry.top.keys()) this.types.get(languageOf(path) + name)?.delete(path);
    this.entries.delete(path);
    this.globalUsings.delete(path);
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
      if (target.file.startsWith('*')) {
        for (const file of this.declarers(path, target.name)) if (symbol || file !== path) found.add(nodeId(file, target.name));
        continue;
      }
      for (const resolved of this.canonicalAll(target.file, target.name, 0)) {
        // A name no file of the package declares: a predeclared one, or one that is not there yet.
        if (resolved.endsWith('/') || (target.maybe && !splitNodeId(resolved).symbol)) continue;
        if (resolved !== id && splitNodeId(resolved).path !== (symbol ? '' : path)) found.add(resolved);
      }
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
      if (this.entries.get(path)?.info.sees) for (const name of this.entries.get(path)!.top.keys()) if (!name.includes('.')) for (const user of this.usedBy(nodeId(path, name))) found.add(user);
      return this.withoutFiles(found);
    }
    const root = rootSymbol(symbol);
    for (const [file, name] of this.knownAs(path, root)) {
      for (const user of this.incoming.get(file)?.get(name) ?? []) {
        const from = splitNodeId(user);
        if (from.path === path && rootSymbol(from.symbol) === root) continue;
        if (file.startsWith('*') && !this.declarers(from.path, root).includes(path)) continue;
        found.add(user);
      }
    }
    return this.withoutFiles(found);
  }

  /** A file that uses it outside its declarations is named by its path, and not also when one of its declarations is named. */
  private withoutFiles(found: Set<string>): string[] {
    const named = new Set([...found].filter((id) => splitNodeId(id).symbol).map((id) => splitNodeId(id).path));
    return [...found].filter((id) => splitNodeId(id).symbol || !named.has(id)).sort();
  }

  /** A partial path, when it names exactly one file. */
  private uniqueFile(tail: string): string | null {
    if (!tail) return null;
    const files = [...this.entries.keys()].filter((path) => path.endsWith(`/${tail}`));
    return files.length === 1 ? (files[0] ?? null) : null;
  }

  /** Node ids for a file path, a `path#Symbol`, or a bare symbol or member name. */
  find(query: string, limit = 20): string[] {
    this.refresh();
    const q = query.trim().replace(/^\.\//, '');
    if (!q) return [];
    const { path, symbol } = splitNodeId(q);
    if (symbol) {
      const resolved = this.entries.has(path) ? path : this.uniqueFile(path);
      if (!resolved) return [];
      const id = nodeId(resolved, symbol);
      return this.symbol(id) ? [id] : [];
    }
    if (this.entries.has(q)) return [q];
    const found: string[] = [];
    for (const [entryPath, entry] of this.entries) {
      for (const name of entry.top.keys()) {
        if (name !== q && !name.endsWith(`.${q}`)) continue;
        found.push(nodeId(entryPath, name));
        if (found.length >= limit) return found;
      }
    }
    if (found.length === 0) {
      const file = this.uniqueFile(q);
      if (file) return [file];
    }
    return found;
  }

  /** For people who search: names and paths that contain the text, whatever the capitals, those with a part that starts with it first. */
  containing(query: string, limit = 20): string[] {
    const q = query.trim().replace(/^\.\//, '').toLowerCase();
    if (!q) return [];
    const first: string[] = [];
    const rest: string[] = [];
    const look = (text: string, separator: string, path: string, name?: string) => {
      const low = text.toLowerCase();
      if (!low.includes(q)) return;
      const list = low.startsWith(q) || low.includes(separator + q) ? first : rest;
      if (list.length < limit) list.push(nodeId(path, name));
    };
    for (const [path, entry] of this.entries) {
      look(path, '/', path);
      for (const name of entry.top.keys()) look(name, '.', path, name);
    }
    return [...first, ...rest].slice(0, limit);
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

    const imports = new Map<string, RawTarget[]>();
    entry.fileOut = [];
    /** What the file uses as a whole: its imports, but the names it only passes on (Rust `pub use`). */
    const fileUses: RawTarget[] = [];
    /** Rust: `use super::*`. */
    const everything: string[] = [];
    // The types written inside others of this file, by their own name.
    const inner = new Map<string, string>();
    const language = `*${languageOf(path)}`;
    if (info.sees) for (const symbol of info.symbols) if (symbol.kind !== 'method' && symbol.kind !== 'field' && symbol.name.includes('.')) inner.set(symbol.name.slice(symbol.name.lastIndexOf('.') + 1), symbol.name);
    for (const item of info.imports) {
      if (info.sees) {
        const target = { file: language, name: rootSymbol(item.imported) };
        imports.set(item.local, [target]);
        entry.fileOut.push(target);
        fileUses.push(target);
        continue;
      }
      // Python: `from pkg import mod` names a module when there is one.
      const module = /\.(py|rs)$/.test(path) && item.imported !== '*' ? this.resolve(path, `${item.from}${path.endsWith('.py') ? '/' : '::'}${item.imported}`) : null;
      const files = module ? [module] : this.resolveImports(path, item);
      const targets: RawTarget[] = [];
      for (const file of files) {
        if (!file || file === path) continue;
        if (item.local === '*' && path.endsWith('.rs')) everything.push(file);
        const target = { file, name: module || item.imported === '*' ? '' : item.imported };
        targets.push(target);
        imports.set(item.local || this.packageName(item, file), targets);
        entry.fileOut.push(target);
        if (!path.endsWith('.rs') || !info.reexports.some((re) => re.from === item.from && re.imported === item.imported && re.exported === item.local)) fileUses.push(target);
      }
    }
    // A use outside every declaration of the file: the file itself is the user, by its path.
    for (const target of fileUses) this.use(target.file, target.name, path);

    entry.out = new Map();
    for (const symbol of info.symbols) {
      const user = nodeId(path, symbol.name);
      const root = rootSymbol(symbol.name);
      const targets = entry.out.get(symbol.name) ?? [];
      const seen = new Set(targets.map((t) => `${t.file}\n${t.name}`));
      const add = (file: string, name: string, maybe?: true) => {
        const key = `${file}\n${name}`;
        if (seen.has(key)) return;
        seen.add(key);
        targets.push({ file, name, ...(maybe && { maybe }) });
        this.use(file, name, user);
      };
      for (const ref of symbol.refs) {
        // A Go or Rust method may be in another file than its type.
        if (ref === root && entry.top.has(root)) continue;
        // A declaration of this file wins over an import of the same name.
        if (entry.top.has(ref)) add(path, ref);
        else {
          const importedList = imports.get(ref);
          if (importedList?.length) {
            for (const imported of importedList) {
              // A namespace import counts as a use of the file only when no member of it can be named.
              if (imported.name !== '' || !symbol.memberRefs.some((member) => member.startsWith(`${ref}.`))) add(imported.file, imported.name);
            }
          } else if (folder) add(folder, ref);
          else if (info.sees) inner.has(ref) ? add(path, inner.get(ref) as string) : add(language, ref);
          else for (const file of everything) add(file, ref, true);
        }
      }
      for (const member of symbol.memberRefs) {
        const dot = member.indexOf('.');
        const namespaces = imports.get(member.slice(0, dot));
        for (const namespace of namespaces ?? []) if (namespace.name === '') add(namespace.file, member.slice(dot + 1));
      }
      entry.out.set(symbol.name, targets);
    }

    entry.reexportFrom = info.reexports.map((item) => this.resolveImports(path, item));
    for (const files of entry.reexportFrom) {
      for (const file of files) {
        let set = this.reexporters.get(file);
        if (!set) this.reexporters.set(file, (set = new Set()));
        set.add(path);
      }
    }
  }

  private unlink(path: string): void {
    const entry = this.entries.get(path);
    if (!entry) return;
    for (const [symbol, targets] of entry.out) {
      const user = nodeId(path, symbol);
      for (const target of targets) this.incoming.get(target.file)?.get(target.name)?.delete(user);
    }
    for (const target of entry.fileOut) this.incoming.get(target.file)?.get(target.name)?.delete(path);
    for (const files of entry.reexportFrom) for (const file of files) this.reexporters.get(file)?.delete(path);
  }

  // ---- names to nodes ------------------------------------------------------------------------

  /** Resolve an import even when the importing file has not been written yet. */
  resolve(from: string, specifier: string, among: ReadonlySet<string> = this.universe, sure = false): string | null {
    const platforms = among === this.universe ? this.hasPlatforms : true;
    const found = resolveAmong(from, specifier, among, this.aliases, this.universe, sure, platforms);
    if (!found || specifier.includes('/') || !this.wraps(found)) return found;
    return this.resolve(from, specifier, new Set([...among].filter((path) => path !== found)), sure);
  }

  /** Python: openai.py that imports `openai` itself. A bare `openai` beside it is the library too, not this file. */
  private wraps(path: string): boolean {
    const name = posix.basename(path, '.py');
    return path.endsWith('.py') && this.entries.get(path)?.info.imports.some(({ from }) => from === name || from.startsWith(`${name}/`)) === true;
  }

  /** Every file an import names (multiple for React Native platform files). */
  resolveAll(from: string, specifier: string, among: ReadonlySet<string> = this.universe, sure = false): string[] {
    const platforms = among === this.universe ? this.hasPlatforms : true;
    const found = resolveAllAmong(from, specifier, among, this.aliases, this.universe, sure, platforms);
    if (!found.length || specifier.includes('/') || !this.wraps(found[0]!)) return found;
    return this.resolveAll(from, specifier, new Set([...among].filter((path) => path !== found[0])), sure);
  }

  /** The same for an import of which the name is known too. */
  resolveImport(from: string, item: { from: string; imported: string }): string | null {
    return this.resolve(from, item.from) ?? besideScript(from, `${item.from}/${item.imported}`, (path) => this.universe.has(path), (path, name) => this.entries.get(path)?.top.has(name) === true);
  }

  /** Every file an import of which the name is known names (multiple for React Native platform files). */
  resolveImports(from: string, item: { from: string; imported: string }): string[] {
    const found = this.resolveAll(from, item.from);
    if (found.length) return found;
    const beside = besideScript(from, `${item.from}/${item.imported}`, (path) => this.universe.has(path), (path, name) => this.entries.get(path)?.top.has(name) === true);
    return beside ? [beside] : [];
  }

  /** C#: what the `global using`s of its project add to a file. shortcut: those of the files in the folders above it, read the project file when that misses some. */
  private globals(path: string): string[] {
    return [...this.globalUsings].flatMap(([file, spaces]) => (path.startsWith(packageFolder(file).replace(/^\.\/$|Properties\/$/, '')) ? spaces : []));
  }

  /** Java, C#: the namespaces the type `name` can be in for a file, the nearest first: that of an import of its name, or those the file sees. */
  spacesOf(path: string, name: string, info: FileInfo): string[] {
    const named = info.imports.filter((item) => rootSymbol(item.imported) === name).map((item) => item.from);
    return named.length ? named : [...(info.sees ?? []), ...this.globals(path)];
  }

  /** Java, C#: every file with an outermost type of this name, in the language of `path`. */
  named(path: string, name: string): string[] {
    return [...(this.types.get(languageOf(path) + name) ?? [])];
  }

  /**
   * Java, C#: the files that declare the type `name` means in the file `path`: an import of its name first, then the
   * namespaces the file sees, the nearest first. Several for a partial class.
   */
  declarers(path: string, name: string, info = this.file(path)): string[] {
    const files = [...(this.types.get(languageOf(path) + name) ?? [])];
    if (!info?.sees || !files.length) return [];
    for (const space of this.spacesOf(path, name, info)) {
      const found = files.filter((file) => (this.entries.get(file)?.top.get(name)?.namespace ?? '') === space).sort((a, b) => nearness(b, path) - nearness(a, path));
      // Java has no partial class: two are two builds of the same code, and the nearest is meant.
      if (found.length) return path.endsWith('.java') ? found.slice(0, 1) : found;
    }
    return [];
  }

  /** The files of a Go package, as `packageFolder` writes it. */
  filesOf(folder: string): string[] {
    return [...(this.folders.get(folder)?.files ?? [])];
  }

  /** The name an import has when none is written: that of the package, or by custom the end of its path. */
  packageName({ from }: ImportInfo, folder?: string | null): string {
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
    if (info.sees) {
      const spaces = new Set([...info.sees, ...this.globals(path), ...info.imports.map((item) => item.from)]);
      // One that is gone, or cannot be read, may have been in any.
      return [...sources].some((source) => languageOf(source) === languageOf(path) && (this.file(source)?.symbols.some((symbol) => spaces.has(symbol.namespace ?? '')) ?? true));
    }
    const targets = new Set([...info.imports, ...info.reexports].flatMap((item) => this.resolveImports(path, item)));
    if (info.package) targets.add(packageFolder(path));
    return [...sources].some((source) => targets.has(source) || (source.endsWith('.go') && targets.has(packageFolder(source))));
  }

  /** Where `name`, imported from `file`, is declared, by the files of this checkout; an empty symbol when that cannot be told. */
  origin(file: string, name: string): { path: string; symbol: string } {
    this.refresh();
    return splitNodeId(this.canonical(file, name, 0));
  }

  /** Every file where `name`, imported from `file`, is declared (multiple for React Native platform re-exports). */
  origins(file: string, name: string): { path: string; symbol: string }[] {
    this.refresh();
    const out = this.canonicalAll(file, name, 0).map(splitNodeId);
    const seen = new Set<string>();
    return out.filter((item) => {
      const key = `${item.path}\0${item.symbol}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /** The node that `name`, as exported by `file`, really is: follows default exports, aliases and re-exports. */
  private canonical(file: string, name: string, depth: number): string {
    return this.canonicalAll(file, name, depth)[0] ?? file;
  }

  private canonicalAll(file: string, name: string, depth: number): string[] {
    const entry = this.entries.get(file);
    if (name && file.endsWith('/')) {
      const files = [...(this.folders.get(file)?.files ?? [])].filter((path) => this.entries.get(path)?.top.has(name)).sort();
      const found = files.find((path) => !path.endsWith('_test.go')) ?? files[0];
      return found ? [nodeId(found, name)] : [file];
    }
    if (!name || !entry || depth > MAX_REEXPORT_DEPTH) return [file];
    const { info } = entry;
    if (name === 'default' && info.defaultExport && entry.top.has(info.defaultExport)) return [nodeId(file, info.defaultExport)];
    if (name !== 'default' && entry.top.has(name)) return [nodeId(file, name)];
    const alias = info.exportAliases[name];
    if (alias && entry.top.has(alias)) return [nodeId(file, alias)];
    for (const [index, item] of info.reexports.entries()) {
      const sources = entry.reexportFrom[index] ?? [];
      if (!sources.length || item.exported !== name) continue;
      if (item.imported === '*') return sources;
      const all = sources.flatMap((source) => this.canonicalAll(source, item.imported, depth + 1));
      const declared = all.filter((id) => splitNodeId(id).symbol);
      return declared.length ? declared : all;
    }
    const found: string[] = [];
    for (const [index, item] of info.reexports.entries()) {
      const sources = entry.reexportFrom[index] ?? [];
      if (!sources.length || item.exported !== '*' || name === 'default') continue;
      for (const source of sources) {
        for (const resolved of this.canonicalAll(source, name, depth + 1)) {
          if (splitNodeId(resolved).symbol) found.push(resolved);
        }
      }
      if (found.length) return found;
    }
    return [file];
  }

  /** Every `(file, name)` an importer can write to reach this symbol: itself, its aliases, and re-exports of it. */
  private knownAs(path: string, symbol: string): [string, string][] {
    const found = new Map<string, [string, string]>();
    let frontier: [string, string][] = [[path, symbol]];
    const entry = this.entries.get(path);
    if (entry?.info.sees) return [[path, symbol], [`*${languageOf(path)}`, symbol]];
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
            if (!via.reexportFrom[index]?.includes(file)) continue;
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
