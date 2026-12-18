/**
 * Reading one source file with tree-sitter: its declarations, what each of them
 * refers to, and its imports and exports.
 *
 * This is syntax only. A reference is "this name is used here": a local variable
 * that shadows an import still counts as a use of the import. That is the right
 * trade for a relevance filter, where a rare false "these two are related" costs
 * one line of context and a missed one costs a merge conflict.
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Language, Parser, type Node } from 'web-tree-sitter';
import { declaredFields, importedFields } from './fields.ts';
import type { FileInfo, SymbolKind } from './model.ts';

type Grammar = 'typescript' | 'tsx';

/** The TSX grammar also reads plain JavaScript and JSX. */
const GRAMMARS: Record<string, Grammar> = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'tsx',
  '.jsx': 'tsx',
  '.js': 'tsx',
  '.mjs': 'tsx',
  '.cjs': 'tsx',
};

export const isSupported = (path: string): boolean => extname(path).toLowerCase() in GRAMMARS;

/** Parses a file's text; null when the language is not supported or the text cannot be parsed. */
export type Extractor = (path: string, source: string, check?: 'imports' | 'exports') => FileInfo | null;

/** The .wasm files sit next to the bundle when installed, and in node_modules when run from source. */
function wasm(file: string, pkg: string): string {
  const bundled = join(dirname(fileURLToPath(import.meta.url)), file);
  return existsSync(bundled) ? bundled : createRequire(import.meta.url).resolve(`${pkg}/${file}`);
}

let loading: Promise<Extractor> | null = null;

export function loadExtractor(): Promise<Extractor> {
  loading ??= (async () => {
    await Parser.init({ locateFile: () => wasm('web-tree-sitter.wasm', 'web-tree-sitter') });
    const parsers = new Map<Grammar, Parser>();
    for (const grammar of ['typescript', 'tsx'] as const) {
      const parser = new Parser();
      parser.setLanguage(await Language.load(wasm(`tree-sitter-${grammar}.wasm`, 'tree-sitter-typescript')));
      parsers.set(grammar, parser);
    }
    return (path, source, check) => {
      const grammar = GRAMMARS[extname(path).toLowerCase()];
      const tree = grammar ? parsers.get(grammar)?.parse(source) : null;
      if (!tree) return null;
      try {
        // A half-written declaration is not evidence that an export is gone.
        if (check && tree.rootNode.hasError) return null;
        return extract(tree.rootNode, check);
      } finally {
        tree.delete();
      }
    };
  })();
  return loading;
}

const MAX_REFS = 500;
const REFERENCE_TYPES = new Set(['identifier', 'type_identifier', 'shorthand_property_identifier']);
const FUNCTION_VALUES = new Set(['arrow_function', 'function_expression', 'function', 'generator_function']);
const DECLARATION_KINDS: Record<string, SymbolKind> = {
  function_declaration: 'function',
  generator_function_declaration: 'function',
  function_signature: 'function',
  class_declaration: 'class',
  abstract_class_declaration: 'class',
  class: 'class',
  interface_declaration: 'interface',
  type_alias_declaration: 'type',
  enum_declaration: 'enum',
  internal_module: 'namespace',
  module: 'namespace',
};
const MEMBER_KINDS: Record<string, SymbolKind> = {
  method_definition: 'method',
  method_signature: 'method',
  abstract_method_signature: 'method',
  public_field_definition: 'field',
};

const named = (node: Node): Node[] => node.namedChildren.filter((child): child is Node => child !== null);

function stringValue(node: Node | null): string {
  if (!node) return '';
  const fragment = named(node).find((child) => child.type === 'string_fragment');
  return fragment ? fragment.text : node.text.slice(1, -1);
}

/** Every name used under `node`, walked with a cursor so no node objects are built for the tree. */
function references(node: Node, self: string): { refs: string[]; memberRefs: string[] } {
  const refs = new Set<string>();
  const memberRefs = new Set<string>();
  const cursor = node.walk();
  let depth = 0;
  walk: for (;;) {
    const type = cursor.nodeType;
    if (REFERENCE_TYPES.has(type)) {
      if (refs.size < MAX_REFS) refs.add(cursor.nodeText);
    } else if (type === 'member_expression' || type === 'nested_type_identifier' || type === 'nested_identifier') {
      // `ns.thing`, as a value or as a type: only meaningful when `ns` is a namespace import.
      const current = cursor.currentNode;
      const object = current.childForFieldName('object') ?? current.childForFieldName('module');
      const property = current.childForFieldName('property') ?? current.childForFieldName('name');
      if (object?.type === 'identifier' && property && memberRefs.size < MAX_REFS) memberRefs.add(`${object.text}.${property.text}`);
    }
    if (cursor.gotoFirstChild()) {
      depth++;
      continue;
    }
    for (;;) {
      if (depth === 0) break walk;
      if (cursor.gotoNextSibling()) break;
      cursor.gotoParent();
      depth--;
    }
  }
  cursor.delete();
  refs.delete(self);
  return { refs: [...refs], memberRefs: [...memberRefs] };
}

function add(info: FileInfo, name: string, kind: SymbolKind, range: Node, exported: boolean, body: Node, self = name): void {
  info.symbols.push({
    name,
    kind,
    startLine: range.startPosition.row + 1,
    endLine: range.endPosition.row + 1,
    exported,
    ...references(body, self),
  });
}

function members(owner: string, body: Node, info: FileInfo, exported: boolean): void {
  for (const member of named(body)) {
    const kind = MEMBER_KINDS[member.type];
    const name = member.childForFieldName('name');
    if (!kind || !name || (name.type !== 'property_identifier' && name.type !== 'private_property_identifier')) continue;
    add(info, `${owner}.${name.text}`, kind, member, exported, member, name.text);
  }
}

/**
 * Record what `node` declares. `outer` is the whole statement (with its `export`
 * and decorators), which is the range a developer thinks of as "the function".
 * Returns the names declared.
 */
function declare(node: Node, outer: Node, info: FileInfo, exported: boolean): string[] {
  if (node.type === 'lexical_declaration' || node.type === 'variable_declaration') {
    const declarators = named(node).filter((child) => child.type === 'variable_declarator');
    const names: string[] = [];
    for (const declarator of declarators) {
      const name = declarator.childForFieldName('name');
      if (name?.type !== 'identifier') continue;
      const value = declarator.childForFieldName('value');
      add(info, name.text, value && FUNCTION_VALUES.has(value.type) ? 'function' : 'variable', declarators.length === 1 ? outer : declarator, exported, declarator);
      names.push(name.text);
    }
    return names;
  }
  if (node.type === 'ambient_declaration') {
    const inner = named(node)[0];
    return inner ? declare(inner, outer, info, exported) : [];
  }
  const kind = DECLARATION_KINDS[node.type];
  const name = node.childForFieldName('name')?.text;
  if (!kind || !name || !/^[\w$.]+$/.test(name)) return [];
  add(info, name, kind, outer, exported, node);
  if (kind === 'class') {
    const body = node.childForFieldName('body');
    if (body) members(name, body, info, exported);
  }
  return [name];
}

function importInto(node: Node, info: FileInfo): void {
  const from = stringValue(node.childForFieldName('source'));
  const clause = named(node).find((child) => child.type === 'import_clause');
  if (!from || !clause) return;
  for (const part of named(clause)) {
    if (part.type === 'identifier') info.imports.push({ local: part.text, imported: 'default', from });
    else if (part.type === 'namespace_import') {
      const local = named(part).find((child) => child.type === 'identifier');
      if (local) info.imports.push({ local: local.text, imported: '*', from });
    } else if (part.type === 'named_imports') {
      for (const specifier of named(part)) {
        const name = specifier.type === 'import_specifier' ? specifier.childForFieldName('name')?.text : undefined;
        if (name) info.imports.push({ local: specifier.childForFieldName('alias')?.text ?? name, imported: name, from });
      }
    }
  }
}

/** `[local, exported]` pairs from `export { a as b }` and `export default a`, applied once every symbol is known. */
type LocalExports = [string, string][];

function exportInto(node: Node, info: FileInfo, localExports: LocalExports): void {
  const isDefault = node.children.some((child) => child?.type === 'default');
  const from = stringValue(node.childForFieldName('source'));

  const declaration = node.childForFieldName('declaration');
  if (declaration) {
    const names = declare(declaration, node, info, true);
    if (!isDefault) {
      // An unrecognized declaration (e.g. destructuring) can still export the old name.
      if (!names.length) info.namedExports?.set('*', null);
      for (const name of names) info.namedExports?.set(name, null);
      return;
    }
    if (names[0]) info.defaultExport = names[0];
    else {
      // `export default class {}`, `export default function () {}`
      add(info, 'default', DECLARATION_KINDS[declaration.type] ?? 'function', node, true, declaration);
      info.defaultExport = 'default';
    }
    return;
  }

  const value = node.childForFieldName('value');
  if (value) {
    if (value.type === 'identifier') localExports.push([value.text, 'default']);
    else {
      add(info, 'default', FUNCTION_VALUES.has(value.type) ? 'function' : 'variable', node, true, value);
      info.defaultExport = 'default';
    }
    return;
  }

  const clause = named(node).find((child) => child.type === 'export_clause');
  if (clause) {
    for (const specifier of named(clause)) {
      const name = specifier.type === 'export_specifier' ? specifier.childForFieldName('name')?.text : undefined;
      if (!name) continue;
      const exported = specifier.childForFieldName('alias')?.text ?? name;
      if (from) info.reexports.push({ exported, imported: name, from });
      else localExports.push([name, exported]);
    }
    return;
  }

  if (from) {
    // `export * from './x'` and `export * as ns from './x'`
    const namespace = named(node).find((child) => child.type === 'namespace_export');
    const name = namespace ? named(namespace).find((child) => child.type === 'identifier')?.text : undefined;
    info.reexports.push({ exported: name ?? '*', imported: '*', from });
  }
}

function extract(root: Node, check?: 'imports' | 'exports'): FileInfo {
  const info: FileInfo = { symbols: [], imports: [], reexports: [], defaultExport: null, exportAliases: {} };
  if (check === 'exports') info.namedExports = new Map();
  const localExports: LocalExports = [];
  for (const statement of named(root)) {
    if (statement.type === 'import_statement') importInto(statement, info);
    else if (check === 'imports') continue;
    else if (statement.type === 'export_statement') exportInto(statement, info, localExports);
    else if (statement.type === 'expression_statement') {
      // `namespace X {}` is wrapped in an expression statement.
      const inner = named(statement)[0];
      if (inner && (inner.type === 'internal_module' || inner.type === 'module')) declare(inner, statement, info, false);
    } else declare(statement, statement, info, false);
  }
  for (const [local, exported] of localExports) {
    if (exported !== 'default') info.namedExports?.set(exported, null);
    let known = false;
    for (const symbol of info.symbols) {
      if (symbol.name !== local && !symbol.name.startsWith(`${local}.`)) continue;
      symbol.exported = true;
      known = true;
    }
    if (!known) continue;
    if (exported === 'default') info.defaultExport = local;
    else if (exported !== local) info.exportAliases[exported] = local;
  }
  if (check === 'imports') importedFields(root, info.imports);
  if (info.namedExports) {
    const shapes = declaredFields(root);
    for (const name of info.namedExports.keys()) {
      const local = Object.hasOwn(info.exportAliases, name) ? info.exportAliases[name]! : name;
      info.namedExports.set(name, shapes.get(local) ?? null);
    }
    for (const item of info.reexports) info.namedExports.set(item.exported, null);
  }
  return info;
}
