/** What the readers of Go, Java, C# and Rust share. */
import type { Node } from 'web-tree-sitter';
import type { FileInfo, SymbolInfo, SymbolKind } from './model.ts';

export const MAX_REFS = 500;
/** Of a statement that declares many names (`a, b, c = f()`), the references that are kept in all: each name has the same ones. */
export const MAX_TOGETHER = 50_000;
/** Types and modules written inside one another that are read: each is read again for all those it is in. */
export const MAX_NESTED = 10;

export const named = (node: Node | null | undefined): Node[] => (node?.namedChildren ?? []).filter((child): child is Node => child !== null && !child.type.endsWith('comment'));
export const field = (node: Node, name: string): Node[] => node.childrenForFieldName(name).filter((child): child is Node => child !== null && child.isNamed);

export const emptyInfo = (): FileInfo => ({ symbols: [], imports: [], reexports: [], defaultExport: null, exportAliases: {} });

/** What `namesUnder` stands on: the node's type and its parent's, and what costs a call to know. */
export interface At {
  type: string;
  parent: string;
  text: () => string;
  field: () => string | null;
}

/** The names used under `node`, walked with a cursor: `pick` gives the one a node stands for, '' to pass it over, null to look inside it. */
export function namesUnder(node: Node, pick: (at: At) => string | null): Set<string> {
  const found = new Set<string>();
  const cursor = node.walk();
  const parents: string[] = [];
  const at: At = { type: '', parent: '', text: () => cursor.nodeText, field: () => cursor.currentFieldName };
  walk: while (found.size < MAX_REFS) {
    at.type = cursor.nodeType;
    at.parent = parents.at(-1) ?? '';
    const name = pick(at);
    if (name) found.add(name);
    if (name === null && cursor.gotoFirstChild()) {
      parents.push(at.type);
      continue;
    }
    for (;;) {
      if (parents.length === 0) break walk;
      if (cursor.gotoNextSibling()) break;
      cursor.gotoParent();
      parents.pop();
    }
  }
  cursor.delete();
  return found;
}

/** `first`: where its range starts when that is above it, on an attribute. */
export function symbolOf(name: string, kind: SymbolKind, range: Node, refs: Set<string>, exported: boolean, first: Node = range): SymbolInfo {
  refs.delete(name);
  return { name, kind, startLine: first.startPosition.row + 1, endLine: range.endPosition.row + 1, exported, refs: [...refs], memberRefs: [] };
}
