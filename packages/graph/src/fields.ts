/** Extra syntax read only for a comparison with a sharing teammate. */
import type { Node } from 'web-tree-sitter';
import type { ImportInfo } from './model.ts';

/** Only closed, explicit object shapes. Inherited or computed fields may still exist. */
export function declaredFields(root: Node): Map<string, Set<string> | null> {
  const shapes = new Map<string, Set<string> | null>();
  for (const statement of root.namedChildren) {
    const node = statement?.type === 'export_statement' ? statement.childForFieldName('declaration') : statement;
    if (node?.type !== 'interface_declaration' && node?.type !== 'type_alias_declaration') continue;
    const name = node.childForFieldName('name')?.text;
    if (!name) continue;
    const body = node.childForFieldName('body') ?? node.childForFieldName('value');
    if (!body || !['interface_body', 'object_type'].includes(body.type)) continue;
    if (shapes.has(name) || node.namedChildren.some((c) => c?.type === 'extends_type_clause')) {
      shapes.set(name, null);
      continue;
    }
    const fields = new Set<string>();
    shapes.set(name, fields);
    for (const member of body.namedChildren) {
      if (!member || member.type === 'comment') continue;
      const key = member.childForFieldName('name');
      if (member.type !== 'property_signature' || key?.type !== 'property_identifier') {
        shapes.set(name, null);
        break;
      }
      fields.add(key.text);
    }
  }
  return shapes;
}

/**
 * Follow simple annotated bindings, including the element of a typed array
 * in a for-of loop or a direct array callback. Matching the spelling of a
 * property alone is not enough. An untyped binding shadows an outer one.
 */
export function importedFields(root: Node, imports: ImportInfo[]): void {
  if (imports.length === 0) return;
  const byName = new Map(imports.map((item) => [item.local, item]));
  type Binding = { item: ImportInfo; array: boolean };
  const bindings = new Map<string, Binding | null>();
  const scopes: Map<string, Binding | null>[] = [];
  const bind = (id: Node | null, binding: Binding | null) => {
    if (id?.type !== 'identifier') return;
    const scope = scopes.at(-1)!;
    if (!scope.has(id.text)) scope.set(id.text, bindings.get(id.text) ?? null);
    bindings.set(id.text, binding);
  };
  // Both "rows.map(row => ...)" and "rows.map((row) => ...)".
  const element = (arrow: Node | null): Binding | null => {
    if (arrow?.type !== 'arrow_function') return null;
    const args = arrow.parent;
    if (args?.type !== 'arguments' || args.firstNamedChild?.id !== arrow.id) return null;
    const method = args.parent?.childForFieldName('function');
    if (!/^(map|filter|find|some|every|forEach|flatMap)$/.test(method?.childForFieldName('property')?.text ?? '')) return null;
    const receiver = method?.childForFieldName('object');
    const list = receiver?.type === 'identifier' ? bindings.get(receiver.text) : null;
    return list?.array ? { item: list.item, array: false } : null;
  };
  const cursor = root.walk();
  let depth = 0;
  const scoped = new Set(['program', 'statement_block', 'function_declaration', 'function_expression', 'arrow_function', 'method_definition', 'for_in_statement']);
  walk: for (;;) {
    const kind = cursor.nodeType;
    if (scoped.has(kind)) scopes.push(new Map());
    if (kind === 'required_parameter' || kind === 'optional_parameter' || kind === 'variable_declarator') {
      const node = cursor.currentNode;
      let type = node.childForFieldName('type')?.firstNamedChild;
      if (type?.type === 'readonly_type') type = type.firstNamedChild;
      const array = type?.type === 'array_type';
      if (array) type = type?.firstNamedChild;
      const item = type?.type === 'type_identifier' ? byName.get(type.text) : null;
      const params = !type && kind === 'required_parameter' ? node.parent : null;
      const inferred = params?.firstNamedChild?.id === node.id ? element(params.parent) : null;
      bind(node.childForFieldName('pattern') ?? node.childForFieldName('name'), item ? { item, array } : inferred);
    } else if (kind === 'arrow_function') {
      const arrow = cursor.currentNode;
      const parameter = arrow.childForFieldName('parameter');
      if (parameter) bind(parameter, element(arrow));
    } else if (kind === 'for_in_statement') {
      const node = cursor.currentNode;
      const right = node.childForFieldName('right');
      const list = right?.type === 'identifier' && node.childForFieldName('operator')?.text === 'of' ? bindings.get(right.text) : null;
      bind(node.childForFieldName('left'), list?.array ? { item: list.item, array: false } : null);
    } else if (kind === 'member_expression') {
      const node = cursor.currentNode;
      const object = node.childForFieldName('object');
      const binding = object?.type === 'identifier' ? bindings.get(object.text) : null;
      const property = node.childForFieldName('property');
      if (binding && !binding.array && property?.type === 'property_identifier') (binding.item.fields ??= []).push(property.text);
    }
    if (cursor.gotoFirstChild()) {
      depth++;
      continue;
    }
    for (;;) {
      if (scoped.has(cursor.nodeType)) for (const [id, previous] of scopes.pop()!) bindings.set(id, previous);
      if (depth === 0) break walk;
      if (cursor.gotoNextSibling()) break;
      cursor.gotoParent();
      depth--;
    }
  }
  cursor.delete();
}
