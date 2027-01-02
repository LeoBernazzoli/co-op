/**
 * Reading a Go file. Its package is its whole folder, so a name that is not declared here may come from the
 * file next to it: what is recorded is every name no scope of this file binds, and graph.ts looks for it.
 */
import type { Node } from 'web-tree-sitter';
import type { FileInfo, Literal, Signature, SymbolInfo, SymbolKind, Use } from './model.ts';
import { MAX_REFS, MAX_TOGETHER, emptyInfo, field, named } from './syntax.ts';

/** Always there: a name of these that goes away from a package may still mean something. */
const PREDECLARED = new Set(
  ('any bool byte comparable complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr ' +
    'true false iota nil append cap clear close complex copy delete imag len make max min new panic print println real recover _').split(' '),
);
const SCOPES = new Set(['block', 'if_statement', 'for_statement', 'expression_switch_statement', 'type_switch_statement', 'select_statement', 'expression_case', 'default_case', 'communication_case', 'func_literal']);

const NAME = String.raw`[\p{L}_][\p{L}\p{N}_]*`;
const ONE = new RegExp(String.raw`^\*?(?:(${NAME})\.)?(${NAME})(?:\[.*\])?$`, 'su');
const MANY = new RegExp(String.raw`^(?:\[[^\]]*\]|map\[[^[\]]*\])\*?(?:(${NAME})\.)?(${NAME})(?:\[.*\])?$`, 'su');
const CHANNEL = new RegExp(String.raw`^(?:<-\s*)?chan(?=\s|\*)\s*\*?(?:(${NAME})\.)?(${NAME})(?:\[.*\])?$`, 'su');

/** The type text of a package variable's initializer when its syntax gives it (`&T{}`, `T{}`, `new(T)`, `make(chan T)`). */
function initializerType(value: Node | undefined): string | undefined {
  if (!value) return undefined;
  const target = value.type === 'unary_expression' && value.childForFieldName('operator')?.text === '&'
    ? value.childForFieldName('operand')
    : value;
  if (target?.type === 'composite_literal') {
    const text = target.childForFieldName('type')?.text;
    return text && goType(text) ? text : undefined;
  }
  if (target?.type === 'call_expression') {
    const fn = target.childForFieldName('function')?.text;
    const args = named(target.childForFieldName('arguments'));
    const arg = args[0];
    if (fn === 'make' && arg?.type === 'channel_type') return arg.text;
    if (fn === 'new' && args.length === 1 && arg?.text && goType(arg.text) && !PREDECLARED.has(arg.text)) return arg.text;
  }
  return undefined;
}

/** The type named by the text of a type: `T`, `*T`, `pkg.T`, `T[int]`, or of its elements: `[]T`, `map[string]*T`, `<-chan T`. */
export function goType(text: string): { of: string; name: string; many: boolean; channel?: true; sequence?: 'slice' | 'array' } | null {
  const [one, many, channel] = [ONE.exec(text), MANY.exec(text), CHANNEL.exec(text)];
  const found = one ?? many ?? channel;
  const sequence = many && text.startsWith('[') ? (text.startsWith('[]') ? 'slice' : 'array') : undefined;
  return found && { of: found[1] ?? '', name: found[2] as string, many: !one, ...(channel && { channel: true }), ...(sequence && { sequence }) };
}

/** Each parameter with its names. Of ten names or more with one type the grammar gives the first as types, and Go has no list with both. */
function parametersOf(list: Node | null): { parameter: Node; names: string[] }[] {
  const all = named(list).map((parameter) => ({ parameter, names: field(parameter, 'name').map((name) => name.text) }));
  if (!all.some(({ names }) => names.length)) return all;
  let first: string[] = [];
  return all.flatMap(({ parameter, names }) => {
    const type = names.length ? null : parameter.childForFieldName('type');
    if (type?.type === 'type_identifier') return first.push(type.text), [];
    names.unshift(...first);
    first = [];
    return [{ parameter, names }];
  });
}

/** What a local name holds, as in `Use`: `many` of a type stand for a list, map or channel of it. */
interface Value {
  of: string;
  name: string;
  many: boolean;
  channel?: true;
  sequence?: 'slice' | 'array';
  builtinAppend?: true;
  held?: true;
  /** A struct written without a name, or a list, map or channel of one: each field it has, by its type. */
  fields?: Map<string, Value | null>;
  steps: string[];
}
/** A value is followed this far: `app.store.items()[0].owner`. */
const MAX_STEPS = 6;

export function extractGo(root: Node, check?: 'imports' | 'exports'): FileInfo {
  const info: FileInfo = { ...emptyInfo(), open: [] };
  if (root.hasError) info.broken = true;
  if (check === 'imports') info.uses = [];
  const uses = new Map<string, Use>();
  let refs = new Set<string>();
  let memberRefs = new Set<string>();
  let scopes: Map<string, Value | null>[] = [];
  /** `switch x := v.(type)`, by the depth of its scope. */
  const aliases: (string | undefined)[] = [];

  /** Undefined when nothing in this file's functions binds it: it is the package's, an import, or predeclared. */
  const lookup = (name: string): Value | null | undefined => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const value = scopes[i]!.get(name);
      if (value !== undefined) return value;
    }
    return undefined;
  };
  const bind = (name: string | undefined, value: Value | null = null): void => {
    const scope = scopes.at(-1);
    // `x, err := f()` where this scope has an x: it is the same x, of the same type.
    if (name && scope && !scope.has(name)) scope.set(name, value);
  };
  const free = (name: string): boolean => !PREDECLARED.has(name) && lookup(name) === undefined;

  const use = (item: Use, calls?: number, literal?: Literal): void => {
    if (!info.uses) return;
    const key = [item.of, item.name, item.held, item.builtinAppend, ...(item.steps ?? [])].join('\n');
    if (!uses.has(key)) uses.set(key, item), info.uses.push(item);
    if (calls !== undefined) (uses.get(key)!.calls ??= []).push(calls);
    if (literal) (uses.get(key)!.literals ??= []).push(literal);
  };
  const plain = (name: string, calls?: number): void => {
    if (!free(name)) return;
    if (refs.size < MAX_REFS) refs.add(name);
    use({ of: '', name }, calls);
  };
  const qualified = (of: string, name: string, calls?: number): void => {
    if (!free(of)) return;
    if (memberRefs.size < MAX_REFS) memberRefs.add(`${of}.${name}`);
    use({ of, name }, calls);
  };
  const fieldOf = (value: Value | null | undefined, name: string, calls?: number): void => {
    // A field of a struct without a name is nobody else's to rename.
    if (!value || value.many || value.fields) return;
    const { of, held, steps, builtinAppend } = value;
    const builtin = builtinAppend ? { builtinAppend } : {};
    if (held || steps.length) use({ of, name: value.name, steps: [...steps, name], ...(held ? { held } : {}), ...builtin }, calls);
    else use({ of, name: `${value.name}.${name}`, ...builtin }, calls);
  };

  const typed = (text: string | undefined): Value | null => {
    const type = text && info.uses ? goType(text) : null;
    return type && free(type.of || type.name) ? { ...type, steps: [] } : null;
  };
  /** Like `typed`, plus `struct { ... }` written on the spot and slices, arrays or maps of it. */
  const typeOf = (node: Node | null | undefined): Value | null => {
    if (!node || !info.uses) return null;
    if (node.type === 'pointer_type' && named(node)[0]?.type === 'struct_type') return typeOf(named(node)[0]);
    if (node.type === 'struct_type') {
      const fields = new Map<string, Value | null>();
      for (const member of named(named(node)[0])) {
        const memberType = member.childForFieldName('type');
        if (!memberType) continue;
        const value = typed(memberType.text);
        for (const id of field(member, 'name')) fields.set(id.text, value);
      }
      return { of: '', name: '', many: false, fields, steps: [] };
    }
    if (node.type === 'slice_type' || node.type === 'array_type' || node.type === 'implicit_length_array_type') {
      const element = typeOf(node.childForFieldName('element'));
      if (element?.fields && !element.many) return { ...element, many: true, sequence: node.type === 'slice_type' ? 'slice' : 'array' };
    }
    if (node.type === 'map_type') {
      const element = typeOf(node.childForFieldName('value'));
      if (element?.fields && !element.many) return { ...element, many: true };
    }
    return typed(node.text);
  };
  const step = (value: Value | null | undefined, to: string): Value | null => {
    if (!value || value.many) return null;
    if (value.fields) return value.fields.get(to) ?? null;
    return value.steps.length < MAX_STEPS ? { ...value, steps: [...value.steps, to] } : null;
  };
  /** Of a type with a name, its declaration tells (`type Levels []Level`): that is a step. */
  const elementOf = (value: Value | null | undefined): Value | null => (value?.channel ? null : value?.many ? { ...value, many: false } : step(value, '[]'));
  const received = (value: Value | null | undefined): Value | null => (value?.channel ? { ...value, many: false, channel: undefined } : value?.held || value?.steps.length ? step(value, '<-') : null);
  /** A part of a slice or array is a slice; append only accepts slices. Follow a named value's type later. */
  const sliceOf = (value: Value | null, appending = false): Value | null => {
    if (!value || (value.many && (!value.sequence || (appending && value.sequence !== 'slice')))) return null;
    const sliced: Value | null = value.many ? { ...value, sequence: 'slice' } : step(value, appending ? 'append()' : '[:]');
    return appending && sliced ? { ...sliced, builtinAppend: true } : sliced;
  };
  /** What an expression gives, where its own text and the declarations it names tell. */
  const valueOf = (node: Node | null | undefined): Value | null => {
    if (!info.uses || !node) return null;
    switch (node.type) {
      case 'identifier': {
        const value = lookup(node.text);
        return value !== undefined ? value : free(node.text) ? { of: '', name: node.text, many: false, held: true, steps: [] } : null;
      }
      case 'parenthesized_expression':
        return valueOf(named(node)[0]);
      case 'unary_expression':
        return node.childForFieldName('operator')?.text === '<-' ? received(valueOf(node.childForFieldName('operand'))) : /^[&*]/.test(node.text) ? valueOf(node.childForFieldName('operand')) : null;
      case 'composite_literal':
      case 'type_assertion_expression':
        return typeOf(node.childForFieldName('type'));
      case 'index_expression':
        return elementOf(valueOf(node.childForFieldName('operand')));
      case 'slice_expression':
        return sliceOf(valueOf(node.childForFieldName('operand')));
      case 'selector_expression': {
        const operand = node.childForFieldName('operand');
        const name = node.childForFieldName('field')?.text ?? '';
        if (operand?.type === 'identifier' && free(operand.text)) return { of: operand.text, name, many: false, held: true, steps: [] };
        return step(valueOf(operand), name);
      }
      case 'call_expression': {
        const callee = node.childForFieldName('function');
        if (callee?.type === 'identifier' && callee.text === 'append' && lookup(callee.text) === undefined) return sliceOf(valueOf(named(node.childForFieldName('arguments'))[0]), true);
        if (callee?.type === 'identifier' && (callee.text === 'new' || callee.text === 'make') && lookup(callee.text) === undefined) return typeOf(named(node.childForFieldName('arguments'))[0]);
        if (callee?.type !== 'identifier' && callee?.type !== 'selector_expression') return null;
        return callee.type === 'identifier' && lookup(callee.text) !== undefined ? null : step(valueOf(callee), '()');
      }
      default:
        return null;
    }
  };

  const scoped = (inside: () => void): void => {
    scopes.push(new Map());
    inside();
    scopes.pop();
  };
  const each = (node: Node | null | undefined): void => {
    for (const child of named(node)) visit(child);
  };
  /** The names on the left of `:=` or in a `var`, with what the right gives each. */
  const bindAll = (names: Node[], values: Node[], type?: Node | null): void => {
    const known = names.map((_, i) => (type ? typeOf(type) : values.length === names.length || i === 0 ? valueOf(values[i]) : null));
    names.forEach((name, i) => bind(name.type === 'identifier' ? name.text : undefined, known[i]));
  };
  const bindParameters = (list: Node | null): void => {
    if (list?.type !== 'parameter_list') return;
    for (const { parameter, names } of parametersOf(list)) {
      const type = parameter.childForFieldName('type');
      const base = typeOf(type);
      const value = parameter.type === 'variadic_parameter_declaration' ? (base?.fields ? { ...base, many: true, sequence: 'slice' as const } : typed(`[]${type?.text}`)) : base;
      for (const name of names) bind(name, value);
    }
  };
  const bindTypeParameters = (node: Node): void => {
    for (const parameter of named(node.childForFieldName('type_parameters'))) for (const name of field(parameter, 'name')) bind(name.text);
    // `func (l *List[T]) Add(...)`
    const receiver = named(node.childForFieldName('receiver'))[0];
    if (receiver) for (const args of receiver.descendantsOfType('type_arguments')) for (const id of args?.descendantsOfType('type_identifier') ?? []) bind(id?.text);
  };
  /** `{A: 1}` of a type: a bare key is a field of a struct, or a constant of a map or an array. */
  const literal = (body: Node | null, value: Value | null, indexed: boolean): void => {
    const items = named(body);
    if (value && !value.many && !value.held && !value.steps.length && !value.fields && !indexed && items.length && items.every((item) => item.type !== 'keyed_element')) use({ of: value.of, name: value.name }, undefined, { at: [], gives: items.length });
    for (const item of items) {
      const key = item.type === 'keyed_element' ? named(item.childForFieldName('key'))[0] : null;
      const element = named(item.type === 'keyed_element' ? item.childForFieldName('value') : item)[0];
      if (key?.type === 'literal_value') literal(key, null, false);
      else if (key?.type === 'identifier' && !indexed) fieldOf(value, key.text);
      else if (key) visit(key);
      if (element?.type === 'literal_value') literal(element, elementOf(value), false);
      else if (element) visit(element);
    }
  };
  /** Its parameters' types are read before its names are bound: `func New(store store)`. */
  const callable = (node: Node): void => {
    scoped(() => {
      bindTypeParameters(node);
      const parts = ['receiver', 'type_parameters', 'parameters', 'result'].map((part) => node.childForFieldName(part));
      for (const part of parts) if (part) visit(part);
      for (const part of [parts[0], parts[2], parts[3]]) bindParameters(part ?? null);
      each(node.childForFieldName('body'));
    });
  };

  const visit = (node: Node): void => {
    switch (node.type) {
      case 'identifier':
      case 'type_identifier':
        return plain(node.text);
      case 'qualified_type':
        return qualified(node.childForFieldName('package')?.text ?? '', node.childForFieldName('name')?.text ?? '');
      case 'selector_expression':
      case 'call_expression': {
        const call = node.type === 'call_expression';
        const target = call ? node.childForFieldName('function') : node;
        const args = call ? named(node.childForFieldName('arguments')) : [];
        // `f(g())` gives as many as g returns.
        const calls = call && !args.some((arg) => arg.type === 'variadic_argument') && !(args.length === 1 && args[0]?.type === 'call_expression') ? args.length : undefined;
        if (target?.type === 'identifier') plain(target.text, calls);
        else if (target?.type === 'selector_expression') {
          const operand = target.childForFieldName('operand');
          const name = target.childForFieldName('field')?.text ?? '';
          if (operand?.type === 'identifier' && free(operand.text)) {
            plain(operand.text);
            qualified(operand.text, name, calls);
          } else if (operand) {
            fieldOf(valueOf(operand), name, calls);
            visit(operand);
          }
        } else if (target) visit(target);
        if (call) {
          for (const type of field(node, 'type_arguments')) visit(type);
          for (const arg of args) visit(arg);
        }
        return;
      }
      case 'composite_literal': {
        const type = node.childForFieldName('type');
        if (type) visit(type);
        return literal(node.childForFieldName('body'), typeOf(type), /^(map_type|slice_type|array_type|implicit_length_array_type)$/.test(type?.type ?? ''));
      }
      case 'short_var_declaration':
      case 'receive_statement':
      case 'range_clause': {
        const [left, right] = [node.childForFieldName('left'), node.childForFieldName('right')];
        if (right) visit(right);
        if (!node.children.some((child) => child?.type === ':=')) return each(left);
        const list = right?.type === 'expression_list' ? named(right) : right ? [right] : [];
        const names = named(left);
        if (node.type !== 'range_clause') return bindAll(names, list);
        const value = valueOf(list[0]);
        const element = names.length === 1 ? received(value) : elementOf(value);
        return names.forEach((name, i) => bind(name.text, i === (names.length === 1 ? 0 : 1) ? element : null));
      }
      case 'var_spec':
      case 'const_spec': {
        const [type, value] = [node.childForFieldName('type'), node.childForFieldName('value')];
        if (type) visit(type);
        if (value) visit(value);
        return bindAll(field(node, 'name'), node.type === 'var_spec' ? named(value) : [], type);
      }
      case 'type_spec':
      case 'type_alias':
        bind(node.childForFieldName('name')?.text);
        return scoped(() => {
          bindTypeParameters(node);
          for (const part of [node.childForFieldName('type_parameters'), node.childForFieldName('type')]) if (part) visit(part);
        });
      case 'parameter_list':
        for (const { parameter } of parametersOf(node)) visit(parameter);
        return;
      case 'parameter_declaration':
      case 'variadic_parameter_declaration':
      case 'type_parameter_declaration': {
        const type = node.childForFieldName('type');
        return type ? visit(type) : undefined;
      }
      case 'func_literal':
        return callable(node);
      case 'type_switch_statement':
        return scoped(() => {
          const alias = named(node.childForFieldName('alias'))[0]?.text;
          for (const part of [node.childForFieldName('initializer'), node.childForFieldName('value')]) if (part) visit(part);
          bind(alias);
          aliases.push(alias);
          for (const child of named(node)) if (child.type === 'type_case' || child.type === 'default_case') visit(child);
          aliases.pop();
        });
      case 'type_case':
        return scoped(() => {
          const types = field(node, 'type');
          const [alias, value] = [aliases.at(-1), types.length === 1 ? typed(types[0]?.text) : null];
          for (const type of types) visit(type);
          bind(alias, value);
          for (const child of named(node)) if (child.type === 'statement_list') visit(child);
        });
      default:
        if (SCOPES.has(node.type)) scoped(() => each(node));
        else if (node.namedChildCount) each(node);
    }
  };

  /** What `inside` reads refers to. */
  const used = (inside: () => void): { refs: string[]; memberRefs: string[] } => {
    refs = new Set();
    memberRefs = new Set();
    scopes = [];
    if (check !== 'exports') inside();
    return { refs: [...refs], memberRefs: [...memberRefs] };
  };
  const add = (name: string, kind: SymbolKind, range: Node, { refs, memberRefs }: { refs: string[]; memberRefs: string[] }, result?: string): void => {
    const symbol: SymbolInfo = {
      name,
      kind,
      startLine: range.startPosition.row + 1,
      endLine: range.endPosition.row + 1,
      exported: /^\p{Lu}/u.test(name.slice(name.lastIndexOf('.') + 1)),
      refs: refs.filter((ref) => ref !== name),
      memberRefs,
    };
    if (result) symbol.result = result;
    if (name !== '_') info.symbols.push(symbol);
  };
  /** `var a, b = f()`: read once for all of them. */
  const addAll = (names: string[], kind: SymbolKind, range: Node, inside: () => void, result?: string): void => {
    const all = used(inside);
    for (const [i, name] of names.entries()) add(name, kind, range, i * (all.refs.length + all.memberRefs.length) > MAX_TOGETHER ? { refs: [], memberRefs: [] } : all, result);
  };

  const declareType = (spec: Node, range: Node): void => {
    const name = spec.childForFieldName('name')?.text;
    const type = spec.childForFieldName('type');
    if (!name || !type) return;
    add(name, type.type === 'interface_type' ? 'interface' : 'type', range, used(() => visit(spec)), goType(type.text)?.channel ? undefined : own(spec, type.text));
    // The fields and methods of another type, which nothing here tells: `type A = B`, `type A B`, an embedded type.
    let open = spec.type === 'type_alias' || (goType(type.text)?.many === false && !PREDECLARED.has(type.text));
    // Once is enough for a check: its text was read with the type.
    const inner = (part: Node) => () => {
      if (!check) scoped(() => (bindTypeParameters(spec), visit(part)));
    };
    for (const member of named(type.type === 'struct_type' ? named(type)[0] : type.type === 'interface_type' ? type : null)) {
      const names = field(member, 'name');
      const memberType = member.childForFieldName('type');
      if (member.type === 'method_elem') {
        add(`${name}.${names[0]?.text}`, 'method', member, used(inner(member)), result(member));
        if (check === 'exports') (info.signatures ??= new Map()).set(`${name}.${names[0]?.text}`, asks(member));
      } else if (names.length && memberType) addAll(names.map((id) => `${name}.${id.text}`), 'field', member, inner(memberType), own(spec, memberType.text));
      else {
        open = true;
        const embedded = goType(memberType?.text ?? '');
        if (embedded && member.type === 'field_declaration') add(`${name}.${embedded.name}`, 'field', member, used(inner(member)));
      }
    }
    if (open) info.open?.push(name);
    if (check === 'exports' && type.type === 'struct_type') {
      const fields = named(named(type)[0]).flatMap((member) => (field(member, 'name').length ? field(member, 'name').map((id) => id.text) : [goType(member.childForFieldName('type')?.text ?? '')?.name ?? '_']));
      // Two fields may be `_`: with one name for both they cannot be counted.
      if (new Set(fields).size === fields.length) (info.signatures ??= new Map()).set(name, { params: [], props: null, shape: { required: new Set(fields) } });
    }
  };
  /** `type`, unless it is, or is made of, a type parameter of `node`. */
  const own = (node: Node, type: string | undefined): string | undefined => {
    const found = type ? goType(type) : null;
    const parameters = named(node.childForFieldName('type_parameters')).flatMap((parameter) => field(parameter, 'name').map((name) => name.text));
    const receiver = /\[(.*)\]/s.exec(node.childForFieldName('receiver')?.text ?? '')?.[1]?.split(/[\s,]+/) ?? [];
    return found && ![...parameters, ...receiver].includes(found.name) ? type : undefined;
  };
  /** The type of the first value a function returns. */
  const result = (node: Node): string | undefined => {
    const given = node.childForFieldName('result');
    return own(node, given?.type === 'parameter_list' ? parametersOf(given)[0]?.parameter.childForFieldName('type')?.text : given?.text);
  };
  /** The names of the leading parameters a call must give, and how many it can. */
  const asks = (node: Node): Signature => {
    const params: string[] = [];
    for (const { parameter, names } of parametersOf(node.childForFieldName('parameters'))) {
      if (parameter.type !== 'parameter_declaration') return { params, props: null, max: Infinity };
      for (const name of names.length ? names : ['_']) params.push(name === '_' ? `argument ${params.length + 1}` : name);
    }
    return { params, props: null, max: params.length };
  };

  for (const statement of named(root)) {
    if (statement.type === 'package_clause') info.package = named(statement)[0]?.text;
    else if (statement.type === 'import_declaration') {
      for (const spec of statement.descendantsOfType('import_spec')) {
        const from = spec?.childForFieldName('path')?.text.slice(1, -1);
        if (from) info.imports.push({ local: spec?.childForFieldName('name')?.text ?? '', imported: '*', from });
      }
    } else if (statement.type === 'function_declaration' || statement.type === 'method_declaration') {
      const name = statement.childForFieldName('name')?.text;
      const receiver = statement.type === 'method_declaration' ? goType(named(statement.childForFieldName('receiver'))[0]?.childForFieldName('type')?.text ?? '') : null;
      if (!name || (statement.type === 'method_declaration' && !receiver)) continue;
      const full = receiver ? `${receiver.name}.${name}` : name;
      add(full, receiver ? 'method' : 'function', statement, used(() => callable(statement)), result(statement));
      if (check === 'exports') (info.signatures ??= new Map()).set(full, asks(statement));
    } else if (statement.type === 'type_declaration' || statement.type === 'const_declaration' || statement.type === 'var_declaration') {
      const specs = statement.descendantsOfType(['type_spec', 'type_alias', 'const_spec', 'var_spec']).filter((spec): spec is Node => spec !== null);
      // Only its own: a function literal in a value may declare more.
      const direct = specs.filter((spec) => spec.parent?.id === statement.id || (spec.parent?.type.endsWith('_spec_list') && spec.parent.parent?.id === statement.id));
      for (const spec of direct) {
        const range = direct.length === 1 ? statement : spec;
        if (spec.type.startsWith('type')) declareType(spec, range);
        else {
          const names = field(spec, 'name').map((name) => name.text);
          let type = spec.childForFieldName('type')?.text;
          if (!type && names.length === 1 && spec.type === 'var_spec') {
            const values = named(spec.childForFieldName('value'));
            if (values.length === 1) type = initializerType(values[0]);
          }
          addAll(names, 'variable', range, () => visit(spec), type);
        }
      }
    }
  }
  if (check === 'exports') {
    info.namedExports = new Map(info.symbols.map((symbol) => [symbol.name, null]));
    const names = [...info.symbols.map((symbol) => symbol.name).filter((name) => name !== 'init'), ...info.imports.filter((item) => item.local !== '_').map((item) => `${item.local} "${item.from}"`.trimStart())];
    const seen = new Set<string>();
    info.repeated = [...new Set(names.filter((name) => seen.has(name) || !seen.add(name)))];
  }
  // `//go:build ignore`, `!go1.12`: no build has this file any more, so nothing breaks it.
  const head = root.namedChildren.findIndex((child) => child?.type === 'package_clause');
  const build = root.namedChildren.slice(0, Math.max(0, head)).map((child) => child?.text ?? '').filter((text) => /^\/\/\s*(go:build|\+build)\b/.test(text));
  if (build.length) info.build = build.join('\n');
  if (info.uses && build.some((line) => /\bignore\b|!go1\./.test(line))) info.uses = [];
  return info;
}
