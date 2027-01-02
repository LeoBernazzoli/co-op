// packages/graph/src/extract.ts
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync } from "node:zlib";

// node_modules/web-tree-sitter/web-tree-sitter.js
var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });
var Edit = class {
  static {
    __name(this, "Edit");
  }
  /** The start position of the change. */
  startPosition;
  /** The end position of the change before the edit. */
  oldEndPosition;
  /** The end position of the change after the edit. */
  newEndPosition;
  /** The start index of the change. */
  startIndex;
  /** The end index of the change before the edit. */
  oldEndIndex;
  /** The end index of the change after the edit. */
  newEndIndex;
  constructor({
    startIndex,
    oldEndIndex,
    newEndIndex,
    startPosition,
    oldEndPosition,
    newEndPosition
  }) {
    this.startIndex = startIndex >>> 0;
    this.oldEndIndex = oldEndIndex >>> 0;
    this.newEndIndex = newEndIndex >>> 0;
    this.startPosition = startPosition;
    this.oldEndPosition = oldEndPosition;
    this.newEndPosition = newEndPosition;
  }
  /**
   * Edit a point and index to keep it in-sync with source code that has been edited.
   *
   * This function updates a single point's byte offset and row/column position
   * based on an edit operation. This is useful for editing points without
   * requiring a tree or node instance.
   */
  editPoint(point, index) {
    let newIndex = index;
    const newPoint = { ...point };
    if (index >= this.oldEndIndex) {
      newIndex = this.newEndIndex + (index - this.oldEndIndex);
      const originalRow = point.row;
      newPoint.row = this.newEndPosition.row + (point.row - this.oldEndPosition.row);
      newPoint.column = originalRow === this.oldEndPosition.row ? this.newEndPosition.column + (point.column - this.oldEndPosition.column) : point.column;
    } else if (index > this.startIndex) {
      newIndex = this.newEndIndex;
      newPoint.row = this.newEndPosition.row;
      newPoint.column = this.newEndPosition.column;
    }
    return { point: newPoint, index: newIndex };
  }
  /**
   * Edit a range to keep it in-sync with source code that has been edited.
   *
   * This function updates a range's start and end positions based on an edit
   * operation. This is useful for editing ranges without requiring a tree
   * or node instance.
   */
  editRange(range) {
    const newRange = {
      startIndex: range.startIndex,
      startPosition: { ...range.startPosition },
      endIndex: range.endIndex,
      endPosition: { ...range.endPosition }
    };
    if (range.endIndex >= this.oldEndIndex) {
      if (range.endIndex !== Number.MAX_SAFE_INTEGER) {
        newRange.endIndex = this.newEndIndex + (range.endIndex - this.oldEndIndex);
        newRange.endPosition = {
          row: this.newEndPosition.row + (range.endPosition.row - this.oldEndPosition.row),
          column: range.endPosition.row === this.oldEndPosition.row ? this.newEndPosition.column + (range.endPosition.column - this.oldEndPosition.column) : range.endPosition.column
        };
        if (newRange.endIndex < this.newEndIndex) {
          newRange.endIndex = Number.MAX_SAFE_INTEGER;
          newRange.endPosition = { row: Number.MAX_SAFE_INTEGER, column: Number.MAX_SAFE_INTEGER };
        }
      }
    } else if (range.endIndex > this.startIndex) {
      newRange.endIndex = this.startIndex;
      newRange.endPosition = { ...this.startPosition };
    }
    if (range.startIndex >= this.oldEndIndex) {
      newRange.startIndex = this.newEndIndex + (range.startIndex - this.oldEndIndex);
      newRange.startPosition = {
        row: this.newEndPosition.row + (range.startPosition.row - this.oldEndPosition.row),
        column: range.startPosition.row === this.oldEndPosition.row ? this.newEndPosition.column + (range.startPosition.column - this.oldEndPosition.column) : range.startPosition.column
      };
      if (newRange.startIndex < this.newEndIndex) {
        newRange.startIndex = Number.MAX_SAFE_INTEGER;
        newRange.startPosition = { row: Number.MAX_SAFE_INTEGER, column: Number.MAX_SAFE_INTEGER };
      }
    } else if (range.startIndex > this.startIndex) {
      newRange.startIndex = this.startIndex;
      newRange.startPosition = { ...this.startPosition };
    }
    return newRange;
  }
};
var SIZE_OF_SHORT = 2;
var SIZE_OF_INT = 4;
var SIZE_OF_CURSOR = 4 * SIZE_OF_INT;
var SIZE_OF_NODE = 5 * SIZE_OF_INT;
var SIZE_OF_POINT = 2 * SIZE_OF_INT;
var SIZE_OF_RANGE = 2 * SIZE_OF_INT + 2 * SIZE_OF_POINT;
var ZERO_POINT = { row: 0, column: 0 };
var INTERNAL = /* @__PURE__ */ Symbol("INTERNAL");
function assertInternal(x) {
  if (x !== INTERNAL) throw new Error("Illegal constructor");
}
__name(assertInternal, "assertInternal");
function isPoint(point) {
  return !!point && typeof point.row === "number" && typeof point.column === "number";
}
__name(isPoint, "isPoint");
function setModule(module2) {
  C = module2;
}
__name(setModule, "setModule");
var C;
function newFinalizer(handler) {
  try {
    return new FinalizationRegistry(handler);
  } catch (e) {
    console.error("Unsupported FinalizationRegistry:", e);
    return;
  }
}
__name(newFinalizer, "newFinalizer");
var finalizer = newFinalizer((address) => {
  C._ts_lookahead_iterator_delete(address);
});
var LookaheadIterator = class {
  static {
    __name(this, "LookaheadIterator");
  }
  /** @internal */
  [0] = 0;
  // Internal handle for Wasm
  /** @internal */
  language;
  /** @internal */
  positioned = false;
  /** @internal */
  constructor(internal, address, language) {
    assertInternal(internal);
    this[0] = address;
    this.language = language;
    finalizer?.register(this, address, this);
  }
  /**
   * Get the current symbol of the lookahead iterator.
   *
   * Returns `null` if the iterator is not positioned on a symbol:
   *
   * - Before the first iteration step
   * - After the iterator is exhausted
   * - After a {@link reset} or {@link resetState} call
   */
  get currentTypeId() {
    return this.positioned ? C._ts_lookahead_iterator_current_symbol(this[0]) : null;
  }
  /**
   * Get the current symbol name of the lookahead iterator.
   *
   * Returns `null` if the iterator is not positioned on a symbol.
   */
  get currentType() {
    const id = this.currentTypeId;
    if (id === null) return null;
    return this.language.types[id] ?? C.UTF8ToString(C._ts_language_symbol_name(this.language[0], id));
  }
  /** Delete the lookahead iterator, freeing its resources. */
  delete() {
    finalizer?.unregister(this);
    C._ts_lookahead_iterator_delete(this[0]);
    this[0] = 0;
  }
  /**
   * Reset the lookahead iterator.
   *
   * This returns `true` if the language was set successfully and `false`
   * otherwise.
   */
  reset(language, stateId) {
    if (C._ts_lookahead_iterator_reset(this[0], language[0], stateId)) {
      this.language = language;
      this.positioned = false;
      return true;
    }
    return false;
  }
  /**
   * Reset the lookahead iterator to another state.
   *
   * This returns `true` if the iterator was reset to the given state and
   * `false` otherwise.
   */
  resetState(stateId) {
    if (!C._ts_lookahead_iterator_reset_state(this[0], stateId)) return false;
    this.positioned = false;
    return true;
  }
  /**
   * Returns an iterator that iterates over the symbols of the lookahead iterator.
   *
   * The iterator will yield the current symbol name as a string for each step
   * until there are no more symbols to iterate over.
   */
  [Symbol.iterator]() {
    return {
      next: /* @__PURE__ */ __name(() => {
        this.positioned = Boolean(C._ts_lookahead_iterator_next(this[0]));
        const value = this.currentType;
        return value === null ? { done: true, value: "" } : { done: false, value };
      }, "next")
    };
  }
};
function getText(tree, startIndex, endIndex, startPosition) {
  const length = endIndex - startIndex;
  let result = tree.textCallback(startIndex, startPosition);
  if (result) {
    startIndex += result.length;
    while (startIndex < endIndex) {
      const string = tree.textCallback(startIndex, startPosition);
      if (string && string.length > 0) {
        startIndex += string.length;
        result += string;
      } else {
        break;
      }
    }
    if (startIndex > endIndex) {
      result = result.slice(0, length);
    }
  }
  return result ?? "";
}
__name(getText, "getText");
var finalizer2 = newFinalizer((address) => {
  C._ts_tree_delete(address);
});
var Tree = class _Tree {
  static {
    __name(this, "Tree");
  }
  /** @internal */
  [0] = 0;
  // Internal handle for Wasm
  /** @internal */
  textCallback;
  /** The language that was used to parse the syntax tree. */
  language;
  /** @internal */
  constructor(internal, address, language, textCallback) {
    assertInternal(internal);
    this[0] = address;
    this.language = language;
    this.textCallback = textCallback;
    finalizer2?.register(this, address, this);
  }
  /** Create a shallow copy of the syntax tree. This is very fast. */
  copy() {
    const address = C._ts_tree_copy(this[0]);
    return new _Tree(INTERNAL, address, this.language, this.textCallback);
  }
  /** Delete the syntax tree, freeing its resources. */
  delete() {
    finalizer2?.unregister(this);
    C._ts_tree_delete(this[0]);
    this[0] = 0;
  }
  /** Get the root node of the syntax tree. */
  get rootNode() {
    C._ts_tree_root_node_wasm(this[0]);
    return unmarshalNode(this);
  }
  /**
   * Get the root node of the syntax tree, but with its position shifted
   * forward by the given offset.
   */
  rootNodeWithOffset(offsetBytes, offsetExtent) {
    const address = TRANSFER_BUFFER + SIZE_OF_NODE;
    C.setValue(address, offsetBytes, "i32");
    marshalPoint(address + SIZE_OF_INT, offsetExtent);
    C._ts_tree_root_node_with_offset_wasm(this[0]);
    return unmarshalNode(this);
  }
  /**
   * Edit the syntax tree to keep it in sync with source code that has been
   * edited.
   *
   * You must describe the edit both in terms of byte offsets and in terms of
   * row/column coordinates.
   */
  edit(edit) {
    marshalEdit(edit);
    C._ts_tree_edit_wasm(this[0]);
  }
  /** Create a new {@link TreeCursor} starting from the root of the tree. */
  walk() {
    return this.rootNode.walk();
  }
  /**
   * Compare this old edited syntax tree to a new syntax tree representing
   * the same document, returning a sequence of ranges whose syntactic
   * structure has changed.
   *
   * For this to work correctly, this syntax tree must have been edited such
   * that its ranges match up to the new tree. Generally, you'll want to
   * call this method right after calling one of the [`Parser::parse`]
   * functions. Call it on the old tree that was passed to parse, and
   * pass the new tree that was returned from `parse`.
   */
  getChangedRanges(other) {
    if (!(other instanceof _Tree)) {
      throw new TypeError("Argument must be a Tree");
    }
    C._ts_tree_get_changed_ranges_wasm(this[0], other[0]);
    const count = C.getValue(TRANSFER_BUFFER, "i32");
    const buffer = C.getValue(TRANSFER_BUFFER + SIZE_OF_INT, "i32");
    const result = new Array(count);
    if (count > 0) {
      let address = buffer;
      for (let i2 = 0; i2 < count; i2++) {
        result[i2] = unmarshalRange(address);
        address += SIZE_OF_RANGE;
      }
      C._free(buffer);
    }
    return result;
  }
  /** Get the included ranges that were used to parse the syntax tree. */
  getIncludedRanges() {
    C._ts_tree_included_ranges_wasm(this[0]);
    const count = C.getValue(TRANSFER_BUFFER, "i32");
    const buffer = C.getValue(TRANSFER_BUFFER + SIZE_OF_INT, "i32");
    const result = new Array(count);
    if (count > 0) {
      let address = buffer;
      for (let i2 = 0; i2 < count; i2++) {
        result[i2] = unmarshalRange(address);
        address += SIZE_OF_RANGE;
      }
      C._free(buffer);
    }
    return result;
  }
};
var finalizer3 = newFinalizer((handles) => {
  marshalTreeCursor({ handles });
  C._ts_tree_cursor_delete_wasm(0);
});
var TreeCursor = class _TreeCursor {
  static {
    __name(this, "TreeCursor");
  }
  /** @internal */
  handles = [0, 0, 0, 0];
  // Internal handles for Wasm, shared with the finalizer.
  /** @internal */
  tree;
  /** @internal */
  constructor(internal, tree) {
    assertInternal(internal);
    this.tree = tree;
    unmarshalTreeCursor(this);
    finalizer3?.register(this, this.handles, this);
  }
  /** Creates a deep copy of the tree cursor. This allocates new memory. */
  copy() {
    marshalTreeCursor(this);
    C._ts_tree_cursor_copy_wasm(this.tree[0]);
    return new _TreeCursor(INTERNAL, this.tree);
  }
  /** Delete the tree cursor, freeing its resources. */
  delete() {
    finalizer3?.unregister(this);
    marshalTreeCursor(this);
    C._ts_tree_cursor_delete_wasm(this.tree[0]);
    this.handles.fill(0);
  }
  /** Get the tree cursor's current {@link Node}. */
  get currentNode() {
    marshalTreeCursor(this);
    C._ts_tree_cursor_current_node_wasm(this.tree[0]);
    return unmarshalNode(this.tree);
  }
  /**
   * Get the numerical field id of this tree cursor's current node.
   *
   * See also {@link TreeCursor#currentFieldName}.
   */
  get currentFieldId() {
    marshalTreeCursor(this);
    return C._ts_tree_cursor_current_field_id_wasm(this.tree[0]);
  }
  /** Get the field name of this tree cursor's current node. */
  get currentFieldName() {
    return this.tree.language.fields[this.currentFieldId];
  }
  /**
   * Get the depth of the cursor's current node relative to the original
   * node that the cursor was constructed with.
   */
  get currentDepth() {
    marshalTreeCursor(this);
    return C._ts_tree_cursor_current_depth_wasm(this.tree[0]);
  }
  /**
   * Get the index of the cursor's current node out of all of the
   * descendants of the original node that the cursor was constructed with.
   */
  get currentDescendantIndex() {
    marshalTreeCursor(this);
    return C._ts_tree_cursor_current_descendant_index_wasm(this.tree[0]);
  }
  /** Get the type of the cursor's current node. */
  get nodeType() {
    return this.tree.language.types[this.nodeTypeId] || "ERROR";
  }
  /** Get the type id of the cursor's current node. */
  get nodeTypeId() {
    marshalTreeCursor(this);
    return C._ts_tree_cursor_current_node_type_id_wasm(this.tree[0]);
  }
  /** Get the state id of the cursor's current node. */
  get nodeStateId() {
    marshalTreeCursor(this);
    return C._ts_tree_cursor_current_node_state_id_wasm(this.tree[0]);
  }
  /** Get the id of the cursor's current node. */
  get nodeId() {
    marshalTreeCursor(this);
    return C._ts_tree_cursor_current_node_id_wasm(this.tree[0]);
  }
  /**
   * Check if the cursor's current node is *named*.
   *
   * Named nodes correspond to named rules in the grammar, whereas
   * *anonymous* nodes correspond to string literals in the grammar.
   */
  get nodeIsNamed() {
    marshalTreeCursor(this);
    return C._ts_tree_cursor_current_node_is_named_wasm(this.tree[0]) === 1;
  }
  /**
   * Check if the cursor's current node is *missing*.
   *
   * Missing nodes are inserted by the parser in order to recover from
   * certain kinds of syntax errors.
   */
  get nodeIsMissing() {
    marshalTreeCursor(this);
    return C._ts_tree_cursor_current_node_is_missing_wasm(this.tree[0]) === 1;
  }
  /** Get the string content of the cursor's current node. */
  get nodeText() {
    marshalTreeCursor(this);
    const startIndex = C._ts_tree_cursor_start_index_wasm(this.tree[0]);
    const endIndex = C._ts_tree_cursor_end_index_wasm(this.tree[0]);
    C._ts_tree_cursor_start_position_wasm(this.tree[0]);
    const startPosition = unmarshalPoint(TRANSFER_BUFFER);
    return getText(this.tree, startIndex, endIndex, startPosition);
  }
  /** Get the start position of the cursor's current node. */
  get startPosition() {
    marshalTreeCursor(this);
    C._ts_tree_cursor_start_position_wasm(this.tree[0]);
    return unmarshalPoint(TRANSFER_BUFFER);
  }
  /** Get the end position of the cursor's current node. */
  get endPosition() {
    marshalTreeCursor(this);
    C._ts_tree_cursor_end_position_wasm(this.tree[0]);
    return unmarshalPoint(TRANSFER_BUFFER);
  }
  /** Get the start index of the cursor's current node. */
  get startIndex() {
    marshalTreeCursor(this);
    return C._ts_tree_cursor_start_index_wasm(this.tree[0]);
  }
  /** Get the end index of the cursor's current node. */
  get endIndex() {
    marshalTreeCursor(this);
    return C._ts_tree_cursor_end_index_wasm(this.tree[0]);
  }
  /**
   * Move this cursor to the first child of its current node.
   *
   * This returns `true` if the cursor successfully moved, and returns
   * `false` if there were no children.
   */
  gotoFirstChild() {
    marshalTreeCursor(this);
    const result = C._ts_tree_cursor_goto_first_child_wasm(this.tree[0]);
    unmarshalTreeCursor(this);
    return result === 1;
  }
  /**
   * Move this cursor to the last child of its current node.
   *
   * This returns `true` if the cursor successfully moved, and returns
   * `false` if there were no children.
   *
   * Note that this function may be slower than
   * {@link TreeCursor#gotoFirstChild} because it needs to
   * iterate through all the children to compute the child's position.
   */
  gotoLastChild() {
    marshalTreeCursor(this);
    const result = C._ts_tree_cursor_goto_last_child_wasm(this.tree[0]);
    unmarshalTreeCursor(this);
    return result === 1;
  }
  /**
   * Move this cursor to the parent of its current node.
   *
   * This returns `true` if the cursor successfully moved, and returns
   * `false` if there was no parent node (the cursor was already on the
   * root node).
   *
   * Note that the node the cursor was constructed with is considered the root
   * of the cursor, and the cursor cannot walk outside this node.
   */
  gotoParent() {
    marshalTreeCursor(this);
    const result = C._ts_tree_cursor_goto_parent_wasm(this.tree[0]);
    unmarshalTreeCursor(this);
    return result === 1;
  }
  /**
   * Move this cursor to the next sibling of its current node.
   *
   * This returns `true` if the cursor successfully moved, and returns
   * `false` if there was no next sibling node.
   *
   * Note that the node the cursor was constructed with is considered the root
   * of the cursor, and the cursor cannot walk outside this node.
   */
  gotoNextSibling() {
    marshalTreeCursor(this);
    const result = C._ts_tree_cursor_goto_next_sibling_wasm(this.tree[0]);
    unmarshalTreeCursor(this);
    return result === 1;
  }
  /**
   * Move this cursor to the previous sibling of its current node.
   *
   * This returns `true` if the cursor successfully moved, and returns
   * `false` if there was no previous sibling node.
   *
   * Note that this function may be slower than
   * {@link TreeCursor#gotoNextSibling} due to how node
   * positions are stored. In the worst case, this will need to iterate
   * through all the children up to the previous sibling node to recalculate
   * its position. Also note that the node the cursor was constructed with is
   * considered the root of the cursor, and the cursor cannot walk outside this node.
   */
  gotoPreviousSibling() {
    marshalTreeCursor(this);
    const result = C._ts_tree_cursor_goto_previous_sibling_wasm(this.tree[0]);
    unmarshalTreeCursor(this);
    return result === 1;
  }
  /**
   * Move the cursor to the node that is the nth descendant of
   * the original node that the cursor was constructed with, where
   * zero represents the original node itself.
   */
  gotoDescendant(goalDescendantIndex) {
    marshalTreeCursor(this);
    C._ts_tree_cursor_goto_descendant_wasm(this.tree[0], goalDescendantIndex);
    unmarshalTreeCursor(this);
  }
  /**
   * Move this cursor to the first child of its current node that contains or
   * starts after the given byte offset.
   *
   * This returns `true` if the cursor successfully moved to a child node, and returns
   * `false` if no such child was found.
   */
  gotoFirstChildForIndex(goalIndex) {
    marshalTreeCursor(this);
    C.setValue(TRANSFER_BUFFER + SIZE_OF_CURSOR, goalIndex, "i32");
    const result = C._ts_tree_cursor_goto_first_child_for_index_wasm(this.tree[0]);
    unmarshalTreeCursor(this);
    return result === 1;
  }
  /**
   * Move this cursor to the first child of its current node that contains or
   * starts after the given position.
   *
   * This returns `true` if the cursor successfully moved to a child node, and returns
   * `false` if no such child was found.
   */
  gotoFirstChildForPosition(goalPosition) {
    marshalTreeCursor(this);
    marshalPoint(TRANSFER_BUFFER + SIZE_OF_CURSOR, goalPosition);
    const result = C._ts_tree_cursor_goto_first_child_for_position_wasm(this.tree[0]);
    unmarshalTreeCursor(this);
    return result === 1;
  }
  /**
   * Re-initialize this tree cursor to start at the original node that the
   * cursor was constructed with.
   */
  reset(node) {
    marshalNode(node);
    marshalTreeCursor(this, TRANSFER_BUFFER + SIZE_OF_NODE);
    C._ts_tree_cursor_reset_wasm(node.tree[0]);
    unmarshalTreeCursor(this);
    this.tree = node.tree;
  }
  /**
   * Re-initialize a tree cursor to the same position as another cursor.
   *
   * Unlike {@link TreeCursor#reset}, this will not lose parent
   * information and allows reusing already created cursors.
   */
  resetTo(cursor) {
    marshalTreeCursor(this, TRANSFER_BUFFER);
    marshalTreeCursor(cursor, TRANSFER_BUFFER + SIZE_OF_CURSOR);
    C._ts_tree_cursor_reset_to_wasm(this.tree[0], cursor.tree[0]);
    unmarshalTreeCursor(this);
    this.tree = cursor.tree;
  }
};
var Node = class {
  static {
    __name(this, "Node");
  }
  /** @internal */
  // @ts-expect-error: never read
  [0] = 0;
  // Internal handle for Wasm
  /** @internal */
  _children;
  /** @internal */
  _namedChildren;
  /** @internal */
  constructor(internal, {
    id,
    tree,
    startIndex,
    startPosition,
    other
  }) {
    assertInternal(internal);
    this[0] = other;
    this.id = id;
    this.tree = tree;
    this.startIndex = startIndex;
    this.startPosition = startPosition;
  }
  /**
   * The numeric id for this node that is unique.
   *
   * Within a given syntax tree, no two nodes have the same id. However:
   *
   * * If a new tree is created based on an older tree, and a node from the old tree is reused in
   *   the process, then that node will have the same id in both trees.
   *
   * * A node not marked as having changes does not guarantee it was reused.
   *
   * * If a node is marked as having changed in the old tree, it will not be reused.
   */
  id;
  /** The byte index where this node starts. */
  startIndex;
  /** The position where this node starts. */
  startPosition;
  /** The tree that this node belongs to. */
  tree;
  /** Get this node's type as a numerical id. */
  get typeId() {
    marshalNode(this);
    return C._ts_node_symbol_wasm(this.tree[0]);
  }
  /**
   * Get the node's type as a numerical id as it appears in the grammar,
   * ignoring aliases.
   */
  get grammarId() {
    marshalNode(this);
    return C._ts_node_grammar_symbol_wasm(this.tree[0]);
  }
  /** Get this node's type as a string. */
  get type() {
    return this.tree.language.types[this.typeId] || "ERROR";
  }
  /**
   * Get this node's symbol name as it appears in the grammar, ignoring
   * aliases as a string.
   */
  get grammarType() {
    return this.tree.language.types[this.grammarId] || "ERROR";
  }
  /**
   * Check if this node is *named*.
   *
   * Named nodes correspond to named rules in the grammar, whereas
   * *anonymous* nodes correspond to string literals in the grammar.
   */
  get isNamed() {
    marshalNode(this);
    return C._ts_node_is_named_wasm(this.tree[0]) === 1;
  }
  /**
   * Check if this node is *extra*.
   *
   * Extra nodes represent things like comments, which are not required
   * by the grammar, but can appear anywhere.
   */
  get isExtra() {
    marshalNode(this);
    return C._ts_node_is_extra_wasm(this.tree[0]) === 1;
  }
  /**
   * Check if this node represents a syntax error.
   *
   * Syntax errors represent parts of the code that could not be incorporated
   * into a valid syntax tree.
   */
  get isError() {
    marshalNode(this);
    return C._ts_node_is_error_wasm(this.tree[0]) === 1;
  }
  /**
   * Check if this node is *missing*.
   *
   * Missing nodes are inserted by the parser in order to recover from
   * certain kinds of syntax errors.
   */
  get isMissing() {
    marshalNode(this);
    return C._ts_node_is_missing_wasm(this.tree[0]) === 1;
  }
  /** Check if this node has been edited. */
  get hasChanges() {
    marshalNode(this);
    return C._ts_node_has_changes_wasm(this.tree[0]) === 1;
  }
  /**
   * Check if this node represents a syntax error or contains any syntax
   * errors anywhere within it.
   */
  get hasError() {
    marshalNode(this);
    return C._ts_node_has_error_wasm(this.tree[0]) === 1;
  }
  /** Get the byte index where this node ends. */
  get endIndex() {
    marshalNode(this);
    return C._ts_node_end_index_wasm(this.tree[0]);
  }
  /** Get the position where this node ends. */
  get endPosition() {
    marshalNode(this);
    C._ts_node_end_point_wasm(this.tree[0]);
    return unmarshalPoint(TRANSFER_BUFFER);
  }
  /** Get the string content of this node. */
  get text() {
    return getText(this.tree, this.startIndex, this.endIndex, this.startPosition);
  }
  /** Get this node's parse state. */
  get parseState() {
    marshalNode(this);
    return C._ts_node_parse_state_wasm(this.tree[0]);
  }
  /** Get the parse state after this node. */
  get nextParseState() {
    marshalNode(this);
    return C._ts_node_next_parse_state_wasm(this.tree[0]);
  }
  /** Check if this node is equal to another node. */
  equals(other) {
    return this.tree === other.tree && this.id === other.id;
  }
  /**
   * Get the node's child at the given index, where zero represents the first child.
   *
   * This method is fairly fast, but its cost is technically log(n), so if
   * you might be iterating over a long list of children, you should use
   * {@link Node#children} instead.
   */
  child(index) {
    marshalNode(this);
    C._ts_node_child_wasm(this.tree[0], index);
    return unmarshalNode(this.tree);
  }
  /**
   * Get this node's *named* child at the given index.
   *
   * See also {@link Node#isNamed}.
   * This method is fairly fast, but its cost is technically log(n), so if
   * you might be iterating over a long list of children, you should use
   * {@link Node#namedChildren} instead.
   */
  namedChild(index) {
    marshalNode(this);
    C._ts_node_named_child_wasm(this.tree[0], index);
    return unmarshalNode(this.tree);
  }
  /**
   * Get this node's child with the given numerical field id.
   *
   * See also {@link Node#childForFieldName}. You can
   * convert a field name to an id using {@link Language#fieldIdForName}.
   */
  childForFieldId(fieldId) {
    marshalNode(this);
    C._ts_node_child_by_field_id_wasm(this.tree[0], fieldId);
    return unmarshalNode(this.tree);
  }
  /**
   * Get the first child with the given field name.
   *
   * If multiple children may have the same field name, access them using
   * {@link Node#childrenForFieldName}.
   */
  childForFieldName(fieldName) {
    const fieldId = this.tree.language.fields.indexOf(fieldName);
    if (fieldId !== -1) return this.childForFieldId(fieldId);
    return null;
  }
  /** Get the field name of this node's child at the given index. */
  fieldNameForChild(index) {
    marshalNode(this);
    const address = C._ts_node_field_name_for_child_wasm(this.tree[0], index);
    if (!address) return null;
    return C.AsciiToString(address);
  }
  /** Get the field name of this node's named child at the given index. */
  fieldNameForNamedChild(index) {
    marshalNode(this);
    const address = C._ts_node_field_name_for_named_child_wasm(this.tree[0], index);
    if (!address) return null;
    return C.AsciiToString(address);
  }
  /**
   * Get an array of this node's children with a given field name.
   *
   * See also {@link Node#children}.
   */
  childrenForFieldName(fieldName) {
    const fieldId = this.tree.language.fields.indexOf(fieldName);
    if (fieldId !== -1 && fieldId !== 0) return this.childrenForFieldId(fieldId);
    return [];
  }
  /**
    * Get an array of this node's children with a given field id.
    *
    * See also {@link Node#childrenForFieldName}.
    */
  childrenForFieldId(fieldId) {
    marshalNode(this);
    C._ts_node_children_by_field_id_wasm(this.tree[0], fieldId);
    const count = C.getValue(TRANSFER_BUFFER, "i32");
    const buffer = C.getValue(TRANSFER_BUFFER + SIZE_OF_INT, "i32");
    const result = new Array(count);
    if (count > 0) {
      let address = buffer;
      for (let i2 = 0; i2 < count; i2++) {
        result[i2] = unmarshalNode(this.tree, address);
        address += SIZE_OF_NODE;
      }
      C._free(buffer);
    }
    return result;
  }
  /** Get the node's first child that contains or starts after the given byte offset. */
  firstChildForIndex(index) {
    marshalNode(this);
    const address = TRANSFER_BUFFER + SIZE_OF_NODE;
    C.setValue(address, index, "i32");
    C._ts_node_first_child_for_byte_wasm(this.tree[0]);
    return unmarshalNode(this.tree);
  }
  /** Get the node's first named child that contains or starts after the given byte offset. */
  firstNamedChildForIndex(index) {
    marshalNode(this);
    const address = TRANSFER_BUFFER + SIZE_OF_NODE;
    C.setValue(address, index, "i32");
    C._ts_node_first_named_child_for_byte_wasm(this.tree[0]);
    return unmarshalNode(this.tree);
  }
  /** Get this node's number of children. */
  get childCount() {
    marshalNode(this);
    return C._ts_node_child_count_wasm(this.tree[0]);
  }
  /**
   * Get this node's number of *named* children.
   *
   * See also {@link Node#isNamed}.
   */
  get namedChildCount() {
    marshalNode(this);
    return C._ts_node_named_child_count_wasm(this.tree[0]);
  }
  /** Get this node's first child. */
  get firstChild() {
    return this.child(0);
  }
  /**
   * Get this node's first named child.
   *
   * See also {@link Node#isNamed}.
   */
  get firstNamedChild() {
    return this.namedChild(0);
  }
  /** Get this node's last child. */
  get lastChild() {
    return this.child(this.childCount - 1);
  }
  /**
   * Get this node's last named child.
   *
   * See also {@link Node#isNamed}.
   */
  get lastNamedChild() {
    return this.namedChild(this.namedChildCount - 1);
  }
  /**
   * Iterate over this node's children.
   *
   * If you're walking the tree recursively, you may want to use the
   * {@link TreeCursor} APIs directly instead.
   */
  get children() {
    if (!this._children) {
      marshalNode(this);
      C._ts_node_children_wasm(this.tree[0]);
      const count = C.getValue(TRANSFER_BUFFER, "i32");
      const buffer = C.getValue(TRANSFER_BUFFER + SIZE_OF_INT, "i32");
      this._children = new Array(count);
      if (count > 0) {
        let address = buffer;
        for (let i2 = 0; i2 < count; i2++) {
          this._children[i2] = unmarshalNode(this.tree, address);
          address += SIZE_OF_NODE;
        }
        C._free(buffer);
      }
    }
    return this._children;
  }
  /**
   * Iterate over this node's named children.
   *
   * See also {@link Node#children}.
   */
  get namedChildren() {
    if (!this._namedChildren) {
      marshalNode(this);
      C._ts_node_named_children_wasm(this.tree[0]);
      const count = C.getValue(TRANSFER_BUFFER, "i32");
      const buffer = C.getValue(TRANSFER_BUFFER + SIZE_OF_INT, "i32");
      this._namedChildren = new Array(count);
      if (count > 0) {
        let address = buffer;
        for (let i2 = 0; i2 < count; i2++) {
          this._namedChildren[i2] = unmarshalNode(this.tree, address);
          address += SIZE_OF_NODE;
        }
        C._free(buffer);
      }
    }
    return this._namedChildren;
  }
  /**
   * Get the descendants of this node that are the given type, or in the given types array.
   *
   * The types array should contain node type strings, which can be retrieved from {@link Language#types}.
   *
   * Additionally, a `startPosition` and `endPosition` can be passed in to restrict the search to a byte range.
   */
  descendantsOfType(types, startPosition = ZERO_POINT, endPosition = ZERO_POINT) {
    if (!Array.isArray(types)) types = [types];
    const symbols = [];
    const typesBySymbol = this.tree.language.types;
    for (let i2 = 0, n = typesBySymbol.length; i2 < n; i2++) {
      if (types.includes(typesBySymbol[i2])) {
        symbols.push(i2);
      }
    }
    if (types.includes("ERROR")) {
      symbols.push(65535);
    }
    const symbolsAddress = C._malloc(SIZE_OF_INT * symbols.length);
    for (let i2 = 0, n = symbols.length; i2 < n; i2++) {
      C.setValue(symbolsAddress + i2 * SIZE_OF_INT, symbols[i2], "i32");
    }
    marshalNode(this);
    C._ts_node_descendants_of_type_wasm(
      this.tree[0],
      symbolsAddress,
      symbols.length,
      startPosition.row,
      startPosition.column,
      endPosition.row,
      endPosition.column
    );
    const descendantCount = C.getValue(TRANSFER_BUFFER, "i32");
    const descendantAddress = C.getValue(TRANSFER_BUFFER + SIZE_OF_INT, "i32");
    const result = new Array(descendantCount);
    if (descendantCount > 0) {
      let address = descendantAddress;
      for (let i2 = 0; i2 < descendantCount; i2++) {
        result[i2] = unmarshalNode(this.tree, address);
        address += SIZE_OF_NODE;
      }
    }
    C._free(descendantAddress);
    C._free(symbolsAddress);
    return result;
  }
  /** Get this node's next sibling. */
  get nextSibling() {
    marshalNode(this);
    C._ts_node_next_sibling_wasm(this.tree[0]);
    return unmarshalNode(this.tree);
  }
  /** Get this node's previous sibling. */
  get previousSibling() {
    marshalNode(this);
    C._ts_node_prev_sibling_wasm(this.tree[0]);
    return unmarshalNode(this.tree);
  }
  /**
   * Get this node's next *named* sibling.
   *
   * See also {@link Node#isNamed}.
   */
  get nextNamedSibling() {
    marshalNode(this);
    C._ts_node_next_named_sibling_wasm(this.tree[0]);
    return unmarshalNode(this.tree);
  }
  /**
   * Get this node's previous *named* sibling.
   *
   * See also {@link Node#isNamed}.
   */
  get previousNamedSibling() {
    marshalNode(this);
    C._ts_node_prev_named_sibling_wasm(this.tree[0]);
    return unmarshalNode(this.tree);
  }
  /** Get the node's number of descendants, including one for the node itself. */
  get descendantCount() {
    marshalNode(this);
    return C._ts_node_descendant_count_wasm(this.tree[0]);
  }
  /**
   * Get this node's immediate parent.
   * Prefer {@link Node#childWithDescendant} for iterating over this node's ancestors.
   */
  get parent() {
    marshalNode(this);
    C._ts_node_parent_wasm(this.tree[0]);
    return unmarshalNode(this.tree);
  }
  /**
   * Get the node that contains `descendant`.
   *
   * Note that this can return `descendant` itself.
   */
  childWithDescendant(descendant) {
    marshalNode(this);
    marshalNode(descendant, 1);
    C._ts_node_child_with_descendant_wasm(this.tree[0]);
    return unmarshalNode(this.tree);
  }
  /** Get the smallest node within this node that spans the given byte range. */
  descendantForIndex(start2, end = start2) {
    if (typeof start2 !== "number" || typeof end !== "number") {
      throw new Error("Arguments must be numbers");
    }
    marshalNode(this);
    const address = TRANSFER_BUFFER + SIZE_OF_NODE;
    C.setValue(address, start2, "i32");
    C.setValue(address + SIZE_OF_INT, end, "i32");
    C._ts_node_descendant_for_index_wasm(this.tree[0]);
    return unmarshalNode(this.tree);
  }
  /** Get the smallest named node within this node that spans the given byte range. */
  namedDescendantForIndex(start2, end = start2) {
    if (typeof start2 !== "number" || typeof end !== "number") {
      throw new Error("Arguments must be numbers");
    }
    marshalNode(this);
    const address = TRANSFER_BUFFER + SIZE_OF_NODE;
    C.setValue(address, start2, "i32");
    C.setValue(address + SIZE_OF_INT, end, "i32");
    C._ts_node_named_descendant_for_index_wasm(this.tree[0]);
    return unmarshalNode(this.tree);
  }
  /** Get the smallest node within this node that spans the given point range. */
  descendantForPosition(start2, end = start2) {
    if (!isPoint(start2) || !isPoint(end)) {
      throw new Error("Arguments must be {row, column} objects");
    }
    marshalNode(this);
    const address = TRANSFER_BUFFER + SIZE_OF_NODE;
    marshalPoint(address, start2);
    marshalPoint(address + SIZE_OF_POINT, end);
    C._ts_node_descendant_for_position_wasm(this.tree[0]);
    return unmarshalNode(this.tree);
  }
  /** Get the smallest named node within this node that spans the given point range. */
  namedDescendantForPosition(start2, end = start2) {
    if (!isPoint(start2) || !isPoint(end)) {
      throw new Error("Arguments must be {row, column} objects");
    }
    marshalNode(this);
    const address = TRANSFER_BUFFER + SIZE_OF_NODE;
    marshalPoint(address, start2);
    marshalPoint(address + SIZE_OF_POINT, end);
    C._ts_node_named_descendant_for_position_wasm(this.tree[0]);
    return unmarshalNode(this.tree);
  }
  /**
   * Create a new {@link TreeCursor} starting from this node.
   *
   * Note that the given node is considered the root of the cursor,
   * and the cursor cannot walk outside this node.
   */
  walk() {
    marshalNode(this);
    C._ts_tree_cursor_new_wasm(this.tree[0]);
    return new TreeCursor(INTERNAL, this.tree);
  }
  /**
   * Edit this node to keep it in-sync with source code that has been edited.
   *
   * This function is only rarely needed. When you edit a syntax tree with
   * the {@link Tree#edit} method, all of the nodes that you retrieve from
   * the tree afterward will already reflect the edit. You only need to
   * use {@link Node#edit} when you have a specific {@link Node} instance that
   * you want to keep and continue to use after an edit.
   */
  edit(edit) {
    const { point, index } = edit.editPoint(this.startPosition, this.startIndex);
    this.startPosition = point;
    this.startIndex = index;
  }
  /** Get the S-expression representation of this node. */
  toString() {
    marshalNode(this);
    const address = C._ts_node_to_string_wasm(this.tree[0]);
    const result = C.AsciiToString(address);
    C._free(address);
    return result;
  }
};
function unmarshalCaptures(query, tree, address, patternIndex, result) {
  for (let i2 = 0, n = result.length; i2 < n; i2++) {
    const captureIndex = C.getValue(address, "i32");
    address += SIZE_OF_INT;
    const node = unmarshalNode(tree, address);
    address += SIZE_OF_NODE;
    result[i2] = { patternIndex, name: query.captureNames[captureIndex], node };
  }
  return address;
}
__name(unmarshalCaptures, "unmarshalCaptures");
function marshalNode(node, index = 0) {
  let address = TRANSFER_BUFFER + index * SIZE_OF_NODE;
  C.setValue(address, node.id, "i32");
  address += SIZE_OF_INT;
  C.setValue(address, node.startIndex, "i32");
  address += SIZE_OF_INT;
  C.setValue(address, node.startPosition.row, "i32");
  address += SIZE_OF_INT;
  C.setValue(address, node.startPosition.column, "i32");
  address += SIZE_OF_INT;
  C.setValue(address, node[0], "i32");
}
__name(marshalNode, "marshalNode");
function unmarshalNode(tree, address = TRANSFER_BUFFER) {
  const id = C.getValue(address, "i32");
  address += SIZE_OF_INT;
  if (id === 0) return null;
  const index = C.getValue(address, "i32");
  address += SIZE_OF_INT;
  const row = C.getValue(address, "i32");
  address += SIZE_OF_INT;
  const column = C.getValue(address, "i32");
  address += SIZE_OF_INT;
  const other = C.getValue(address, "i32");
  const result = new Node(INTERNAL, {
    id,
    tree,
    startIndex: index,
    startPosition: { row, column },
    other
  });
  return result;
}
__name(unmarshalNode, "unmarshalNode");
function marshalTreeCursor({ handles }, address = TRANSFER_BUFFER) {
  C.setValue(address + 0 * SIZE_OF_INT, handles[0], "i32");
  C.setValue(address + 1 * SIZE_OF_INT, handles[1], "i32");
  C.setValue(address + 2 * SIZE_OF_INT, handles[2], "i32");
  C.setValue(address + 3 * SIZE_OF_INT, handles[3], "i32");
}
__name(marshalTreeCursor, "marshalTreeCursor");
function unmarshalTreeCursor({ handles }) {
  handles[0] = C.getValue(TRANSFER_BUFFER + 0 * SIZE_OF_INT, "i32");
  handles[1] = C.getValue(TRANSFER_BUFFER + 1 * SIZE_OF_INT, "i32");
  handles[2] = C.getValue(TRANSFER_BUFFER + 2 * SIZE_OF_INT, "i32");
  handles[3] = C.getValue(TRANSFER_BUFFER + 3 * SIZE_OF_INT, "i32");
}
__name(unmarshalTreeCursor, "unmarshalTreeCursor");
function marshalPoint(address, point) {
  C.setValue(address, point.row, "i32");
  C.setValue(address + SIZE_OF_INT, point.column, "i32");
}
__name(marshalPoint, "marshalPoint");
function unmarshalPoint(address) {
  const result = {
    row: C.getValue(address, "i32") >>> 0,
    column: C.getValue(address + SIZE_OF_INT, "i32") >>> 0
  };
  return result;
}
__name(unmarshalPoint, "unmarshalPoint");
function marshalRange(address, range) {
  marshalPoint(address, range.startPosition);
  address += SIZE_OF_POINT;
  marshalPoint(address, range.endPosition);
  address += SIZE_OF_POINT;
  C.setValue(address, range.startIndex, "i32");
  address += SIZE_OF_INT;
  C.setValue(address, range.endIndex, "i32");
  address += SIZE_OF_INT;
}
__name(marshalRange, "marshalRange");
function unmarshalRange(address) {
  const result = {};
  result.startPosition = unmarshalPoint(address);
  address += SIZE_OF_POINT;
  result.endPosition = unmarshalPoint(address);
  address += SIZE_OF_POINT;
  result.startIndex = C.getValue(address, "i32") >>> 0;
  address += SIZE_OF_INT;
  result.endIndex = C.getValue(address, "i32") >>> 0;
  return result;
}
__name(unmarshalRange, "unmarshalRange");
function marshalEdit(edit, address = TRANSFER_BUFFER) {
  marshalPoint(address, edit.startPosition);
  address += SIZE_OF_POINT;
  marshalPoint(address, edit.oldEndPosition);
  address += SIZE_OF_POINT;
  marshalPoint(address, edit.newEndPosition);
  address += SIZE_OF_POINT;
  C.setValue(address, edit.startIndex, "i32");
  address += SIZE_OF_INT;
  C.setValue(address, edit.oldEndIndex, "i32");
  address += SIZE_OF_INT;
  C.setValue(address, edit.newEndIndex, "i32");
  address += SIZE_OF_INT;
}
__name(marshalEdit, "marshalEdit");
function unmarshalLanguageMetadata(address) {
  const major_version = C.getValue(address, "i32");
  const minor_version = C.getValue(address += SIZE_OF_INT, "i32");
  const patch_version = C.getValue(address += SIZE_OF_INT, "i32");
  return { major_version, minor_version, patch_version };
}
__name(unmarshalLanguageMetadata, "unmarshalLanguageMetadata");
var LANGUAGE_FUNCTION_REGEX = /^tree_sitter_\w+$/;
var Language = class _Language {
  static {
    __name(this, "Language");
  }
  /** @internal */
  [0] = 0;
  // Internal handle for Wasm
  /**
   * A list of all node types in the language. The index of each type in this
   * array is its node type id.
   */
  types;
  /**
   * A list of all field names in the language. The index of each field name in
   * this array is its field id.
   */
  fields;
  /** @internal */
  constructor(internal, address) {
    assertInternal(internal);
    this[0] = address;
    this.types = new Array(C._ts_language_symbol_count(this[0]));
    for (let i2 = 0, n = this.types.length; i2 < n; i2++) {
      if (C._ts_language_symbol_type(this[0], i2) < 2) {
        this.types[i2] = C.UTF8ToString(C._ts_language_symbol_name(this[0], i2));
      }
    }
    this.fields = new Array(C._ts_language_field_count(this[0]) + 1);
    for (let i2 = 0, n = this.fields.length; i2 < n; i2++) {
      const fieldName = C._ts_language_field_name_for_id(this[0], i2);
      if (fieldName !== 0) {
        this.fields[i2] = C.UTF8ToString(fieldName);
      } else {
        this.fields[i2] = null;
      }
    }
  }
  /**
   * Gets the name of the language.
   */
  get name() {
    const ptr = C._ts_language_name(this[0]);
    if (ptr === 0) return null;
    return C.UTF8ToString(ptr);
  }
  /**
   * Gets the ABI version of the language.
   */
  get abiVersion() {
    return C._ts_language_abi_version(this[0]);
  }
  /**
  * Get the metadata for this language. This information is generated by the
  * CLI, and relies on the language author providing the correct metadata in
  * the language's `tree-sitter.json` file.
  */
  get metadata() {
    C._ts_language_metadata_wasm(this[0]);
    const length = C.getValue(TRANSFER_BUFFER, "i32");
    if (length === 0) return null;
    return unmarshalLanguageMetadata(TRANSFER_BUFFER + SIZE_OF_INT);
  }
  /**
   * Gets the number of fields in the language.
   */
  get fieldCount() {
    return this.fields.length - 1;
  }
  /**
   * Gets the number of states in the language.
   */
  get stateCount() {
    return C._ts_language_state_count(this[0]);
  }
  /**
   * Get the field id for a field name.
   */
  fieldIdForName(fieldName) {
    const result = this.fields.indexOf(fieldName);
    return result !== -1 ? result : null;
  }
  /**
   * Get the field name for a field id.
   */
  fieldNameForId(fieldId) {
    return this.fields[fieldId] ?? null;
  }
  /**
   * Get the node type id for a node type name.
   */
  idForNodeType(type, named3) {
    const typeLength = C.lengthBytesUTF8(type);
    const typeAddress = C._malloc(typeLength + 1);
    C.stringToUTF8(type, typeAddress, typeLength + 1);
    const result = C._ts_language_symbol_for_name(this[0], typeAddress, typeLength, named3 ? 1 : 0);
    C._free(typeAddress);
    return result || null;
  }
  /**
   * Gets the number of node types in the language.
   */
  get nodeTypeCount() {
    return C._ts_language_symbol_count(this[0]);
  }
  /**
   * Get the node type name for a node type id.
   */
  nodeTypeForId(typeId) {
    const name2 = C._ts_language_symbol_name(this[0], typeId);
    return name2 ? C.UTF8ToString(name2) : null;
  }
  /**
   * Check if a node type is named.
   *
   * @see {@link https://tree-sitter.github.io/tree-sitter/using-parsers/2-basic-parsing.html#named-vs-anonymous-nodes}
   */
  nodeTypeIsNamed(typeId) {
    return C._ts_language_type_is_named_wasm(this[0], typeId) ? true : false;
  }
  /**
   * Check if a node type is visible.
   */
  nodeTypeIsVisible(typeId) {
    return C._ts_language_type_is_visible_wasm(this[0], typeId) ? true : false;
  }
  /**
   * Get the supertypes ids of this language.
   *
   * @see {@link https://tree-sitter.github.io/tree-sitter/using-parsers/6-static-node-types.html?highlight=supertype#supertype-nodes}
   */
  get supertypes() {
    C._ts_language_supertypes_wasm(this[0]);
    const count = C.getValue(TRANSFER_BUFFER, "i32");
    const buffer = C.getValue(TRANSFER_BUFFER + SIZE_OF_INT, "i32");
    const result = new Array(count);
    if (count > 0) {
      let address = buffer;
      for (let i2 = 0; i2 < count; i2++) {
        result[i2] = C.getValue(address, "i16");
        address += SIZE_OF_SHORT;
      }
    }
    return result;
  }
  /**
   * Get the subtype ids for a given supertype node id.
   */
  subtypes(supertype) {
    C._ts_language_subtypes_wasm(this[0], supertype);
    const count = C.getValue(TRANSFER_BUFFER, "i32");
    const buffer = C.getValue(TRANSFER_BUFFER + SIZE_OF_INT, "i32");
    const result = new Array(count);
    if (count > 0) {
      let address = buffer;
      for (let i2 = 0; i2 < count; i2++) {
        result[i2] = C.getValue(address, "i16");
        address += SIZE_OF_SHORT;
      }
    }
    return result;
  }
  /**
   * Get the next state id for a given state id and node type id.
   */
  nextState(stateId, typeId) {
    return C._ts_language_next_state(this[0], stateId, typeId);
  }
  /**
   * Create a new lookahead iterator for this language and parse state.
   *
   * This returns `null` if state is invalid for this language.
   *
   * Iterating {@link LookaheadIterator} will yield valid symbols in the given
   * parse state. A newly created iterator is not positioned on a symbol, so
   * {@link LookaheadIterator#currentType} returns `null` until the first
   * iteration step.
   *
   * Lookahead iterators can be useful for generating suggestions and improving
   * syntax error diagnostics. To get symbols valid in an `ERROR` node, use the
   * lookahead iterator on its first leaf node state. For `MISSING` nodes, a
   * lookahead iterator created on the previous non-extra leaf node may be
   * appropriate.
   */
  lookaheadIterator(stateId) {
    const address = C._ts_lookahead_iterator_new(this[0], stateId);
    if (address) return new LookaheadIterator(INTERNAL, address, this);
    return null;
  }
  /**
   * Load a language from a WebAssembly module.
   * The module can be provided as a path to a file, a `URL` to a file, or as a
   * buffer.
   */
  static async load(input) {
    let binary2;
    if (input instanceof Uint8Array) {
      binary2 = input;
    } else if (globalThis.process?.versions.node) {
      const fs2 = await import("fs/promises");
      binary2 = await fs2.readFile(input);
    } else {
      const response = await fetch(input);
      if (!response.ok) {
        const body2 = await response.text();
        throw new Error(`Language.load failed with status ${response.status}.

${body2}`);
      }
      const retryResp = response.clone();
      try {
        binary2 = await WebAssembly.compileStreaming(response);
      } catch (reason) {
        console.error("wasm streaming compile failed:", reason);
        console.error("falling back to ArrayBuffer instantiation");
        binary2 = new Uint8Array(await retryResp.arrayBuffer());
      }
    }
    const mod = await C.loadWebAssemblyModule(binary2, { loadAsync: true });
    return _Language.loadFromWasmExports(mod, { sync: false });
  }
  static loadFromWasmExports(mod, { sync }) {
    const symbolNames = Object.keys(mod);
    const functionName = symbolNames.find((key) => LANGUAGE_FUNCTION_REGEX.test(key) && !key.includes("external_scanner_"));
    if (!functionName) {
      console.log(`Couldn't find language function in Wasm file. Symbols:
${JSON.stringify(symbolNames, null, 2)}`);
      throw new Error(`Language.${sync ? "loadSync" : "load"} failed: no language function found in Wasm file`);
    }
    const languageAddress = mod[functionName]();
    return new _Language(INTERNAL, languageAddress);
  }
  /**
   * Load a language synchronously from a pre-compiled WebAssembly module.
   * Use this when the host environment provides a `WebAssembly.Module` directly.
   */
  static loadSync(wasmModule) {
    const mod = C.loadWebAssemblyModule(wasmModule, { loadAsync: false });
    return _Language.loadFromWasmExports(mod, { sync: true });
  }
};
async function Module2(moduleArg = {}) {
  var moduleRtn;
  var Module = moduleArg;
  var ENVIRONMENT_IS_WEB = typeof window == "object";
  var ENVIRONMENT_IS_WORKER = typeof WorkerGlobalScope != "undefined";
  var ENVIRONMENT_IS_NODE = typeof process == "object" && process.versions?.node && process.type != "renderer";
  if (ENVIRONMENT_IS_NODE) {
    const { createRequire: createRequire2 } = await import("module");
    var require = createRequire2(import.meta.url);
  }
  Module.currentQueryProgressCallback = null;
  Module.currentProgressCallback = null;
  Module.currentLogCallback = null;
  Module.currentParseCallback = null;
  var arguments_ = [];
  var thisProgram = "./this.program";
  var quit_ = /* @__PURE__ */ __name((status, toThrow) => {
    throw toThrow;
  }, "quit_");
  var _scriptName = import.meta.url;
  var scriptDirectory = "";
  function locateFile(path) {
    if (Module["locateFile"]) {
      return Module["locateFile"](path, scriptDirectory);
    }
    return scriptDirectory + path;
  }
  __name(locateFile, "locateFile");
  var readAsync, readBinary;
  if (ENVIRONMENT_IS_NODE) {
    var fs = require("fs");
    if (_scriptName.startsWith("file:")) {
      scriptDirectory = require("path").dirname(require("url").fileURLToPath(_scriptName)) + "/";
    }
    readBinary = /* @__PURE__ */ __name((filename) => {
      filename = isFileURI(filename) ? new URL(filename) : filename;
      var ret = fs.readFileSync(filename);
      return ret;
    }, "readBinary");
    readAsync = /* @__PURE__ */ __name(async (filename, binary2 = true) => {
      filename = isFileURI(filename) ? new URL(filename) : filename;
      var ret = fs.readFileSync(filename, binary2 ? void 0 : "utf8");
      return ret;
    }, "readAsync");
    if (process.argv.length > 1) {
      thisProgram = process.argv[1].replace(/\\/g, "/");
    }
    arguments_ = process.argv.slice(2);
    quit_ = /* @__PURE__ */ __name((status, toThrow) => {
      process.exitCode = status;
      throw toThrow;
    }, "quit_");
  } else if (ENVIRONMENT_IS_WEB || ENVIRONMENT_IS_WORKER) {
    try {
      scriptDirectory = new URL(".", _scriptName).href;
    } catch {
    }
    {
      if (ENVIRONMENT_IS_WORKER) {
        readBinary = /* @__PURE__ */ __name((url) => {
          var xhr = new XMLHttpRequest();
          xhr.open("GET", url, false);
          xhr.responseType = "arraybuffer";
          xhr.send(null);
          return new Uint8Array(
            /** @type{!ArrayBuffer} */
            xhr.response
          );
        }, "readBinary");
      }
      readAsync = /* @__PURE__ */ __name(async (url) => {
        if (isFileURI(url)) {
          return new Promise((resolve, reject) => {
            var xhr = new XMLHttpRequest();
            xhr.open("GET", url, true);
            xhr.responseType = "arraybuffer";
            xhr.onload = () => {
              if (xhr.status == 200 || xhr.status == 0 && xhr.response) {
                resolve(xhr.response);
                return;
              }
              reject(xhr.status);
            };
            xhr.onerror = reject;
            xhr.send(null);
          });
        }
        var response = await fetch(url, {
          credentials: "same-origin"
        });
        if (response.ok) {
          return response.arrayBuffer();
        }
        throw new Error(response.status + " : " + response.url);
      }, "readAsync");
    }
  } else {
  }
  var out = console.log.bind(console);
  var err = console.error.bind(console);
  var dynamicLibraries = [];
  var wasmBinary;
  var ABORT = false;
  var EXITSTATUS;
  var isFileURI = /* @__PURE__ */ __name((filename) => filename.startsWith("file://"), "isFileURI");
  var readyPromiseResolve, readyPromiseReject;
  var wasmMemory;
  var HEAP8, HEAPU8, HEAP16, HEAPU16, HEAP32, HEAPU32, HEAPF32, HEAPF64;
  var HEAP64, HEAPU64;
  var HEAP_DATA_VIEW;
  var runtimeInitialized = false;
  function updateMemoryViews() {
    var b = wasmMemory.buffer;
    Module["HEAP8"] = HEAP8 = new Int8Array(b);
    Module["HEAP16"] = HEAP16 = new Int16Array(b);
    Module["HEAPU8"] = HEAPU8 = new Uint8Array(b);
    Module["HEAPU16"] = HEAPU16 = new Uint16Array(b);
    Module["HEAP32"] = HEAP32 = new Int32Array(b);
    Module["HEAPU32"] = HEAPU32 = new Uint32Array(b);
    Module["HEAPF32"] = HEAPF32 = new Float32Array(b);
    Module["HEAPF64"] = HEAPF64 = new Float64Array(b);
    Module["HEAP64"] = HEAP64 = new BigInt64Array(b);
    Module["HEAPU64"] = HEAPU64 = new BigUint64Array(b);
    Module["HEAP_DATA_VIEW"] = HEAP_DATA_VIEW = new DataView(b);
    LE_HEAP_UPDATE();
  }
  __name(updateMemoryViews, "updateMemoryViews");
  function initMemory() {
    if (Module["wasmMemory"]) {
      wasmMemory = Module["wasmMemory"];
    } else {
      var INITIAL_MEMORY = Module["INITIAL_MEMORY"] || 33554432;
      wasmMemory = new WebAssembly.Memory({
        "initial": INITIAL_MEMORY / 65536,
        // In theory we should not need to emit the maximum if we want "unlimited"
        // or 4GB of memory, but VMs error on that atm, see
        // https://github.com/emscripten-core/emscripten/issues/14130
        // And in the pthreads case we definitely need to emit a maximum. So
        // always emit one.
        "maximum": 32768
      });
    }
    updateMemoryViews();
  }
  __name(initMemory, "initMemory");
  var __RELOC_FUNCS__ = [];
  function preRun() {
    if (Module["preRun"]) {
      if (typeof Module["preRun"] == "function") Module["preRun"] = [Module["preRun"]];
      while (Module["preRun"].length) {
        addOnPreRun(Module["preRun"].shift());
      }
    }
    callRuntimeCallbacks(onPreRuns);
  }
  __name(preRun, "preRun");
  function initRuntime() {
    runtimeInitialized = true;
    callRuntimeCallbacks(__RELOC_FUNCS__);
    wasmExports["__wasm_call_ctors"]();
    callRuntimeCallbacks(onPostCtors);
  }
  __name(initRuntime, "initRuntime");
  function preMain() {
  }
  __name(preMain, "preMain");
  function postRun() {
    if (Module["postRun"]) {
      if (typeof Module["postRun"] == "function") Module["postRun"] = [Module["postRun"]];
      while (Module["postRun"].length) {
        addOnPostRun(Module["postRun"].shift());
      }
    }
    callRuntimeCallbacks(onPostRuns);
  }
  __name(postRun, "postRun");
  function abort(what) {
    Module["onAbort"]?.(what);
    what = "Aborted(" + what + ")";
    err(what);
    ABORT = true;
    what += ". Build with -sASSERTIONS for more info.";
    var e = new WebAssembly.RuntimeError(what);
    readyPromiseReject?.(e);
    throw e;
  }
  __name(abort, "abort");
  var wasmBinaryFile;
  function findWasmBinary() {
    if (Module["locateFile"]) {
      return locateFile("web-tree-sitter.wasm");
    }
    return new URL("web-tree-sitter.wasm", import.meta.url).href;
  }
  __name(findWasmBinary, "findWasmBinary");
  function getBinarySync(file) {
    if (file == wasmBinaryFile && wasmBinary) {
      return new Uint8Array(wasmBinary);
    }
    if (readBinary) {
      return readBinary(file);
    }
    throw "both async and sync fetching of the wasm failed";
  }
  __name(getBinarySync, "getBinarySync");
  async function getWasmBinary(binaryFile) {
    if (!wasmBinary) {
      try {
        var response = await readAsync(binaryFile);
        return new Uint8Array(response);
      } catch {
      }
    }
    return getBinarySync(binaryFile);
  }
  __name(getWasmBinary, "getWasmBinary");
  async function instantiateArrayBuffer(binaryFile, imports) {
    try {
      var binary2 = await getWasmBinary(binaryFile);
      var instance2 = await WebAssembly.instantiate(binary2, imports);
      return instance2;
    } catch (reason) {
      err(`failed to asynchronously prepare wasm: ${reason}`);
      abort(reason);
    }
  }
  __name(instantiateArrayBuffer, "instantiateArrayBuffer");
  async function instantiateAsync(binary2, binaryFile, imports) {
    if (!binary2 && !isFileURI(binaryFile) && !ENVIRONMENT_IS_NODE) {
      try {
        var response = fetch(binaryFile, {
          credentials: "same-origin"
        });
        var instantiationResult = await WebAssembly.instantiateStreaming(response, imports);
        return instantiationResult;
      } catch (reason) {
        err(`wasm streaming compile failed: ${reason}`);
        err("falling back to ArrayBuffer instantiation");
      }
    }
    return instantiateArrayBuffer(binaryFile, imports);
  }
  __name(instantiateAsync, "instantiateAsync");
  function getWasmImports() {
    return {
      "env": wasmImports,
      "wasi_snapshot_preview1": wasmImports,
      "GOT.mem": new Proxy(wasmImports, GOTHandler),
      "GOT.func": new Proxy(wasmImports, GOTHandler)
    };
  }
  __name(getWasmImports, "getWasmImports");
  async function createWasm() {
    function receiveInstance(instance2, module2) {
      wasmExports = instance2.exports;
      wasmExports = relocateExports(wasmExports, 1024);
      var metadata2 = getDylinkMetadata(module2);
      if (metadata2.neededDynlibs) {
        dynamicLibraries = metadata2.neededDynlibs.concat(dynamicLibraries);
      }
      mergeLibSymbols(wasmExports, "main");
      LDSO.init();
      loadDylibs();
      __RELOC_FUNCS__.push(wasmExports["__wasm_apply_data_relocs"]);
      assignWasmExports(wasmExports);
      return wasmExports;
    }
    __name(receiveInstance, "receiveInstance");
    function receiveInstantiationResult(result2) {
      return receiveInstance(result2["instance"], result2["module"]);
    }
    __name(receiveInstantiationResult, "receiveInstantiationResult");
    var info2 = getWasmImports();
    if (Module["instantiateWasm"]) {
      return new Promise((resolve, reject) => {
        Module["instantiateWasm"](info2, (mod, inst) => {
          resolve(receiveInstance(mod, inst));
        });
      });
    }
    wasmBinaryFile ??= findWasmBinary();
    var result = await instantiateAsync(wasmBinary, wasmBinaryFile, info2);
    var exports = receiveInstantiationResult(result);
    return exports;
  }
  __name(createWasm, "createWasm");
  class ExitStatus {
    static {
      __name(this, "ExitStatus");
    }
    name = "ExitStatus";
    constructor(status) {
      this.message = `Program terminated with exit(${status})`;
      this.status = status;
    }
  }
  var GOT = {};
  var currentModuleWeakSymbols = /* @__PURE__ */ new Set([]);
  var GOTHandler = {
    get(obj, symName) {
      var rtn = GOT[symName];
      if (!rtn) {
        rtn = GOT[symName] = new WebAssembly.Global({
          "value": "i32",
          "mutable": true
        });
      }
      if (!currentModuleWeakSymbols.has(symName)) {
        rtn.required = true;
      }
      return rtn;
    }
  };
  var LE_ATOMICS_NATIVE_BYTE_ORDER = [];
  var LE_HEAP_LOAD_F32 = /* @__PURE__ */ __name((byteOffset) => HEAP_DATA_VIEW.getFloat32(byteOffset, true), "LE_HEAP_LOAD_F32");
  var LE_HEAP_LOAD_F64 = /* @__PURE__ */ __name((byteOffset) => HEAP_DATA_VIEW.getFloat64(byteOffset, true), "LE_HEAP_LOAD_F64");
  var LE_HEAP_LOAD_I16 = /* @__PURE__ */ __name((byteOffset) => HEAP_DATA_VIEW.getInt16(byteOffset, true), "LE_HEAP_LOAD_I16");
  var LE_HEAP_LOAD_I32 = /* @__PURE__ */ __name((byteOffset) => HEAP_DATA_VIEW.getInt32(byteOffset, true), "LE_HEAP_LOAD_I32");
  var LE_HEAP_LOAD_I64 = /* @__PURE__ */ __name((byteOffset) => HEAP_DATA_VIEW.getBigInt64(byteOffset, true), "LE_HEAP_LOAD_I64");
  var LE_HEAP_LOAD_U32 = /* @__PURE__ */ __name((byteOffset) => HEAP_DATA_VIEW.getUint32(byteOffset, true), "LE_HEAP_LOAD_U32");
  var LE_HEAP_STORE_F32 = /* @__PURE__ */ __name((byteOffset, value) => HEAP_DATA_VIEW.setFloat32(byteOffset, value, true), "LE_HEAP_STORE_F32");
  var LE_HEAP_STORE_F64 = /* @__PURE__ */ __name((byteOffset, value) => HEAP_DATA_VIEW.setFloat64(byteOffset, value, true), "LE_HEAP_STORE_F64");
  var LE_HEAP_STORE_I16 = /* @__PURE__ */ __name((byteOffset, value) => HEAP_DATA_VIEW.setInt16(byteOffset, value, true), "LE_HEAP_STORE_I16");
  var LE_HEAP_STORE_I32 = /* @__PURE__ */ __name((byteOffset, value) => HEAP_DATA_VIEW.setInt32(byteOffset, value, true), "LE_HEAP_STORE_I32");
  var LE_HEAP_STORE_I64 = /* @__PURE__ */ __name((byteOffset, value) => HEAP_DATA_VIEW.setBigInt64(byteOffset, value, true), "LE_HEAP_STORE_I64");
  var LE_HEAP_STORE_U32 = /* @__PURE__ */ __name((byteOffset, value) => HEAP_DATA_VIEW.setUint32(byteOffset, value, true), "LE_HEAP_STORE_U32");
  var callRuntimeCallbacks = /* @__PURE__ */ __name((callbacks) => {
    while (callbacks.length > 0) {
      callbacks.shift()(Module);
    }
  }, "callRuntimeCallbacks");
  var onPostRuns = [];
  var addOnPostRun = /* @__PURE__ */ __name((cb) => onPostRuns.push(cb), "addOnPostRun");
  var onPreRuns = [];
  var addOnPreRun = /* @__PURE__ */ __name((cb) => onPreRuns.push(cb), "addOnPreRun");
  var UTF8Decoder = typeof TextDecoder != "undefined" ? new TextDecoder() : void 0;
  var findStringEnd = /* @__PURE__ */ __name((heapOrArray, idx, maxBytesToRead, ignoreNul) => {
    var maxIdx = idx + maxBytesToRead;
    if (ignoreNul) return maxIdx;
    while (heapOrArray[idx] && !(idx >= maxIdx)) ++idx;
    return idx;
  }, "findStringEnd");
  var UTF8ArrayToString = /* @__PURE__ */ __name((heapOrArray, idx = 0, maxBytesToRead, ignoreNul) => {
    var endPtr = findStringEnd(heapOrArray, idx, maxBytesToRead, ignoreNul);
    if (endPtr - idx > 16 && heapOrArray.buffer && UTF8Decoder) {
      return UTF8Decoder.decode(heapOrArray.subarray(idx, endPtr));
    }
    var str = "";
    while (idx < endPtr) {
      var u0 = heapOrArray[idx++];
      if (!(u0 & 128)) {
        str += String.fromCharCode(u0);
        continue;
      }
      var u1 = heapOrArray[idx++] & 63;
      if ((u0 & 224) == 192) {
        str += String.fromCharCode((u0 & 31) << 6 | u1);
        continue;
      }
      var u2 = heapOrArray[idx++] & 63;
      if ((u0 & 240) == 224) {
        u0 = (u0 & 15) << 12 | u1 << 6 | u2;
      } else {
        u0 = (u0 & 7) << 18 | u1 << 12 | u2 << 6 | heapOrArray[idx++] & 63;
      }
      if (u0 < 65536) {
        str += String.fromCharCode(u0);
      } else {
        var ch = u0 - 65536;
        str += String.fromCharCode(55296 | ch >> 10, 56320 | ch & 1023);
      }
    }
    return str;
  }, "UTF8ArrayToString");
  var getDylinkMetadata = /* @__PURE__ */ __name((binary2) => {
    var offset = 0;
    var end = 0;
    function getU8() {
      return binary2[offset++];
    }
    __name(getU8, "getU8");
    function getLEB() {
      var ret = 0;
      var mul = 1;
      while (1) {
        var byte = binary2[offset++];
        ret += (byte & 127) * mul;
        mul *= 128;
        if (!(byte & 128)) break;
      }
      return ret;
    }
    __name(getLEB, "getLEB");
    function getString() {
      var len = getLEB();
      offset += len;
      return UTF8ArrayToString(binary2, offset - len, len);
    }
    __name(getString, "getString");
    function getStringList() {
      var count2 = getLEB();
      var rtn = [];
      while (count2--) rtn.push(getString());
      return rtn;
    }
    __name(getStringList, "getStringList");
    function failIf(condition, message) {
      if (condition) throw new Error(message);
    }
    __name(failIf, "failIf");
    if (binary2 instanceof WebAssembly.Module) {
      var dylinkSection = WebAssembly.Module.customSections(binary2, "dylink.0");
      failIf(dylinkSection.length === 0, "need dylink section");
      binary2 = new Uint8Array(dylinkSection[0]);
      end = binary2.length;
    } else {
      var int32View = new Uint32Array(new Uint8Array(binary2.subarray(0, 24)).buffer);
      var magicNumberFound = int32View[0] == 1836278016 || int32View[0] == 6386541;
      failIf(!magicNumberFound, "need to see wasm magic number");
      failIf(binary2[8] !== 0, "need the dylink section to be first");
      offset = 9;
      var section_size = getLEB();
      end = offset + section_size;
      var name2 = getString();
      failIf(name2 !== "dylink.0");
    }
    var customSection = {
      neededDynlibs: [],
      tlsExports: /* @__PURE__ */ new Set(),
      weakImports: /* @__PURE__ */ new Set(),
      runtimePaths: []
    };
    var WASM_DYLINK_MEM_INFO = 1;
    var WASM_DYLINK_NEEDED = 2;
    var WASM_DYLINK_EXPORT_INFO = 3;
    var WASM_DYLINK_IMPORT_INFO = 4;
    var WASM_DYLINK_RUNTIME_PATH = 5;
    var WASM_SYMBOL_TLS = 256;
    var WASM_SYMBOL_BINDING_MASK = 3;
    var WASM_SYMBOL_BINDING_WEAK = 1;
    while (offset < end) {
      var subsectionType = getU8();
      var subsectionSize = getLEB();
      if (subsectionType === WASM_DYLINK_MEM_INFO) {
        customSection.memorySize = getLEB();
        customSection.memoryAlign = getLEB();
        customSection.tableSize = getLEB();
        customSection.tableAlign = getLEB();
      } else if (subsectionType === WASM_DYLINK_NEEDED) {
        customSection.neededDynlibs = getStringList();
      } else if (subsectionType === WASM_DYLINK_EXPORT_INFO) {
        var count = getLEB();
        while (count--) {
          var symname = getString();
          var flags2 = getLEB();
          if (flags2 & WASM_SYMBOL_TLS) {
            customSection.tlsExports.add(symname);
          }
        }
      } else if (subsectionType === WASM_DYLINK_IMPORT_INFO) {
        var count = getLEB();
        while (count--) {
          var modname = getString();
          var symname = getString();
          var flags2 = getLEB();
          if ((flags2 & WASM_SYMBOL_BINDING_MASK) == WASM_SYMBOL_BINDING_WEAK) {
            customSection.weakImports.add(symname);
          }
        }
      } else if (subsectionType === WASM_DYLINK_RUNTIME_PATH) {
        customSection.runtimePaths = getStringList();
      } else {
        offset += subsectionSize;
      }
    }
    return customSection;
  }, "getDylinkMetadata");
  function getValue(ptr, type = "i8") {
    if (type.endsWith("*")) type = "*";
    switch (type) {
      case "i1":
        return HEAP8[ptr];
      case "i8":
        return HEAP8[ptr];
      case "i16":
        return LE_HEAP_LOAD_I16((ptr >> 1) * 2);
      case "i32":
        return LE_HEAP_LOAD_I32((ptr >> 2) * 4);
      case "i64":
        return LE_HEAP_LOAD_I64((ptr >> 3) * 8);
      case "float":
        return LE_HEAP_LOAD_F32((ptr >> 2) * 4);
      case "double":
        return LE_HEAP_LOAD_F64((ptr >> 3) * 8);
      case "*":
        return LE_HEAP_LOAD_U32((ptr >> 2) * 4);
      default:
        abort(`invalid type for getValue: ${type}`);
    }
  }
  __name(getValue, "getValue");
  var newDSO = /* @__PURE__ */ __name((name2, handle2, syms) => {
    var dso = {
      refcount: Infinity,
      name: name2,
      exports: syms,
      global: true
    };
    LDSO.loadedLibsByName[name2] = dso;
    if (handle2 != void 0) {
      LDSO.loadedLibsByHandle[handle2] = dso;
    }
    return dso;
  }, "newDSO");
  var LDSO = {
    loadedLibsByName: {},
    loadedLibsByHandle: {},
    init() {
      newDSO("__main__", 0, wasmImports);
    }
  };
  var ___heap_base = 82320;
  var alignMemory = /* @__PURE__ */ __name((size, alignment) => Math.ceil(size / alignment) * alignment, "alignMemory");
  var getMemory = /* @__PURE__ */ __name((size) => {
    if (runtimeInitialized) {
      return _calloc(size, 1);
    }
    var ret = ___heap_base;
    var end = ret + alignMemory(size, 16);
    ___heap_base = end;
    GOT["__heap_base"].value = end;
    return ret;
  }, "getMemory");
  var isInternalSym = /* @__PURE__ */ __name((symName) => ["__cpp_exception", "__c_longjmp", "__wasm_apply_data_relocs", "__dso_handle", "__tls_size", "__tls_align", "__set_stack_limits", "_emscripten_tls_init", "__wasm_init_tls", "__wasm_call_ctors", "__start_em_asm", "__stop_em_asm", "__start_em_js", "__stop_em_js"].includes(symName) || symName.startsWith("__em_js__"), "isInternalSym");
  var uleb128EncodeWithLen = /* @__PURE__ */ __name((arr) => {
    const n = arr.length;
    return [n % 128 | 128, n >> 7, ...arr];
  }, "uleb128EncodeWithLen");
  var wasmTypeCodes = {
    "i": 127,
    // i32
    "p": 127,
    // i32
    "j": 126,
    // i64
    "f": 125,
    // f32
    "d": 124,
    // f64
    "e": 111
  };
  var generateTypePack = /* @__PURE__ */ __name((types) => uleb128EncodeWithLen(Array.from(types, (type) => {
    var code = wasmTypeCodes[type];
    return code;
  })), "generateTypePack");
  var convertJsFunctionToWasm = /* @__PURE__ */ __name((func2, sig) => {
    var bytes = Uint8Array.of(
      0,
      97,
      115,
      109,
      // magic ("\0asm")
      1,
      0,
      0,
      0,
      // version: 1
      1,
      ...uleb128EncodeWithLen([
        1,
        // count: 1
        96,
        // param types
        ...generateTypePack(sig.slice(1)),
        // return types (for now only supporting [] if `void` and single [T] otherwise)
        ...generateTypePack(sig[0] === "v" ? "" : sig[0])
      ]),
      // The rest of the module is static
      2,
      7,
      // import section
      // (import "e" "f" (func 0 (type 0)))
      1,
      1,
      101,
      1,
      102,
      0,
      0,
      7,
      5,
      // export section
      // (export "f" (func 0 (type 0)))
      1,
      1,
      102,
      0,
      0
    );
    var module2 = new WebAssembly.Module(bytes);
    var instance2 = new WebAssembly.Instance(module2, {
      "e": {
        "f": func2
      }
    });
    var wrappedFunc = instance2.exports["f"];
    return wrappedFunc;
  }, "convertJsFunctionToWasm");
  var wasmTableMirror = [];
  var wasmTable = new WebAssembly.Table({
    "initial": 31,
    "element": "anyfunc"
  });
  var getWasmTableEntry = /* @__PURE__ */ __name((funcPtr) => {
    var func2 = wasmTableMirror[funcPtr];
    if (!func2) {
      wasmTableMirror[funcPtr] = func2 = wasmTable.get(funcPtr);
    }
    return func2;
  }, "getWasmTableEntry");
  var updateTableMap = /* @__PURE__ */ __name((offset, count) => {
    if (functionsInTableMap) {
      for (var i2 = offset; i2 < offset + count; i2++) {
        var item = getWasmTableEntry(i2);
        if (item) {
          functionsInTableMap.set(item, i2);
        }
      }
    }
  }, "updateTableMap");
  var functionsInTableMap;
  var getFunctionAddress = /* @__PURE__ */ __name((func2) => {
    if (!functionsInTableMap) {
      functionsInTableMap = /* @__PURE__ */ new WeakMap();
      updateTableMap(0, wasmTable.length);
    }
    return functionsInTableMap.get(func2) || 0;
  }, "getFunctionAddress");
  var freeTableIndexes = [];
  var getEmptyTableSlot = /* @__PURE__ */ __name(() => {
    if (freeTableIndexes.length) {
      return freeTableIndexes.pop();
    }
    return wasmTable["grow"](1);
  }, "getEmptyTableSlot");
  var setWasmTableEntry = /* @__PURE__ */ __name((idx, func2) => {
    wasmTable.set(idx, func2);
    wasmTableMirror[idx] = wasmTable.get(idx);
  }, "setWasmTableEntry");
  var addFunction = /* @__PURE__ */ __name((func2, sig) => {
    var rtn = getFunctionAddress(func2);
    if (rtn) {
      return rtn;
    }
    var ret = getEmptyTableSlot();
    try {
      setWasmTableEntry(ret, func2);
    } catch (err2) {
      if (!(err2 instanceof TypeError)) {
        throw err2;
      }
      var wrapped = convertJsFunctionToWasm(func2, sig);
      setWasmTableEntry(ret, wrapped);
    }
    functionsInTableMap.set(func2, ret);
    return ret;
  }, "addFunction");
  var updateGOT = /* @__PURE__ */ __name((exports, replace) => {
    for (var symName in exports) {
      if (isInternalSym(symName)) {
        continue;
      }
      var value = exports[symName];
      GOT[symName] ||= new WebAssembly.Global({
        "value": "i32",
        "mutable": true
      });
      if (replace || GOT[symName].value == 0) {
        if (typeof value == "function") {
          GOT[symName].value = addFunction(value);
        } else if (typeof value == "number") {
          GOT[symName].value = value;
        } else {
          err(`unhandled export type for '${symName}': ${typeof value}`);
        }
      }
    }
  }, "updateGOT");
  var relocateExports = /* @__PURE__ */ __name((exports, memoryBase2, replace) => {
    var relocated = {};
    for (var e in exports) {
      var value = exports[e];
      if (typeof value == "object") {
        value = value.value;
      }
      if (typeof value == "number") {
        value += memoryBase2;
      }
      relocated[e] = value;
    }
    updateGOT(relocated, replace);
    return relocated;
  }, "relocateExports");
  var isSymbolDefined = /* @__PURE__ */ __name((symName) => {
    var existing = wasmImports[symName];
    if (!existing || existing.stub) {
      return false;
    }
    return true;
  }, "isSymbolDefined");
  var dynCall = /* @__PURE__ */ __name((sig, ptr, args2 = [], promising = false) => {
    var func2 = getWasmTableEntry(ptr);
    var rtn = func2(...args2);
    function convert(rtn2) {
      return rtn2;
    }
    __name(convert, "convert");
    return convert(rtn);
  }, "dynCall");
  var stackSave = /* @__PURE__ */ __name(() => _emscripten_stack_get_current(), "stackSave");
  var stackRestore = /* @__PURE__ */ __name((val) => __emscripten_stack_restore(val), "stackRestore");
  var createInvokeFunction = /* @__PURE__ */ __name((sig) => (ptr, ...args2) => {
    var sp = stackSave();
    try {
      return dynCall(sig, ptr, args2);
    } catch (e) {
      stackRestore(sp);
      if (e !== e + 0) throw e;
      _setThrew(1, 0);
      if (sig[0] == "j") return 0n;
    }
  }, "createInvokeFunction");
  var resolveGlobalSymbol = /* @__PURE__ */ __name((symName, direct = false) => {
    var sym;
    if (isSymbolDefined(symName)) {
      sym = wasmImports[symName];
    } else if (symName.startsWith("invoke_")) {
      sym = wasmImports[symName] = createInvokeFunction(symName.split("_")[1]);
    }
    return {
      sym,
      name: symName
    };
  }, "resolveGlobalSymbol");
  var onPostCtors = [];
  var addOnPostCtor = /* @__PURE__ */ __name((cb) => onPostCtors.push(cb), "addOnPostCtor");
  var UTF8ToString = /* @__PURE__ */ __name((ptr, maxBytesToRead, ignoreNul) => ptr ? UTF8ArrayToString(HEAPU8, ptr, maxBytesToRead, ignoreNul) : "", "UTF8ToString");
  var loadWebAssemblyModule = /* @__PURE__ */ __name((binary, flags, libName, localScope, handle) => {
    var metadata = getDylinkMetadata(binary);
    function loadModule() {
      var memAlign = Math.pow(2, metadata.memoryAlign);
      var memoryBase = metadata.memorySize ? alignMemory(getMemory(metadata.memorySize + memAlign), memAlign) : 0;
      var tableBase = metadata.tableSize ? wasmTable.length : 0;
      if (handle) {
        HEAP8[handle + 8] = 1;
        LE_HEAP_STORE_U32((handle + 12 >> 2) * 4, memoryBase);
        LE_HEAP_STORE_I32((handle + 16 >> 2) * 4, metadata.memorySize);
        LE_HEAP_STORE_U32((handle + 20 >> 2) * 4, tableBase);
        LE_HEAP_STORE_I32((handle + 24 >> 2) * 4, metadata.tableSize);
      }
      if (metadata.tableSize) {
        wasmTable.grow(metadata.tableSize);
      }
      var moduleExports;
      function resolveSymbol(sym) {
        var resolved = resolveGlobalSymbol(sym).sym;
        if (!resolved && localScope) {
          resolved = localScope[sym];
        }
        if (!resolved) {
          resolved = moduleExports[sym];
        }
        return resolved;
      }
      __name(resolveSymbol, "resolveSymbol");
      var proxyHandler = {
        get(stubs, prop) {
          switch (prop) {
            case "__memory_base":
              return memoryBase;
            case "__table_base":
              return tableBase;
          }
          if (prop in wasmImports && !wasmImports[prop].stub) {
            var res = wasmImports[prop];
            return res;
          }
          if (!(prop in stubs)) {
            var resolved;
            stubs[prop] = (...args2) => {
              resolved ||= resolveSymbol(prop);
              return resolved(...args2);
            };
          }
          return stubs[prop];
        }
      };
      var proxy = new Proxy({}, proxyHandler);
      currentModuleWeakSymbols = metadata.weakImports;
      var info = {
        "GOT.mem": new Proxy({}, GOTHandler),
        "GOT.func": new Proxy({}, GOTHandler),
        "env": proxy,
        "wasi_snapshot_preview1": proxy
      };
      function postInstantiation(module, instance) {
        updateTableMap(tableBase, metadata.tableSize);
        moduleExports = relocateExports(instance.exports, memoryBase);
        if (!flags.allowUndefined) {
          reportUndefinedSymbols();
        }
        function addEmAsm(addr, body) {
          var args = [];
          var arity = 0;
          for (; arity < 16; arity++) {
            if (body.indexOf("$" + arity) != -1) {
              args.push("$" + arity);
            } else {
              break;
            }
          }
          args = args.join(",");
          var func = `(${args}) => { ${body} };`;
          ASM_CONSTS[start] = eval(func);
        }
        __name(addEmAsm, "addEmAsm");
        if ("__start_em_asm" in moduleExports) {
          var start = moduleExports["__start_em_asm"];
          var stop = moduleExports["__stop_em_asm"];
          while (start < stop) {
            var jsString = UTF8ToString(start);
            addEmAsm(start, jsString);
            start = HEAPU8.indexOf(0, start) + 1;
          }
        }
        function addEmJs(name, cSig, body) {
          var jsArgs = [];
          cSig = cSig.slice(1, -1);
          if (cSig != "void") {
            cSig = cSig.split(",");
            for (var i in cSig) {
              var jsArg = cSig[i].split(" ").pop();
              jsArgs.push(jsArg.replace("*", ""));
            }
          }
          var func = `(${jsArgs}) => ${body};`;
          moduleExports[name] = eval(func);
        }
        __name(addEmJs, "addEmJs");
        for (var name in moduleExports) {
          if (name.startsWith("__em_js__")) {
            var start = moduleExports[name];
            var jsString = UTF8ToString(start);
            var parts = jsString.split("<::>");
            addEmJs(name.replace("__em_js__", ""), parts[0], parts[1]);
            delete moduleExports[name];
          }
        }
        var applyRelocs = moduleExports["__wasm_apply_data_relocs"];
        if (applyRelocs) {
          if (runtimeInitialized) {
            applyRelocs();
          } else {
            __RELOC_FUNCS__.push(applyRelocs);
          }
        }
        var init = moduleExports["__wasm_call_ctors"];
        if (init) {
          if (runtimeInitialized) {
            init();
          } else {
            addOnPostCtor(init);
          }
        }
        return moduleExports;
      }
      __name(postInstantiation, "postInstantiation");
      if (flags.loadAsync) {
        return (async () => {
          var instance2;
          if (binary instanceof WebAssembly.Module) {
            instance2 = new WebAssembly.Instance(binary, info);
          } else {
            ({ module: binary, instance: instance2 } = await WebAssembly.instantiate(binary, info));
          }
          return postInstantiation(binary, instance2);
        })();
      }
      var module = binary instanceof WebAssembly.Module ? binary : new WebAssembly.Module(binary);
      var instance = new WebAssembly.Instance(module, info);
      return postInstantiation(module, instance);
    }
    __name(loadModule, "loadModule");
    flags = {
      ...flags,
      rpath: {
        parentLibPath: libName,
        paths: metadata.runtimePaths
      }
    };
    if (flags.loadAsync) {
      return metadata.neededDynlibs.reduce((chain, dynNeeded) => chain.then(() => loadDynamicLibrary(dynNeeded, flags, localScope)), Promise.resolve()).then(loadModule);
    }
    metadata.neededDynlibs.forEach((needed) => loadDynamicLibrary(needed, flags, localScope));
    return loadModule();
  }, "loadWebAssemblyModule");
  var mergeLibSymbols = /* @__PURE__ */ __name((exports, libName2) => {
    for (var [sym, exp] of Object.entries(exports)) {
      const setImport = /* @__PURE__ */ __name((target) => {
        if (!isSymbolDefined(target)) {
          wasmImports[target] = exp;
        }
      }, "setImport");
      setImport(sym);
      const main_alias = "__main_argc_argv";
      if (sym == "main") {
        setImport(main_alias);
      }
      if (sym == main_alias) {
        setImport("main");
      }
    }
  }, "mergeLibSymbols");
  var asyncLoad = /* @__PURE__ */ __name(async (url) => {
    var arrayBuffer = await readAsync(url);
    return new Uint8Array(arrayBuffer);
  }, "asyncLoad");
  function loadDynamicLibrary(libName2, flags2 = {
    global: true,
    nodelete: true
  }, localScope2, handle2) {
    var dso = LDSO.loadedLibsByName[libName2];
    if (dso) {
      if (!flags2.global) {
        if (localScope2) {
          Object.assign(localScope2, dso.exports);
        }
      } else if (!dso.global) {
        dso.global = true;
        mergeLibSymbols(dso.exports, libName2);
      }
      if (flags2.nodelete && dso.refcount !== Infinity) {
        dso.refcount = Infinity;
      }
      dso.refcount++;
      if (handle2) {
        LDSO.loadedLibsByHandle[handle2] = dso;
      }
      return flags2.loadAsync ? Promise.resolve(true) : true;
    }
    dso = newDSO(libName2, handle2, "loading");
    dso.refcount = flags2.nodelete ? Infinity : 1;
    dso.global = flags2.global;
    function loadLibData() {
      if (handle2) {
        var data = LE_HEAP_LOAD_U32((handle2 + 28 >> 2) * 4);
        var dataSize = LE_HEAP_LOAD_U32((handle2 + 32 >> 2) * 4);
        if (data && dataSize) {
          var libData = HEAP8.slice(data, data + dataSize);
          return flags2.loadAsync ? Promise.resolve(libData) : libData;
        }
      }
      var libFile = locateFile(libName2);
      if (flags2.loadAsync) {
        return asyncLoad(libFile);
      }
      if (!readBinary) {
        throw new Error(`${libFile}: file not found, and synchronous loading of external files is not available`);
      }
      return readBinary(libFile);
    }
    __name(loadLibData, "loadLibData");
    function getExports() {
      if (flags2.loadAsync) {
        return loadLibData().then((libData) => loadWebAssemblyModule(libData, flags2, libName2, localScope2, handle2));
      }
      return loadWebAssemblyModule(loadLibData(), flags2, libName2, localScope2, handle2);
    }
    __name(getExports, "getExports");
    function moduleLoaded(exports) {
      if (dso.global) {
        mergeLibSymbols(exports, libName2);
      } else if (localScope2) {
        Object.assign(localScope2, exports);
      }
      dso.exports = exports;
    }
    __name(moduleLoaded, "moduleLoaded");
    if (flags2.loadAsync) {
      return getExports().then((exports) => {
        moduleLoaded(exports);
        return true;
      });
    }
    moduleLoaded(getExports());
    return true;
  }
  __name(loadDynamicLibrary, "loadDynamicLibrary");
  var reportUndefinedSymbols = /* @__PURE__ */ __name(() => {
    for (var [symName, entry] of Object.entries(GOT)) {
      if (entry.value == 0) {
        var value = resolveGlobalSymbol(symName, true).sym;
        if (!value && !entry.required) {
          continue;
        }
        if (typeof value == "function") {
          entry.value = addFunction(value, value.sig);
        } else if (typeof value == "number") {
          entry.value = value;
        } else {
          throw new Error(`bad export type for '${symName}': ${typeof value}`);
        }
      }
    }
  }, "reportUndefinedSymbols");
  var runDependencies = 0;
  var dependenciesFulfilled = null;
  var removeRunDependency = /* @__PURE__ */ __name((id) => {
    runDependencies--;
    Module["monitorRunDependencies"]?.(runDependencies);
    if (runDependencies == 0) {
      if (dependenciesFulfilled) {
        var callback = dependenciesFulfilled;
        dependenciesFulfilled = null;
        callback();
      }
    }
  }, "removeRunDependency");
  var addRunDependency = /* @__PURE__ */ __name((id) => {
    runDependencies++;
    Module["monitorRunDependencies"]?.(runDependencies);
  }, "addRunDependency");
  var loadDylibs = /* @__PURE__ */ __name(async () => {
    if (!dynamicLibraries.length) {
      reportUndefinedSymbols();
      return;
    }
    addRunDependency("loadDylibs");
    for (var lib of dynamicLibraries) {
      await loadDynamicLibrary(lib, {
        loadAsync: true,
        global: true,
        nodelete: true,
        allowUndefined: true
      });
    }
    reportUndefinedSymbols();
    removeRunDependency("loadDylibs");
  }, "loadDylibs");
  var noExitRuntime = true;
  function setValue(ptr, value, type = "i8") {
    if (type.endsWith("*")) type = "*";
    switch (type) {
      case "i1":
        HEAP8[ptr] = value;
        break;
      case "i8":
        HEAP8[ptr] = value;
        break;
      case "i16":
        LE_HEAP_STORE_I16((ptr >> 1) * 2, value);
        break;
      case "i32":
        LE_HEAP_STORE_I32((ptr >> 2) * 4, value);
        break;
      case "i64":
        LE_HEAP_STORE_I64((ptr >> 3) * 8, BigInt(value));
        break;
      case "float":
        LE_HEAP_STORE_F32((ptr >> 2) * 4, value);
        break;
      case "double":
        LE_HEAP_STORE_F64((ptr >> 3) * 8, value);
        break;
      case "*":
        LE_HEAP_STORE_U32((ptr >> 2) * 4, value);
        break;
      default:
        abort(`invalid type for setValue: ${type}`);
    }
  }
  __name(setValue, "setValue");
  var ___memory_base = new WebAssembly.Global({
    "value": "i32",
    "mutable": false
  }, 1024);
  var ___stack_high = 82320;
  var ___stack_low = 16784;
  var ___stack_pointer = new WebAssembly.Global({
    "value": "i32",
    "mutable": true
  }, 82320);
  var ___table_base = new WebAssembly.Global({
    "value": "i32",
    "mutable": false
  }, 1);
  var __abort_js = /* @__PURE__ */ __name(() => abort(""), "__abort_js");
  __abort_js.sig = "v";
  var getHeapMax = /* @__PURE__ */ __name(() => (
    // Stay one Wasm page short of 4GB: while e.g. Chrome is able to allocate
    // full 4GB Wasm memories, the size will wrap back to 0 bytes in Wasm side
    // for any code that deals with heap sizes, which would require special
    // casing all heap size related code to treat 0 specially.
    2147483648
  ), "getHeapMax");
  var growMemory = /* @__PURE__ */ __name((size) => {
    var oldHeapSize = wasmMemory.buffer.byteLength;
    var pages = (size - oldHeapSize + 65535) / 65536 | 0;
    try {
      wasmMemory.grow(pages);
      updateMemoryViews();
      return 1;
    } catch (e) {
    }
  }, "growMemory");
  var _emscripten_resize_heap = /* @__PURE__ */ __name((requestedSize) => {
    var oldSize = HEAPU8.length;
    requestedSize >>>= 0;
    var maxHeapSize = getHeapMax();
    if (requestedSize > maxHeapSize) {
      return false;
    }
    for (var cutDown = 1; cutDown <= 4; cutDown *= 2) {
      var overGrownHeapSize = oldSize * (1 + 0.2 / cutDown);
      overGrownHeapSize = Math.min(overGrownHeapSize, requestedSize + 100663296);
      var newSize = Math.min(maxHeapSize, alignMemory(Math.max(requestedSize, overGrownHeapSize), 65536));
      var replacement = growMemory(newSize);
      if (replacement) {
        return true;
      }
    }
    return false;
  }, "_emscripten_resize_heap");
  _emscripten_resize_heap.sig = "ip";
  var _fd_close = /* @__PURE__ */ __name((fd) => 52, "_fd_close");
  _fd_close.sig = "ii";
  var INT53_MAX = 9007199254740992;
  var INT53_MIN = -9007199254740992;
  var bigintToI53Checked = /* @__PURE__ */ __name((num) => num < INT53_MIN || num > INT53_MAX ? NaN : Number(num), "bigintToI53Checked");
  function _fd_seek(fd, offset, whence, newOffset) {
    offset = bigintToI53Checked(offset);
    return 70;
  }
  __name(_fd_seek, "_fd_seek");
  _fd_seek.sig = "iijip";
  var printCharBuffers = [null, [], []];
  var printChar = /* @__PURE__ */ __name((stream, curr) => {
    var buffer = printCharBuffers[stream];
    if (curr === 0 || curr === 10) {
      (stream === 1 ? out : err)(UTF8ArrayToString(buffer));
      buffer.length = 0;
    } else {
      buffer.push(curr);
    }
  }, "printChar");
  var _fd_write = /* @__PURE__ */ __name((fd, iov, iovcnt, pnum) => {
    var num = 0;
    for (var i2 = 0; i2 < iovcnt; i2++) {
      var ptr = LE_HEAP_LOAD_U32((iov >> 2) * 4);
      var len = LE_HEAP_LOAD_U32((iov + 4 >> 2) * 4);
      iov += 8;
      for (var j = 0; j < len; j++) {
        printChar(fd, HEAPU8[ptr + j]);
      }
      num += len;
    }
    LE_HEAP_STORE_U32((pnum >> 2) * 4, num);
    return 0;
  }, "_fd_write");
  _fd_write.sig = "iippp";
  function _tree_sitter_log_callback(isLexMessage, messageAddress) {
    if (Module.currentLogCallback) {
      const message = UTF8ToString(messageAddress);
      Module.currentLogCallback(message, isLexMessage !== 0);
    }
  }
  __name(_tree_sitter_log_callback, "_tree_sitter_log_callback");
  function _tree_sitter_parse_callback(inputBufferAddress, index, row, column, lengthAddress) {
    const INPUT_BUFFER_SIZE = 10 * 1024;
    const string = Module.currentParseCallback(index, {
      row,
      column
    });
    if (typeof string === "string") {
      setValue(lengthAddress, string.length, "i32");
      stringToUTF16(string, inputBufferAddress, INPUT_BUFFER_SIZE);
    } else {
      setValue(lengthAddress, 0, "i32");
    }
  }
  __name(_tree_sitter_parse_callback, "_tree_sitter_parse_callback");
  function _tree_sitter_progress_callback(currentOffset, hasError) {
    if (Module.currentProgressCallback) {
      return Module.currentProgressCallback({
        currentOffset,
        hasError
      });
    }
    return false;
  }
  __name(_tree_sitter_progress_callback, "_tree_sitter_progress_callback");
  function _tree_sitter_query_progress_callback(currentOffset) {
    if (Module.currentQueryProgressCallback) {
      return Module.currentQueryProgressCallback({
        currentOffset
      });
    }
    return false;
  }
  __name(_tree_sitter_query_progress_callback, "_tree_sitter_query_progress_callback");
  var runtimeKeepaliveCounter = 0;
  var keepRuntimeAlive = /* @__PURE__ */ __name(() => noExitRuntime || runtimeKeepaliveCounter > 0, "keepRuntimeAlive");
  var _proc_exit = /* @__PURE__ */ __name((code) => {
    EXITSTATUS = code;
    if (!keepRuntimeAlive()) {
      Module["onExit"]?.(code);
      ABORT = true;
    }
    quit_(code, new ExitStatus(code));
  }, "_proc_exit");
  _proc_exit.sig = "vi";
  var exitJS = /* @__PURE__ */ __name((status, implicit) => {
    EXITSTATUS = status;
    _proc_exit(status);
  }, "exitJS");
  var handleException = /* @__PURE__ */ __name((e) => {
    if (e instanceof ExitStatus || e == "unwind") {
      return EXITSTATUS;
    }
    quit_(1, e);
  }, "handleException");
  var lengthBytesUTF8 = /* @__PURE__ */ __name((str) => {
    var len = 0;
    for (var i2 = 0; i2 < str.length; ++i2) {
      var c = str.charCodeAt(i2);
      if (c <= 127) {
        len++;
      } else if (c <= 2047) {
        len += 2;
      } else if (c >= 55296 && c <= 57343) {
        len += 4;
        ++i2;
      } else {
        len += 3;
      }
    }
    return len;
  }, "lengthBytesUTF8");
  var stringToUTF8Array = /* @__PURE__ */ __name((str, heap, outIdx, maxBytesToWrite) => {
    if (!(maxBytesToWrite > 0)) return 0;
    var startIdx = outIdx;
    var endIdx = outIdx + maxBytesToWrite - 1;
    for (var i2 = 0; i2 < str.length; ++i2) {
      var u = str.codePointAt(i2);
      if (u <= 127) {
        if (outIdx >= endIdx) break;
        heap[outIdx++] = u;
      } else if (u <= 2047) {
        if (outIdx + 1 >= endIdx) break;
        heap[outIdx++] = 192 | u >> 6;
        heap[outIdx++] = 128 | u & 63;
      } else if (u <= 65535) {
        if (outIdx + 2 >= endIdx) break;
        heap[outIdx++] = 224 | u >> 12;
        heap[outIdx++] = 128 | u >> 6 & 63;
        heap[outIdx++] = 128 | u & 63;
      } else {
        if (outIdx + 3 >= endIdx) break;
        heap[outIdx++] = 240 | u >> 18;
        heap[outIdx++] = 128 | u >> 12 & 63;
        heap[outIdx++] = 128 | u >> 6 & 63;
        heap[outIdx++] = 128 | u & 63;
        i2++;
      }
    }
    heap[outIdx] = 0;
    return outIdx - startIdx;
  }, "stringToUTF8Array");
  var stringToUTF8 = /* @__PURE__ */ __name((str, outPtr, maxBytesToWrite) => stringToUTF8Array(str, HEAPU8, outPtr, maxBytesToWrite), "stringToUTF8");
  var stackAlloc = /* @__PURE__ */ __name((sz) => __emscripten_stack_alloc(sz), "stackAlloc");
  var stringToUTF8OnStack = /* @__PURE__ */ __name((str) => {
    var size = lengthBytesUTF8(str) + 1;
    var ret = stackAlloc(size);
    stringToUTF8(str, ret, size);
    return ret;
  }, "stringToUTF8OnStack");
  var AsciiToString = /* @__PURE__ */ __name((ptr) => {
    var str = "";
    while (1) {
      var ch = HEAPU8[ptr++];
      if (!ch) return str;
      str += String.fromCharCode(ch);
    }
  }, "AsciiToString");
  var stringToUTF16 = /* @__PURE__ */ __name((str, outPtr, maxBytesToWrite) => {
    maxBytesToWrite ??= 2147483647;
    if (maxBytesToWrite < 2) return 0;
    maxBytesToWrite -= 2;
    var startPtr = outPtr;
    var numCharsToWrite = maxBytesToWrite < str.length * 2 ? maxBytesToWrite / 2 : str.length;
    for (var i2 = 0; i2 < numCharsToWrite; ++i2) {
      var codeUnit = str.charCodeAt(i2);
      LE_HEAP_STORE_I16((outPtr >> 1) * 2, codeUnit);
      outPtr += 2;
    }
    LE_HEAP_STORE_I16((outPtr >> 1) * 2, 0);
    return outPtr - startPtr;
  }, "stringToUTF16");
  LE_ATOMICS_NATIVE_BYTE_ORDER = new Int8Array(new Int16Array([1]).buffer)[0] === 1 ? [
    /* little endian */
    ((x) => x),
    ((x) => x),
    void 0,
    ((x) => x)
  ] : [
    /* big endian */
    ((x) => x),
    ((x) => ((x & 65280) << 8 | (x & 255) << 24) >> 16),
    void 0,
    ((x) => x >> 24 & 255 | x >> 8 & 65280 | (x & 65280) << 8 | (x & 255) << 24)
  ];
  function LE_HEAP_UPDATE() {
    HEAPU16.unsigned = ((x) => x & 65535);
    HEAPU32.unsigned = ((x) => x >>> 0);
  }
  __name(LE_HEAP_UPDATE, "LE_HEAP_UPDATE");
  {
    initMemory();
    if (Module["noExitRuntime"]) noExitRuntime = Module["noExitRuntime"];
    if (Module["print"]) out = Module["print"];
    if (Module["printErr"]) err = Module["printErr"];
    if (Module["dynamicLibraries"]) dynamicLibraries = Module["dynamicLibraries"];
    if (Module["wasmBinary"]) wasmBinary = Module["wasmBinary"];
    if (Module["arguments"]) arguments_ = Module["arguments"];
    if (Module["thisProgram"]) thisProgram = Module["thisProgram"];
    if (Module["preInit"]) {
      if (typeof Module["preInit"] == "function") Module["preInit"] = [Module["preInit"]];
      while (Module["preInit"].length > 0) {
        Module["preInit"].shift()();
      }
    }
  }
  Module["setValue"] = setValue;
  Module["getValue"] = getValue;
  Module["UTF8ToString"] = UTF8ToString;
  Module["stringToUTF8"] = stringToUTF8;
  Module["lengthBytesUTF8"] = lengthBytesUTF8;
  Module["AsciiToString"] = AsciiToString;
  Module["stringToUTF16"] = stringToUTF16;
  Module["loadWebAssemblyModule"] = loadWebAssemblyModule;
  Module["LE_HEAP_STORE_I64"] = LE_HEAP_STORE_I64;
  var ASM_CONSTS = {};
  var _malloc, _calloc, _realloc, _free, _ts_range_edit, _memcmp, _ts_language_symbol_count, _ts_language_state_count, _ts_language_abi_version, _ts_language_name, _ts_language_field_count, _ts_language_next_state, _ts_language_symbol_name, _ts_language_symbol_for_name, _strncmp, _strlen, _ts_language_symbol_type, _ts_language_field_name_for_id, _ts_lookahead_iterator_new, _ts_lookahead_iterator_delete, _ts_lookahead_iterator_reset_state, _ts_lookahead_iterator_reset, _ts_lookahead_iterator_next, _ts_lookahead_iterator_current_symbol, _ts_point_edit, _ts_parser_delete, _ts_parser_reset, _ts_parser_set_language, _ts_parser_set_included_ranges, _ts_query_new, _ts_query_delete, _iswspace, _iswalnum, _ts_query_copy, _ts_query_pattern_count, _ts_query_capture_count, _ts_query_string_count, _ts_query_capture_name_for_id, _ts_query_capture_quantifier_for_id, _ts_query_string_value_for_id, _ts_query_predicates_for_pattern, _ts_query_start_byte_for_pattern, _ts_query_end_byte_for_pattern, _ts_query_is_pattern_rooted, _ts_query_is_pattern_non_local, _ts_query_is_pattern_guaranteed_at_step, _ts_query_disable_capture, _ts_query_disable_pattern, _ts_tree_copy, _ts_tree_delete, _ts_init, _ts_parser_new_wasm, _ts_parser_enable_logger_wasm, _ts_parser_parse_wasm, _ts_parser_included_ranges_wasm, _ts_language_type_is_named_wasm, _ts_language_type_is_visible_wasm, _ts_language_metadata_wasm, _ts_language_supertypes_wasm, _ts_language_subtypes_wasm, _ts_tree_root_node_wasm, _ts_tree_root_node_with_offset_wasm, _ts_tree_edit_wasm, _ts_tree_included_ranges_wasm, _ts_tree_get_changed_ranges_wasm, _ts_tree_cursor_new_wasm, _ts_tree_cursor_copy_wasm, _ts_tree_cursor_delete_wasm, _ts_tree_cursor_reset_wasm, _ts_tree_cursor_reset_to_wasm, _ts_tree_cursor_goto_first_child_wasm, _ts_tree_cursor_goto_last_child_wasm, _ts_tree_cursor_goto_first_child_for_index_wasm, _ts_tree_cursor_goto_first_child_for_position_wasm, _ts_tree_cursor_goto_next_sibling_wasm, _ts_tree_cursor_goto_previous_sibling_wasm, _ts_tree_cursor_goto_descendant_wasm, _ts_tree_cursor_goto_parent_wasm, _ts_tree_cursor_current_node_type_id_wasm, _ts_tree_cursor_current_node_state_id_wasm, _ts_tree_cursor_current_node_is_named_wasm, _ts_tree_cursor_current_node_is_missing_wasm, _ts_tree_cursor_current_node_id_wasm, _ts_tree_cursor_start_position_wasm, _ts_tree_cursor_end_position_wasm, _ts_tree_cursor_start_index_wasm, _ts_tree_cursor_end_index_wasm, _ts_tree_cursor_current_field_id_wasm, _ts_tree_cursor_current_depth_wasm, _ts_tree_cursor_current_descendant_index_wasm, _ts_tree_cursor_current_node_wasm, _ts_node_symbol_wasm, _ts_node_field_name_for_child_wasm, _ts_node_field_name_for_named_child_wasm, _ts_node_children_by_field_id_wasm, _ts_node_first_child_for_byte_wasm, _ts_node_first_named_child_for_byte_wasm, _ts_node_grammar_symbol_wasm, _ts_node_child_count_wasm, _ts_node_named_child_count_wasm, _ts_node_child_wasm, _ts_node_named_child_wasm, _ts_node_child_by_field_id_wasm, _ts_node_next_sibling_wasm, _ts_node_prev_sibling_wasm, _ts_node_next_named_sibling_wasm, _ts_node_prev_named_sibling_wasm, _ts_node_descendant_count_wasm, _ts_node_parent_wasm, _ts_node_child_with_descendant_wasm, _ts_node_descendant_for_index_wasm, _ts_node_named_descendant_for_index_wasm, _ts_node_descendant_for_position_wasm, _ts_node_named_descendant_for_position_wasm, _ts_node_start_point_wasm, _ts_node_end_point_wasm, _ts_node_start_index_wasm, _ts_node_end_index_wasm, _ts_node_to_string_wasm, _ts_node_children_wasm, _ts_node_named_children_wasm, _ts_node_descendants_of_type_wasm, _ts_node_is_named_wasm, _ts_node_has_changes_wasm, _ts_node_has_error_wasm, _ts_node_is_error_wasm, _ts_node_is_missing_wasm, _ts_node_is_extra_wasm, _ts_node_parse_state_wasm, _ts_node_next_parse_state_wasm, _ts_query_matches_wasm, _ts_query_captures_wasm, _memset, _memcpy, _memmove, _iswalpha, _iswblank, _iswdigit, _iswlower, _iswpunct, _iswupper, _iswxdigit, _memchr, _strcmp, _strncat, _strncpy, _towlower, _towupper, _setThrew, __emscripten_stack_restore, __emscripten_stack_alloc, _emscripten_stack_get_current, ___wasm_apply_data_relocs;
  function assignWasmExports(wasmExports2) {
    Module["_malloc"] = _malloc = wasmExports2["malloc"];
    Module["_calloc"] = _calloc = wasmExports2["calloc"];
    Module["_realloc"] = _realloc = wasmExports2["realloc"];
    Module["_free"] = _free = wasmExports2["free"];
    Module["_ts_range_edit"] = _ts_range_edit = wasmExports2["ts_range_edit"];
    Module["_memcmp"] = _memcmp = wasmExports2["memcmp"];
    Module["_ts_language_symbol_count"] = _ts_language_symbol_count = wasmExports2["ts_language_symbol_count"];
    Module["_ts_language_state_count"] = _ts_language_state_count = wasmExports2["ts_language_state_count"];
    Module["_ts_language_abi_version"] = _ts_language_abi_version = wasmExports2["ts_language_abi_version"];
    Module["_ts_language_name"] = _ts_language_name = wasmExports2["ts_language_name"];
    Module["_ts_language_field_count"] = _ts_language_field_count = wasmExports2["ts_language_field_count"];
    Module["_ts_language_next_state"] = _ts_language_next_state = wasmExports2["ts_language_next_state"];
    Module["_ts_language_symbol_name"] = _ts_language_symbol_name = wasmExports2["ts_language_symbol_name"];
    Module["_ts_language_symbol_for_name"] = _ts_language_symbol_for_name = wasmExports2["ts_language_symbol_for_name"];
    Module["_strncmp"] = _strncmp = wasmExports2["strncmp"];
    Module["_strlen"] = _strlen = wasmExports2["strlen"];
    Module["_ts_language_symbol_type"] = _ts_language_symbol_type = wasmExports2["ts_language_symbol_type"];
    Module["_ts_language_field_name_for_id"] = _ts_language_field_name_for_id = wasmExports2["ts_language_field_name_for_id"];
    Module["_ts_lookahead_iterator_new"] = _ts_lookahead_iterator_new = wasmExports2["ts_lookahead_iterator_new"];
    Module["_ts_lookahead_iterator_delete"] = _ts_lookahead_iterator_delete = wasmExports2["ts_lookahead_iterator_delete"];
    Module["_ts_lookahead_iterator_reset_state"] = _ts_lookahead_iterator_reset_state = wasmExports2["ts_lookahead_iterator_reset_state"];
    Module["_ts_lookahead_iterator_reset"] = _ts_lookahead_iterator_reset = wasmExports2["ts_lookahead_iterator_reset"];
    Module["_ts_lookahead_iterator_next"] = _ts_lookahead_iterator_next = wasmExports2["ts_lookahead_iterator_next"];
    Module["_ts_lookahead_iterator_current_symbol"] = _ts_lookahead_iterator_current_symbol = wasmExports2["ts_lookahead_iterator_current_symbol"];
    Module["_ts_point_edit"] = _ts_point_edit = wasmExports2["ts_point_edit"];
    Module["_ts_parser_delete"] = _ts_parser_delete = wasmExports2["ts_parser_delete"];
    Module["_ts_parser_reset"] = _ts_parser_reset = wasmExports2["ts_parser_reset"];
    Module["_ts_parser_set_language"] = _ts_parser_set_language = wasmExports2["ts_parser_set_language"];
    Module["_ts_parser_set_included_ranges"] = _ts_parser_set_included_ranges = wasmExports2["ts_parser_set_included_ranges"];
    Module["_ts_query_new"] = _ts_query_new = wasmExports2["ts_query_new"];
    Module["_ts_query_delete"] = _ts_query_delete = wasmExports2["ts_query_delete"];
    Module["_iswspace"] = _iswspace = wasmExports2["iswspace"];
    Module["_iswalnum"] = _iswalnum = wasmExports2["iswalnum"];
    Module["_ts_query_copy"] = _ts_query_copy = wasmExports2["ts_query_copy"];
    Module["_ts_query_pattern_count"] = _ts_query_pattern_count = wasmExports2["ts_query_pattern_count"];
    Module["_ts_query_capture_count"] = _ts_query_capture_count = wasmExports2["ts_query_capture_count"];
    Module["_ts_query_string_count"] = _ts_query_string_count = wasmExports2["ts_query_string_count"];
    Module["_ts_query_capture_name_for_id"] = _ts_query_capture_name_for_id = wasmExports2["ts_query_capture_name_for_id"];
    Module["_ts_query_capture_quantifier_for_id"] = _ts_query_capture_quantifier_for_id = wasmExports2["ts_query_capture_quantifier_for_id"];
    Module["_ts_query_string_value_for_id"] = _ts_query_string_value_for_id = wasmExports2["ts_query_string_value_for_id"];
    Module["_ts_query_predicates_for_pattern"] = _ts_query_predicates_for_pattern = wasmExports2["ts_query_predicates_for_pattern"];
    Module["_ts_query_start_byte_for_pattern"] = _ts_query_start_byte_for_pattern = wasmExports2["ts_query_start_byte_for_pattern"];
    Module["_ts_query_end_byte_for_pattern"] = _ts_query_end_byte_for_pattern = wasmExports2["ts_query_end_byte_for_pattern"];
    Module["_ts_query_is_pattern_rooted"] = _ts_query_is_pattern_rooted = wasmExports2["ts_query_is_pattern_rooted"];
    Module["_ts_query_is_pattern_non_local"] = _ts_query_is_pattern_non_local = wasmExports2["ts_query_is_pattern_non_local"];
    Module["_ts_query_is_pattern_guaranteed_at_step"] = _ts_query_is_pattern_guaranteed_at_step = wasmExports2["ts_query_is_pattern_guaranteed_at_step"];
    Module["_ts_query_disable_capture"] = _ts_query_disable_capture = wasmExports2["ts_query_disable_capture"];
    Module["_ts_query_disable_pattern"] = _ts_query_disable_pattern = wasmExports2["ts_query_disable_pattern"];
    Module["_ts_tree_copy"] = _ts_tree_copy = wasmExports2["ts_tree_copy"];
    Module["_ts_tree_delete"] = _ts_tree_delete = wasmExports2["ts_tree_delete"];
    Module["_ts_init"] = _ts_init = wasmExports2["ts_init"];
    Module["_ts_parser_new_wasm"] = _ts_parser_new_wasm = wasmExports2["ts_parser_new_wasm"];
    Module["_ts_parser_enable_logger_wasm"] = _ts_parser_enable_logger_wasm = wasmExports2["ts_parser_enable_logger_wasm"];
    Module["_ts_parser_parse_wasm"] = _ts_parser_parse_wasm = wasmExports2["ts_parser_parse_wasm"];
    Module["_ts_parser_included_ranges_wasm"] = _ts_parser_included_ranges_wasm = wasmExports2["ts_parser_included_ranges_wasm"];
    Module["_ts_language_type_is_named_wasm"] = _ts_language_type_is_named_wasm = wasmExports2["ts_language_type_is_named_wasm"];
    Module["_ts_language_type_is_visible_wasm"] = _ts_language_type_is_visible_wasm = wasmExports2["ts_language_type_is_visible_wasm"];
    Module["_ts_language_metadata_wasm"] = _ts_language_metadata_wasm = wasmExports2["ts_language_metadata_wasm"];
    Module["_ts_language_supertypes_wasm"] = _ts_language_supertypes_wasm = wasmExports2["ts_language_supertypes_wasm"];
    Module["_ts_language_subtypes_wasm"] = _ts_language_subtypes_wasm = wasmExports2["ts_language_subtypes_wasm"];
    Module["_ts_tree_root_node_wasm"] = _ts_tree_root_node_wasm = wasmExports2["ts_tree_root_node_wasm"];
    Module["_ts_tree_root_node_with_offset_wasm"] = _ts_tree_root_node_with_offset_wasm = wasmExports2["ts_tree_root_node_with_offset_wasm"];
    Module["_ts_tree_edit_wasm"] = _ts_tree_edit_wasm = wasmExports2["ts_tree_edit_wasm"];
    Module["_ts_tree_included_ranges_wasm"] = _ts_tree_included_ranges_wasm = wasmExports2["ts_tree_included_ranges_wasm"];
    Module["_ts_tree_get_changed_ranges_wasm"] = _ts_tree_get_changed_ranges_wasm = wasmExports2["ts_tree_get_changed_ranges_wasm"];
    Module["_ts_tree_cursor_new_wasm"] = _ts_tree_cursor_new_wasm = wasmExports2["ts_tree_cursor_new_wasm"];
    Module["_ts_tree_cursor_copy_wasm"] = _ts_tree_cursor_copy_wasm = wasmExports2["ts_tree_cursor_copy_wasm"];
    Module["_ts_tree_cursor_delete_wasm"] = _ts_tree_cursor_delete_wasm = wasmExports2["ts_tree_cursor_delete_wasm"];
    Module["_ts_tree_cursor_reset_wasm"] = _ts_tree_cursor_reset_wasm = wasmExports2["ts_tree_cursor_reset_wasm"];
    Module["_ts_tree_cursor_reset_to_wasm"] = _ts_tree_cursor_reset_to_wasm = wasmExports2["ts_tree_cursor_reset_to_wasm"];
    Module["_ts_tree_cursor_goto_first_child_wasm"] = _ts_tree_cursor_goto_first_child_wasm = wasmExports2["ts_tree_cursor_goto_first_child_wasm"];
    Module["_ts_tree_cursor_goto_last_child_wasm"] = _ts_tree_cursor_goto_last_child_wasm = wasmExports2["ts_tree_cursor_goto_last_child_wasm"];
    Module["_ts_tree_cursor_goto_first_child_for_index_wasm"] = _ts_tree_cursor_goto_first_child_for_index_wasm = wasmExports2["ts_tree_cursor_goto_first_child_for_index_wasm"];
    Module["_ts_tree_cursor_goto_first_child_for_position_wasm"] = _ts_tree_cursor_goto_first_child_for_position_wasm = wasmExports2["ts_tree_cursor_goto_first_child_for_position_wasm"];
    Module["_ts_tree_cursor_goto_next_sibling_wasm"] = _ts_tree_cursor_goto_next_sibling_wasm = wasmExports2["ts_tree_cursor_goto_next_sibling_wasm"];
    Module["_ts_tree_cursor_goto_previous_sibling_wasm"] = _ts_tree_cursor_goto_previous_sibling_wasm = wasmExports2["ts_tree_cursor_goto_previous_sibling_wasm"];
    Module["_ts_tree_cursor_goto_descendant_wasm"] = _ts_tree_cursor_goto_descendant_wasm = wasmExports2["ts_tree_cursor_goto_descendant_wasm"];
    Module["_ts_tree_cursor_goto_parent_wasm"] = _ts_tree_cursor_goto_parent_wasm = wasmExports2["ts_tree_cursor_goto_parent_wasm"];
    Module["_ts_tree_cursor_current_node_type_id_wasm"] = _ts_tree_cursor_current_node_type_id_wasm = wasmExports2["ts_tree_cursor_current_node_type_id_wasm"];
    Module["_ts_tree_cursor_current_node_state_id_wasm"] = _ts_tree_cursor_current_node_state_id_wasm = wasmExports2["ts_tree_cursor_current_node_state_id_wasm"];
    Module["_ts_tree_cursor_current_node_is_named_wasm"] = _ts_tree_cursor_current_node_is_named_wasm = wasmExports2["ts_tree_cursor_current_node_is_named_wasm"];
    Module["_ts_tree_cursor_current_node_is_missing_wasm"] = _ts_tree_cursor_current_node_is_missing_wasm = wasmExports2["ts_tree_cursor_current_node_is_missing_wasm"];
    Module["_ts_tree_cursor_current_node_id_wasm"] = _ts_tree_cursor_current_node_id_wasm = wasmExports2["ts_tree_cursor_current_node_id_wasm"];
    Module["_ts_tree_cursor_start_position_wasm"] = _ts_tree_cursor_start_position_wasm = wasmExports2["ts_tree_cursor_start_position_wasm"];
    Module["_ts_tree_cursor_end_position_wasm"] = _ts_tree_cursor_end_position_wasm = wasmExports2["ts_tree_cursor_end_position_wasm"];
    Module["_ts_tree_cursor_start_index_wasm"] = _ts_tree_cursor_start_index_wasm = wasmExports2["ts_tree_cursor_start_index_wasm"];
    Module["_ts_tree_cursor_end_index_wasm"] = _ts_tree_cursor_end_index_wasm = wasmExports2["ts_tree_cursor_end_index_wasm"];
    Module["_ts_tree_cursor_current_field_id_wasm"] = _ts_tree_cursor_current_field_id_wasm = wasmExports2["ts_tree_cursor_current_field_id_wasm"];
    Module["_ts_tree_cursor_current_depth_wasm"] = _ts_tree_cursor_current_depth_wasm = wasmExports2["ts_tree_cursor_current_depth_wasm"];
    Module["_ts_tree_cursor_current_descendant_index_wasm"] = _ts_tree_cursor_current_descendant_index_wasm = wasmExports2["ts_tree_cursor_current_descendant_index_wasm"];
    Module["_ts_tree_cursor_current_node_wasm"] = _ts_tree_cursor_current_node_wasm = wasmExports2["ts_tree_cursor_current_node_wasm"];
    Module["_ts_node_symbol_wasm"] = _ts_node_symbol_wasm = wasmExports2["ts_node_symbol_wasm"];
    Module["_ts_node_field_name_for_child_wasm"] = _ts_node_field_name_for_child_wasm = wasmExports2["ts_node_field_name_for_child_wasm"];
    Module["_ts_node_field_name_for_named_child_wasm"] = _ts_node_field_name_for_named_child_wasm = wasmExports2["ts_node_field_name_for_named_child_wasm"];
    Module["_ts_node_children_by_field_id_wasm"] = _ts_node_children_by_field_id_wasm = wasmExports2["ts_node_children_by_field_id_wasm"];
    Module["_ts_node_first_child_for_byte_wasm"] = _ts_node_first_child_for_byte_wasm = wasmExports2["ts_node_first_child_for_byte_wasm"];
    Module["_ts_node_first_named_child_for_byte_wasm"] = _ts_node_first_named_child_for_byte_wasm = wasmExports2["ts_node_first_named_child_for_byte_wasm"];
    Module["_ts_node_grammar_symbol_wasm"] = _ts_node_grammar_symbol_wasm = wasmExports2["ts_node_grammar_symbol_wasm"];
    Module["_ts_node_child_count_wasm"] = _ts_node_child_count_wasm = wasmExports2["ts_node_child_count_wasm"];
    Module["_ts_node_named_child_count_wasm"] = _ts_node_named_child_count_wasm = wasmExports2["ts_node_named_child_count_wasm"];
    Module["_ts_node_child_wasm"] = _ts_node_child_wasm = wasmExports2["ts_node_child_wasm"];
    Module["_ts_node_named_child_wasm"] = _ts_node_named_child_wasm = wasmExports2["ts_node_named_child_wasm"];
    Module["_ts_node_child_by_field_id_wasm"] = _ts_node_child_by_field_id_wasm = wasmExports2["ts_node_child_by_field_id_wasm"];
    Module["_ts_node_next_sibling_wasm"] = _ts_node_next_sibling_wasm = wasmExports2["ts_node_next_sibling_wasm"];
    Module["_ts_node_prev_sibling_wasm"] = _ts_node_prev_sibling_wasm = wasmExports2["ts_node_prev_sibling_wasm"];
    Module["_ts_node_next_named_sibling_wasm"] = _ts_node_next_named_sibling_wasm = wasmExports2["ts_node_next_named_sibling_wasm"];
    Module["_ts_node_prev_named_sibling_wasm"] = _ts_node_prev_named_sibling_wasm = wasmExports2["ts_node_prev_named_sibling_wasm"];
    Module["_ts_node_descendant_count_wasm"] = _ts_node_descendant_count_wasm = wasmExports2["ts_node_descendant_count_wasm"];
    Module["_ts_node_parent_wasm"] = _ts_node_parent_wasm = wasmExports2["ts_node_parent_wasm"];
    Module["_ts_node_child_with_descendant_wasm"] = _ts_node_child_with_descendant_wasm = wasmExports2["ts_node_child_with_descendant_wasm"];
    Module["_ts_node_descendant_for_index_wasm"] = _ts_node_descendant_for_index_wasm = wasmExports2["ts_node_descendant_for_index_wasm"];
    Module["_ts_node_named_descendant_for_index_wasm"] = _ts_node_named_descendant_for_index_wasm = wasmExports2["ts_node_named_descendant_for_index_wasm"];
    Module["_ts_node_descendant_for_position_wasm"] = _ts_node_descendant_for_position_wasm = wasmExports2["ts_node_descendant_for_position_wasm"];
    Module["_ts_node_named_descendant_for_position_wasm"] = _ts_node_named_descendant_for_position_wasm = wasmExports2["ts_node_named_descendant_for_position_wasm"];
    Module["_ts_node_start_point_wasm"] = _ts_node_start_point_wasm = wasmExports2["ts_node_start_point_wasm"];
    Module["_ts_node_end_point_wasm"] = _ts_node_end_point_wasm = wasmExports2["ts_node_end_point_wasm"];
    Module["_ts_node_start_index_wasm"] = _ts_node_start_index_wasm = wasmExports2["ts_node_start_index_wasm"];
    Module["_ts_node_end_index_wasm"] = _ts_node_end_index_wasm = wasmExports2["ts_node_end_index_wasm"];
    Module["_ts_node_to_string_wasm"] = _ts_node_to_string_wasm = wasmExports2["ts_node_to_string_wasm"];
    Module["_ts_node_children_wasm"] = _ts_node_children_wasm = wasmExports2["ts_node_children_wasm"];
    Module["_ts_node_named_children_wasm"] = _ts_node_named_children_wasm = wasmExports2["ts_node_named_children_wasm"];
    Module["_ts_node_descendants_of_type_wasm"] = _ts_node_descendants_of_type_wasm = wasmExports2["ts_node_descendants_of_type_wasm"];
    Module["_ts_node_is_named_wasm"] = _ts_node_is_named_wasm = wasmExports2["ts_node_is_named_wasm"];
    Module["_ts_node_has_changes_wasm"] = _ts_node_has_changes_wasm = wasmExports2["ts_node_has_changes_wasm"];
    Module["_ts_node_has_error_wasm"] = _ts_node_has_error_wasm = wasmExports2["ts_node_has_error_wasm"];
    Module["_ts_node_is_error_wasm"] = _ts_node_is_error_wasm = wasmExports2["ts_node_is_error_wasm"];
    Module["_ts_node_is_missing_wasm"] = _ts_node_is_missing_wasm = wasmExports2["ts_node_is_missing_wasm"];
    Module["_ts_node_is_extra_wasm"] = _ts_node_is_extra_wasm = wasmExports2["ts_node_is_extra_wasm"];
    Module["_ts_node_parse_state_wasm"] = _ts_node_parse_state_wasm = wasmExports2["ts_node_parse_state_wasm"];
    Module["_ts_node_next_parse_state_wasm"] = _ts_node_next_parse_state_wasm = wasmExports2["ts_node_next_parse_state_wasm"];
    Module["_ts_query_matches_wasm"] = _ts_query_matches_wasm = wasmExports2["ts_query_matches_wasm"];
    Module["_ts_query_captures_wasm"] = _ts_query_captures_wasm = wasmExports2["ts_query_captures_wasm"];
    Module["_memset"] = _memset = wasmExports2["memset"];
    Module["_memcpy"] = _memcpy = wasmExports2["memcpy"];
    Module["_memmove"] = _memmove = wasmExports2["memmove"];
    Module["_iswalpha"] = _iswalpha = wasmExports2["iswalpha"];
    Module["_iswblank"] = _iswblank = wasmExports2["iswblank"];
    Module["_iswdigit"] = _iswdigit = wasmExports2["iswdigit"];
    Module["_iswlower"] = _iswlower = wasmExports2["iswlower"];
    Module["_iswpunct"] = _iswpunct = wasmExports2["iswpunct"];
    Module["_iswupper"] = _iswupper = wasmExports2["iswupper"];
    Module["_iswxdigit"] = _iswxdigit = wasmExports2["iswxdigit"];
    Module["_memchr"] = _memchr = wasmExports2["memchr"];
    Module["_strcmp"] = _strcmp = wasmExports2["strcmp"];
    Module["_strncat"] = _strncat = wasmExports2["strncat"];
    Module["_strncpy"] = _strncpy = wasmExports2["strncpy"];
    Module["_towlower"] = _towlower = wasmExports2["towlower"];
    Module["_towupper"] = _towupper = wasmExports2["towupper"];
    _setThrew = wasmExports2["setThrew"];
    __emscripten_stack_restore = wasmExports2["_emscripten_stack_restore"];
    __emscripten_stack_alloc = wasmExports2["_emscripten_stack_alloc"];
    _emscripten_stack_get_current = wasmExports2["emscripten_stack_get_current"];
    ___wasm_apply_data_relocs = wasmExports2["__wasm_apply_data_relocs"];
  }
  __name(assignWasmExports, "assignWasmExports");
  var wasmImports = {
    /** @export */
    __heap_base: ___heap_base,
    /** @export */
    __indirect_function_table: wasmTable,
    /** @export */
    __memory_base: ___memory_base,
    /** @export */
    __stack_high: ___stack_high,
    /** @export */
    __stack_low: ___stack_low,
    /** @export */
    __stack_pointer: ___stack_pointer,
    /** @export */
    __table_base: ___table_base,
    /** @export */
    _abort_js: __abort_js,
    /** @export */
    emscripten_resize_heap: _emscripten_resize_heap,
    /** @export */
    fd_close: _fd_close,
    /** @export */
    fd_seek: _fd_seek,
    /** @export */
    fd_write: _fd_write,
    /** @export */
    memory: wasmMemory,
    /** @export */
    tree_sitter_log_callback: _tree_sitter_log_callback,
    /** @export */
    tree_sitter_parse_callback: _tree_sitter_parse_callback,
    /** @export */
    tree_sitter_progress_callback: _tree_sitter_progress_callback,
    /** @export */
    tree_sitter_query_progress_callback: _tree_sitter_query_progress_callback
  };
  function callMain(args2 = []) {
    var entryFunction = resolveGlobalSymbol("main").sym;
    if (!entryFunction) return;
    args2.unshift(thisProgram);
    var argc = args2.length;
    var argv = stackAlloc((argc + 1) * 4);
    var argv_ptr = argv;
    args2.forEach((arg) => {
      LE_HEAP_STORE_U32((argv_ptr >> 2) * 4, stringToUTF8OnStack(arg));
      argv_ptr += 4;
    });
    LE_HEAP_STORE_U32((argv_ptr >> 2) * 4, 0);
    try {
      var ret = entryFunction(argc, argv);
      exitJS(
        ret,
        /* implicit = */
        true
      );
      return ret;
    } catch (e) {
      return handleException(e);
    }
  }
  __name(callMain, "callMain");
  function run(args2 = arguments_) {
    if (runDependencies > 0) {
      dependenciesFulfilled = run;
      return;
    }
    preRun();
    if (runDependencies > 0) {
      dependenciesFulfilled = run;
      return;
    }
    function doRun() {
      Module["calledRun"] = true;
      if (ABORT) return;
      initRuntime();
      preMain();
      readyPromiseResolve?.(Module);
      Module["onRuntimeInitialized"]?.();
      var noInitialRun = Module["noInitialRun"] || false;
      if (!noInitialRun) callMain(args2);
      postRun();
    }
    __name(doRun, "doRun");
    if (Module["setStatus"]) {
      Module["setStatus"]("Running...");
      setTimeout(() => {
        setTimeout(() => Module["setStatus"](""), 1);
        doRun();
      }, 1);
    } else {
      doRun();
    }
  }
  __name(run, "run");
  var wasmExports;
  wasmExports = await createWasm();
  run();
  if (runtimeInitialized) {
    moduleRtn = Module;
  } else {
    moduleRtn = new Promise((resolve, reject) => {
      readyPromiseResolve = resolve;
      readyPromiseReject = reject;
    });
  }
  return moduleRtn;
}
__name(Module2, "Module");
var web_tree_sitter_default = Module2;
var Module3 = null;
async function initializeBinding(moduleOptions) {
  return Module3 ??= await web_tree_sitter_default(moduleOptions);
}
__name(initializeBinding, "initializeBinding");
function checkModule() {
  return !!Module3;
}
__name(checkModule, "checkModule");
var TRANSFER_BUFFER;
var LANGUAGE_VERSION;
var MIN_COMPATIBLE_VERSION;
var finalizer4 = newFinalizer((addresses) => {
  C._ts_parser_delete(addresses[0]);
  C._free(addresses[1]);
});
var Parser = class {
  static {
    __name(this, "Parser");
  }
  /** @internal */
  [0] = 0;
  // Internal handle for Wasm
  /** @internal */
  [1] = 0;
  // Internal handle for Wasm
  /** @internal */
  logCallback = null;
  /** The parser's current language. */
  language = null;
  /**
   * This must always be called before creating a Parser.
   *
   * You can optionally pass in options to configure the Wasm module, the most common
   * one being `locateFile` to help the module find the `.wasm` file.
   */
  static async init(moduleOptions) {
    setModule(await initializeBinding(moduleOptions));
    TRANSFER_BUFFER = C._ts_init();
    LANGUAGE_VERSION = C.getValue(TRANSFER_BUFFER, "i32");
    MIN_COMPATIBLE_VERSION = C.getValue(TRANSFER_BUFFER + SIZE_OF_INT, "i32");
  }
  /**
   * Create a new parser.
   */
  constructor() {
    this.initialize();
    finalizer4?.register(this, [this[0], this[1]], this);
  }
  /** @internal */
  initialize() {
    if (!checkModule()) {
      throw new Error("cannot construct a Parser before calling `init()`");
    }
    C._ts_parser_new_wasm();
    this[0] = C.getValue(TRANSFER_BUFFER, "i32");
    this[1] = C.getValue(TRANSFER_BUFFER + SIZE_OF_INT, "i32");
  }
  /** Delete the parser, freeing its resources. */
  delete() {
    finalizer4?.unregister(this);
    C._ts_parser_delete(this[0]);
    C._free(this[1]);
    this[0] = 0;
    this[1] = 0;
  }
  /**
   * Set the language that the parser should use for parsing.
   *
   * If the language was not successfully assigned, an error will be thrown.
   * This happens if the language was generated with an incompatible
   * version of the Tree-sitter CLI. Check the language's version using
   * {@link Language#version} and compare it to this library's
   * {@link LANGUAGE_VERSION} and {@link MIN_COMPATIBLE_VERSION} constants.
   */
  setLanguage(language) {
    let address;
    if (!language) {
      address = 0;
      this.language = null;
    } else if (language.constructor === Language) {
      address = language[0];
      const version = C._ts_language_abi_version(address);
      if (version < MIN_COMPATIBLE_VERSION || LANGUAGE_VERSION < version) {
        throw new Error(
          `Incompatible language version ${version}. Compatibility range ${MIN_COMPATIBLE_VERSION} through ${LANGUAGE_VERSION}.`
        );
      }
      this.language = language;
    } else {
      throw new Error("Argument must be a Language");
    }
    C._ts_parser_set_language(this[0], address);
    return this;
  }
  /**
   * Parse a slice of UTF8 text.
   *
   * @param {string | ParseCallback} callback - The UTF8-encoded text to parse or a callback function.
   *
   * @param {Tree | null} [oldTree] - A previous syntax tree parsed from the same document. If the text of the
   *   document has changed since `oldTree` was created, then you must edit `oldTree` to match
   *   the new text using {@link Tree#edit}.
   *
   * @param {ParseOptions} [options] - Options for parsing the text.
   *  This can be used to set the included ranges, or a progress callback.
   *
   * @returns {Tree | null} A {@link Tree} if parsing succeeded, or `null` if:
   *  - The parser has not yet had a language assigned with {@link Parser#setLanguage}.
   *  - The progress callback returned true.
   */
  parse(callback, oldTree, options) {
    if (typeof callback === "string") {
      C.currentParseCallback = (index) => callback.slice(index);
    } else if (typeof callback === "function") {
      C.currentParseCallback = callback;
    } else {
      throw new Error("Argument must be a string or a function");
    }
    if (options?.progressCallback) {
      C.currentProgressCallback = options.progressCallback;
    } else {
      C.currentProgressCallback = null;
    }
    if (this.logCallback) {
      C.currentLogCallback = this.logCallback;
      C._ts_parser_enable_logger_wasm(this[0], 1);
    } else {
      C.currentLogCallback = null;
      C._ts_parser_enable_logger_wasm(this[0], 0);
    }
    let rangeCount = 0;
    let rangeAddress = 0;
    if (options?.includedRanges) {
      rangeCount = options.includedRanges.length;
      rangeAddress = C._calloc(rangeCount, SIZE_OF_RANGE);
      let address = rangeAddress;
      for (let i2 = 0; i2 < rangeCount; i2++) {
        marshalRange(address, options.includedRanges[i2]);
        address += SIZE_OF_RANGE;
      }
    }
    const treeAddress = C._ts_parser_parse_wasm(
      this[0],
      this[1],
      oldTree ? oldTree[0] : 0,
      rangeAddress,
      rangeCount
    );
    if (!treeAddress) {
      C.currentParseCallback = null;
      C.currentLogCallback = null;
      C.currentProgressCallback = null;
      return null;
    }
    if (!this.language) {
      throw new Error("Parser must have a language to parse");
    }
    const result = new Tree(INTERNAL, treeAddress, this.language, C.currentParseCallback);
    C.currentParseCallback = null;
    C.currentLogCallback = null;
    C.currentProgressCallback = null;
    return result;
  }
  /**
   * Instruct the parser to start the next parse from the beginning.
   *
   * If the parser previously failed because of a callback, 
   * then by default, it will resume where it left off on the
   * next call to {@link Parser#parse} or other parsing functions.
   * If you don't want to resume, and instead intend to use this parser to
   * parse some other document, you must call `reset` first.
   */
  reset() {
    C._ts_parser_reset(this[0]);
  }
  /** Get the ranges of text that the parser will include when parsing. */
  getIncludedRanges() {
    C._ts_parser_included_ranges_wasm(this[0]);
    const count = C.getValue(TRANSFER_BUFFER, "i32");
    const buffer = C.getValue(TRANSFER_BUFFER + SIZE_OF_INT, "i32");
    const result = new Array(count);
    if (count > 0) {
      let address = buffer;
      for (let i2 = 0; i2 < count; i2++) {
        result[i2] = unmarshalRange(address);
        address += SIZE_OF_RANGE;
      }
      C._free(buffer);
    }
    return result;
  }
  /** Set the logging callback that a parser should use during parsing. */
  setLogger(callback) {
    if (!callback) {
      this.logCallback = null;
    } else if (typeof callback !== "function") {
      throw new Error("Logger callback must be a function");
    } else {
      this.logCallback = callback;
    }
    return this;
  }
  /** Get the parser's current logger. */
  getLogger() {
    return this.logCallback;
  }
};
var PREDICATE_STEP_TYPE_CAPTURE = 1;
var PREDICATE_STEP_TYPE_STRING = 2;
var QUERY_WORD_REGEX = /[\w-]+/g;
var CaptureQuantifier = {
  Zero: 0,
  ZeroOrOne: 1,
  ZeroOrMore: 2,
  One: 3,
  OneOrMore: 4
};
var isCaptureStep = /* @__PURE__ */ __name((step) => step.type === "capture", "isCaptureStep");
var isStringStep = /* @__PURE__ */ __name((step) => step.type === "string", "isStringStep");
var QueryErrorKind = {
  Syntax: 1,
  NodeName: 2,
  FieldName: 3,
  CaptureName: 4,
  PatternStructure: 5
};
var QueryError = class _QueryError extends Error {
  constructor(kind, info2, index, length) {
    super(_QueryError.formatMessage(kind, info2));
    this.kind = kind;
    this.info = info2;
    this.index = index;
    this.length = length;
    this.name = "QueryError";
  }
  kind;
  info;
  index;
  length;
  static {
    __name(this, "QueryError");
  }
  /** Formats an error message based on the error kind and info */
  static formatMessage(kind, info2) {
    switch (kind) {
      case QueryErrorKind.NodeName:
        return `Bad node name '${info2.word}'`;
      case QueryErrorKind.FieldName:
        return `Bad field name '${info2.word}'`;
      case QueryErrorKind.CaptureName:
        return `Bad capture name @${info2.word}`;
      case QueryErrorKind.PatternStructure:
        return `Bad pattern structure at offset ${info2.suffix}`;
      case QueryErrorKind.Syntax:
        return `Bad syntax at offset ${info2.suffix}`;
    }
  }
};
function parseAnyPredicate(steps, index, operator, textPredicates) {
  if (steps.length !== 3) {
    throw new Error(
      `Wrong number of arguments to \`#${operator}\` predicate. Expected 2, got ${steps.length - 1}`
    );
  }
  if (!isCaptureStep(steps[1])) {
    throw new Error(
      `First argument of \`#${operator}\` predicate must be a capture. Got "${steps[1].value}"`
    );
  }
  const isPositive = operator === "eq?" || operator === "any-eq?";
  const matchAll = !operator.startsWith("any-");
  if (isCaptureStep(steps[2])) {
    const captureName1 = steps[1].name;
    const captureName2 = steps[2].name;
    textPredicates[index].push((captures) => {
      const nodes1 = [];
      const nodes2 = [];
      for (const c of captures) {
        if (c.name === captureName1) nodes1.push(c.node);
        if (c.name === captureName2) nodes2.push(c.node);
      }
      const compare = /* @__PURE__ */ __name((n1, n2, positive) => {
        return positive ? n1.text === n2.text : n1.text !== n2.text;
      }, "compare");
      return matchAll ? nodes1.every((n1) => nodes2.some((n2) => compare(n1, n2, isPositive))) : nodes1.some((n1) => nodes2.some((n2) => compare(n1, n2, isPositive)));
    });
  } else {
    const captureName = steps[1].name;
    const stringValue2 = steps[2].value;
    const matches = /* @__PURE__ */ __name((n) => n.text === stringValue2, "matches");
    const doesNotMatch = /* @__PURE__ */ __name((n) => n.text !== stringValue2, "doesNotMatch");
    textPredicates[index].push((captures) => {
      const nodes = [];
      for (const c of captures) {
        if (c.name === captureName) nodes.push(c.node);
      }
      const test = isPositive ? matches : doesNotMatch;
      return matchAll ? nodes.every(test) : nodes.some(test);
    });
  }
}
__name(parseAnyPredicate, "parseAnyPredicate");
function parseMatchPredicate(steps, index, operator, textPredicates) {
  if (steps.length !== 3) {
    throw new Error(
      `Wrong number of arguments to \`#${operator}\` predicate. Expected 2, got ${steps.length - 1}.`
    );
  }
  if (steps[1].type !== "capture") {
    throw new Error(
      `First argument of \`#${operator}\` predicate must be a capture. Got "${steps[1].value}".`
    );
  }
  if (steps[2].type !== "string") {
    throw new Error(
      `Second argument of \`#${operator}\` predicate must be a string. Got @${steps[2].name}.`
    );
  }
  const isPositive = operator === "match?" || operator === "any-match?";
  const matchAll = !operator.startsWith("any-");
  const captureName = steps[1].name;
  const regex = new RegExp(steps[2].value);
  textPredicates[index].push((captures) => {
    const nodes = [];
    for (const c of captures) {
      if (c.name === captureName) nodes.push(c.node.text);
    }
    const test = /* @__PURE__ */ __name((text, positive) => {
      return positive ? regex.test(text) : !regex.test(text);
    }, "test");
    if (nodes.length === 0) return !isPositive;
    return matchAll ? nodes.every((text) => test(text, isPositive)) : nodes.some((text) => test(text, isPositive));
  });
}
__name(parseMatchPredicate, "parseMatchPredicate");
function parseAnyOfPredicate(steps, index, operator, textPredicates) {
  if (steps.length < 2) {
    throw new Error(
      `Wrong number of arguments to \`#${operator}\` predicate. Expected at least 1. Got ${steps.length - 1}.`
    );
  }
  if (steps[1].type !== "capture") {
    throw new Error(
      `First argument of \`#${operator}\` predicate must be a capture. Got "${steps[1].value}".`
    );
  }
  const isPositive = operator === "any-of?";
  const captureName = steps[1].name;
  const stringSteps = steps.slice(2);
  if (!stringSteps.every(isStringStep)) {
    throw new Error(
      `Arguments to \`#${operator}\` predicate must be strings.".`
    );
  }
  const values = stringSteps.map((s) => s.value);
  textPredicates[index].push((captures) => {
    const nodes = [];
    for (const c of captures) {
      if (c.name === captureName) nodes.push(c.node.text);
    }
    if (nodes.length === 0) return !isPositive;
    return nodes.every((text) => values.includes(text) === isPositive);
  });
}
__name(parseAnyOfPredicate, "parseAnyOfPredicate");
function parseIsPredicate(steps, index, operator, assertedProperties, refutedProperties) {
  if (steps.length < 2 || steps.length > 3) {
    throw new Error(
      `Wrong number of arguments to \`#${operator}\` predicate. Expected 1 or 2. Got ${steps.length - 1}.`
    );
  }
  if (!steps.every(isStringStep)) {
    throw new Error(
      `Arguments to \`#${operator}\` predicate must be strings.".`
    );
  }
  const properties = operator === "is?" ? assertedProperties : refutedProperties;
  if (!properties[index]) properties[index] = {};
  properties[index][steps[1].value] = steps[2]?.value ?? null;
}
__name(parseIsPredicate, "parseIsPredicate");
function parseSetDirective(steps, index, setProperties) {
  if (steps.length < 2 || steps.length > 3) {
    throw new Error(`Wrong number of arguments to \`#set!\` predicate. Expected 1 or 2. Got ${steps.length - 1}.`);
  }
  if (!steps.every(isStringStep)) {
    throw new Error(`Arguments to \`#set!\` predicate must be strings.".`);
  }
  if (!setProperties[index]) setProperties[index] = {};
  setProperties[index][steps[1].value] = steps[2]?.value ?? null;
}
__name(parseSetDirective, "parseSetDirective");
function parsePattern(index, stepType, stepValueId, captureNames, stringValues, steps, textPredicates, predicates, setProperties, assertedProperties, refutedProperties) {
  if (stepType === PREDICATE_STEP_TYPE_CAPTURE) {
    const name2 = captureNames[stepValueId];
    steps.push({ type: "capture", name: name2 });
  } else if (stepType === PREDICATE_STEP_TYPE_STRING) {
    steps.push({ type: "string", value: stringValues[stepValueId] });
  } else if (steps.length > 0) {
    if (steps[0].type !== "string") {
      throw new Error("Predicates must begin with a literal value");
    }
    const operator = steps[0].value;
    switch (operator) {
      case "any-not-eq?":
      case "not-eq?":
      case "any-eq?":
      case "eq?":
        parseAnyPredicate(steps, index, operator, textPredicates);
        break;
      case "any-not-match?":
      case "not-match?":
      case "any-match?":
      case "match?":
        parseMatchPredicate(steps, index, operator, textPredicates);
        break;
      case "not-any-of?":
      case "any-of?":
        parseAnyOfPredicate(steps, index, operator, textPredicates);
        break;
      case "is?":
      case "is-not?":
        parseIsPredicate(steps, index, operator, assertedProperties, refutedProperties);
        break;
      case "set!":
        parseSetDirective(steps, index, setProperties);
        break;
      default:
        predicates[index].push({ operator, operands: steps.slice(1) });
    }
    steps.length = 0;
  }
}
__name(parsePattern, "parsePattern");
function indexForByteOffset(source, byteOffset) {
  return new TextEncoder().encodeInto(source, new Uint8Array(byteOffset)).read;
}
__name(indexForByteOffset, "indexForByteOffset");
var finalizer5 = newFinalizer((address) => {
  C._ts_query_delete(address);
});
var Query = class {
  static {
    __name(this, "Query");
  }
  /** @internal */
  [0] = 0;
  // Internal handle for Wasm
  /** @internal */
  exceededMatchLimit;
  /** @internal */
  textPredicates;
  /** @internal */
  source;
  /** The names of the captures used in the query. */
  captureNames;
  /** The quantifiers of the captures used in the query. */
  captureQuantifiers;
  /**
   * The other user-defined predicates associated with the given index.
   *
   * This includes predicates with operators other than:
   * - `match?`
   * - `eq?` and `not-eq?`
   * - `any-of?` and `not-any-of?`
   * - `is?` and `is-not?`
   * - `set!`
   */
  predicates;
  /** The properties for predicates with the operator `set!`. */
  setProperties;
  /** The properties for predicates with the operator `is?`. */
  assertedProperties;
  /** The properties for predicates with the operator `is-not?`. */
  refutedProperties;
  /** The maximum number of in-progress matches for this cursor. */
  matchLimit;
  /**
   * Create a new query from a string containing one or more S-expression
   * patterns.
   *
   * The query is associated with a particular language, and can only be run
   * on syntax nodes parsed with that language. References to Queries can be
   * shared between multiple threads.
   *
   * @link {@see https://tree-sitter.github.io/tree-sitter/using-parsers/queries}
   */
  constructor(language, source) {
    const sourceLength = C.lengthBytesUTF8(source);
    const sourceAddress = C._malloc(sourceLength + 1);
    C.stringToUTF8(source, sourceAddress, sourceLength + 1);
    const address = C._ts_query_new(
      language[0],
      sourceAddress,
      sourceLength,
      TRANSFER_BUFFER,
      TRANSFER_BUFFER + SIZE_OF_INT
    );
    if (!address) {
      const errorId = C.getValue(TRANSFER_BUFFER + SIZE_OF_INT, "i32");
      const errorByte = C.getValue(TRANSFER_BUFFER, "i32");
      const errorIndex = C.UTF8ToString(sourceAddress, errorByte).length;
      const suffix = source.slice(errorIndex, errorIndex + 100).split("\n")[0];
      const word = suffix.match(QUERY_WORD_REGEX)?.[0] ?? "";
      C._free(sourceAddress);
      switch (errorId) {
        case QueryErrorKind.Syntax:
          throw new QueryError(QueryErrorKind.Syntax, { suffix: `${errorIndex}: '${suffix}'...` }, errorIndex, 0);
        case QueryErrorKind.NodeName:
          throw new QueryError(errorId, { word }, errorIndex, word.length);
        case QueryErrorKind.FieldName:
          throw new QueryError(errorId, { word }, errorIndex, word.length);
        case QueryErrorKind.CaptureName:
          throw new QueryError(errorId, { word }, errorIndex, word.length);
        case QueryErrorKind.PatternStructure:
          throw new QueryError(errorId, { suffix: `${errorIndex}: '${suffix}'...` }, errorIndex, 0);
      }
    }
    const stringCount = C._ts_query_string_count(address);
    const captureCount = C._ts_query_capture_count(address);
    const patternCount = C._ts_query_pattern_count(address);
    const captureNames = new Array(captureCount);
    const captureQuantifiers = new Array(patternCount);
    const stringValues = new Array(stringCount);
    for (let i2 = 0; i2 < captureCount; i2++) {
      const nameAddress = C._ts_query_capture_name_for_id(
        address,
        i2,
        TRANSFER_BUFFER
      );
      const nameLength = C.getValue(TRANSFER_BUFFER, "i32");
      captureNames[i2] = C.UTF8ToString(nameAddress, nameLength);
    }
    for (let i2 = 0; i2 < patternCount; i2++) {
      const captureQuantifiersArray = new Array(captureCount);
      for (let j = 0; j < captureCount; j++) {
        const quantifier = C._ts_query_capture_quantifier_for_id(address, i2, j);
        captureQuantifiersArray[j] = quantifier;
      }
      captureQuantifiers[i2] = captureQuantifiersArray;
    }
    for (let i2 = 0; i2 < stringCount; i2++) {
      const valueAddress = C._ts_query_string_value_for_id(
        address,
        i2,
        TRANSFER_BUFFER
      );
      const nameLength = C.getValue(TRANSFER_BUFFER, "i32");
      stringValues[i2] = C.UTF8ToString(valueAddress, nameLength);
    }
    const setProperties = new Array(patternCount);
    const assertedProperties = new Array(patternCount);
    const refutedProperties = new Array(patternCount);
    const predicates = new Array(patternCount);
    const textPredicates = new Array(patternCount);
    for (let i2 = 0; i2 < patternCount; i2++) {
      const predicatesAddress = C._ts_query_predicates_for_pattern(address, i2, TRANSFER_BUFFER);
      const stepCount = C.getValue(TRANSFER_BUFFER, "i32");
      predicates[i2] = [];
      textPredicates[i2] = [];
      const steps = new Array();
      let stepAddress = predicatesAddress;
      for (let j = 0; j < stepCount; j++) {
        const stepType = C.getValue(stepAddress, "i32");
        stepAddress += SIZE_OF_INT;
        const stepValueId = C.getValue(stepAddress, "i32");
        stepAddress += SIZE_OF_INT;
        parsePattern(
          i2,
          stepType,
          stepValueId,
          captureNames,
          stringValues,
          steps,
          textPredicates,
          predicates,
          setProperties,
          assertedProperties,
          refutedProperties
        );
      }
      Object.freeze(textPredicates[i2]);
      Object.freeze(predicates[i2]);
      Object.freeze(setProperties[i2]);
      Object.freeze(assertedProperties[i2]);
      Object.freeze(refutedProperties[i2]);
    }
    C._free(sourceAddress);
    this[0] = address;
    this.captureNames = captureNames;
    this.captureQuantifiers = captureQuantifiers;
    this.textPredicates = textPredicates;
    this.source = source;
    this.predicates = predicates;
    this.setProperties = setProperties;
    this.assertedProperties = assertedProperties;
    this.refutedProperties = refutedProperties;
    this.exceededMatchLimit = false;
    finalizer5?.register(this, address, this);
  }
  /** Delete the query, freeing its resources. */
  delete() {
    finalizer5?.unregister(this);
    C._ts_query_delete(this[0]);
    this[0] = 0;
  }
  /**
   * Iterate over all of the matches in the order that they were found.
   *
   * Each match contains the index of the pattern that matched, and a list of
   * captures. Because multiple patterns can match the same set of nodes,
   * one match may contain captures that appear *before* some of the
   * captures from a previous match.
   *
   * @param {Node} node - The node to execute the query on.
   *
   * @param {QueryOptions} options - Options for query execution.
   */
  matches(node, options = {}) {
    const startPosition = options.startPosition ?? ZERO_POINT;
    const endPosition = options.endPosition ?? ZERO_POINT;
    const startIndex = options.startIndex ?? 0;
    const endIndex = options.endIndex ?? 0;
    const startContainingPosition = options.startContainingPosition ?? ZERO_POINT;
    const endContainingPosition = options.endContainingPosition ?? ZERO_POINT;
    const startContainingIndex = options.startContainingIndex ?? 0;
    const endContainingIndex = options.endContainingIndex ?? 0;
    const matchLimit = options.matchLimit ?? 4294967295;
    const maxStartDepth = options.maxStartDepth ?? 4294967295;
    const progressCallback = options.progressCallback;
    if (typeof matchLimit !== "number") {
      throw new Error("Arguments must be numbers");
    }
    this.matchLimit = matchLimit;
    if (endIndex !== 0 && startIndex > endIndex) {
      throw new Error("`startIndex` cannot be greater than `endIndex`");
    }
    if (endPosition !== ZERO_POINT && (startPosition.row > endPosition.row || startPosition.row === endPosition.row && startPosition.column > endPosition.column)) {
      throw new Error("`startPosition` cannot be greater than `endPosition`");
    }
    if (endContainingIndex !== 0 && startContainingIndex > endContainingIndex) {
      throw new Error("`startContainingIndex` cannot be greater than `endContainingIndex`");
    }
    if (endContainingPosition !== ZERO_POINT && (startContainingPosition.row > endContainingPosition.row || startContainingPosition.row === endContainingPosition.row && startContainingPosition.column > endContainingPosition.column)) {
      throw new Error("`startContainingPosition` cannot be greater than `endContainingPosition`");
    }
    if (progressCallback) {
      C.currentQueryProgressCallback = progressCallback;
    }
    marshalNode(node);
    C._ts_query_matches_wasm(
      this[0],
      node.tree[0],
      startPosition.row,
      startPosition.column,
      endPosition.row,
      endPosition.column,
      startIndex,
      endIndex,
      startContainingPosition.row,
      startContainingPosition.column,
      endContainingPosition.row,
      endContainingPosition.column,
      startContainingIndex,
      endContainingIndex,
      matchLimit,
      maxStartDepth
    );
    const rawCount = C.getValue(TRANSFER_BUFFER, "i32");
    const startAddress = C.getValue(TRANSFER_BUFFER + SIZE_OF_INT, "i32");
    const didExceedMatchLimit = C.getValue(TRANSFER_BUFFER + 2 * SIZE_OF_INT, "i32");
    const result = new Array(rawCount);
    this.exceededMatchLimit = Boolean(didExceedMatchLimit);
    let filteredCount = 0;
    let address = startAddress;
    for (let i2 = 0; i2 < rawCount; i2++) {
      const patternIndex = C.getValue(address, "i32");
      address += SIZE_OF_INT;
      const captureCount = C.getValue(address, "i32");
      address += SIZE_OF_INT;
      const captures = new Array(captureCount);
      address = unmarshalCaptures(this, node.tree, address, patternIndex, captures);
      if (this.textPredicates[patternIndex].every((p) => p(captures))) {
        result[filteredCount] = { patternIndex, captures };
        const setProperties = this.setProperties[patternIndex];
        result[filteredCount].setProperties = setProperties;
        const assertedProperties = this.assertedProperties[patternIndex];
        result[filteredCount].assertedProperties = assertedProperties;
        const refutedProperties = this.refutedProperties[patternIndex];
        result[filteredCount].refutedProperties = refutedProperties;
        filteredCount++;
      }
    }
    result.length = filteredCount;
    C._free(startAddress);
    C.currentQueryProgressCallback = null;
    return result;
  }
  /**
   * Iterate over all of the individual captures in the order that they
   * appear.
   *
   * This is useful if you don't care about which pattern matched, and just
   * want a single, ordered sequence of captures.
   *
   * @param {Node} node - The node to execute the query on.
   *
   * @param {QueryOptions} options - Options for query execution.
   */
  captures(node, options = {}) {
    const startPosition = options.startPosition ?? ZERO_POINT;
    const endPosition = options.endPosition ?? ZERO_POINT;
    const startIndex = options.startIndex ?? 0;
    const endIndex = options.endIndex ?? 0;
    const startContainingPosition = options.startContainingPosition ?? ZERO_POINT;
    const endContainingPosition = options.endContainingPosition ?? ZERO_POINT;
    const startContainingIndex = options.startContainingIndex ?? 0;
    const endContainingIndex = options.endContainingIndex ?? 0;
    const matchLimit = options.matchLimit ?? 4294967295;
    const maxStartDepth = options.maxStartDepth ?? 4294967295;
    const progressCallback = options.progressCallback;
    if (typeof matchLimit !== "number") {
      throw new Error("Arguments must be numbers");
    }
    this.matchLimit = matchLimit;
    if (endIndex !== 0 && startIndex > endIndex) {
      throw new Error("`startIndex` cannot be greater than `endIndex`");
    }
    if (endPosition !== ZERO_POINT && (startPosition.row > endPosition.row || startPosition.row === endPosition.row && startPosition.column > endPosition.column)) {
      throw new Error("`startPosition` cannot be greater than `endPosition`");
    }
    if (endContainingIndex !== 0 && startContainingIndex > endContainingIndex) {
      throw new Error("`startContainingIndex` cannot be greater than `endContainingIndex`");
    }
    if (endContainingPosition !== ZERO_POINT && (startContainingPosition.row > endContainingPosition.row || startContainingPosition.row === endContainingPosition.row && startContainingPosition.column > endContainingPosition.column)) {
      throw new Error("`startContainingPosition` cannot be greater than `endContainingPosition`");
    }
    if (progressCallback) {
      C.currentQueryProgressCallback = progressCallback;
    }
    marshalNode(node);
    C._ts_query_captures_wasm(
      this[0],
      node.tree[0],
      startPosition.row,
      startPosition.column,
      endPosition.row,
      endPosition.column,
      startIndex,
      endIndex,
      startContainingPosition.row,
      startContainingPosition.column,
      endContainingPosition.row,
      endContainingPosition.column,
      startContainingIndex,
      endContainingIndex,
      matchLimit,
      maxStartDepth
    );
    const count = C.getValue(TRANSFER_BUFFER, "i32");
    const startAddress = C.getValue(TRANSFER_BUFFER + SIZE_OF_INT, "i32");
    const didExceedMatchLimit = C.getValue(TRANSFER_BUFFER + 2 * SIZE_OF_INT, "i32");
    const result = new Array();
    this.exceededMatchLimit = Boolean(didExceedMatchLimit);
    const captures = new Array();
    let address = startAddress;
    for (let i2 = 0; i2 < count; i2++) {
      const patternIndex = C.getValue(address, "i32");
      address += SIZE_OF_INT;
      const captureCount = C.getValue(address, "i32");
      address += SIZE_OF_INT;
      const captureIndex = C.getValue(address, "i32");
      address += SIZE_OF_INT;
      captures.length = captureCount;
      address = unmarshalCaptures(this, node.tree, address, patternIndex, captures);
      if (this.textPredicates[patternIndex].every((p) => p(captures))) {
        const capture = captures[captureIndex];
        const setProperties = this.setProperties[patternIndex];
        capture.setProperties = setProperties;
        const assertedProperties = this.assertedProperties[patternIndex];
        capture.assertedProperties = assertedProperties;
        const refutedProperties = this.refutedProperties[patternIndex];
        capture.refutedProperties = refutedProperties;
        result.push(capture);
      }
    }
    C._free(startAddress);
    C.currentQueryProgressCallback = null;
    return result;
  }
  /** Get the predicates for a given pattern. */
  predicatesForPattern(patternIndex) {
    return this.predicates[patternIndex];
  }
  /**
   * Disable a certain capture within a query.
   *
   * This prevents the capture from being returned in matches, and also
   * avoids any resource usage associated with recording the capture.
   */
  disableCapture(captureName) {
    const captureNameLength = C.lengthBytesUTF8(captureName);
    const captureNameAddress = C._malloc(captureNameLength + 1);
    C.stringToUTF8(captureName, captureNameAddress, captureNameLength + 1);
    C._ts_query_disable_capture(this[0], captureNameAddress, captureNameLength);
    C._free(captureNameAddress);
  }
  /**
   * Disable a certain pattern within a query.
   *
   * This prevents the pattern from matching, and also avoids any resource
   * usage associated with the pattern. This throws an error if the pattern
   * index is out of bounds.
   */
  disablePattern(patternIndex) {
    if (patternIndex >= this.predicates.length) {
      throw new Error(
        `Pattern index is ${patternIndex} but the pattern count is ${this.predicates.length}`
      );
    }
    C._ts_query_disable_pattern(this[0], patternIndex);
  }
  /**
   * Check if, on its last execution, this cursor exceeded its maximum number
   * of in-progress matches.
   */
  didExceedMatchLimit() {
    return this.exceededMatchLimit;
  }
  /** Get the index where the given pattern starts in the query's source. */
  startIndexForPattern(patternIndex) {
    if (patternIndex >= this.predicates.length) {
      throw new Error(
        `Pattern index is ${patternIndex} but the pattern count is ${this.predicates.length}`
      );
    }
    const byteOffset = C._ts_query_start_byte_for_pattern(this[0], patternIndex);
    return indexForByteOffset(this.source, byteOffset);
  }
  /** Get the index where the given pattern ends in the query's source. */
  endIndexForPattern(patternIndex) {
    if (patternIndex >= this.predicates.length) {
      throw new Error(
        `Pattern index is ${patternIndex} but the pattern count is ${this.predicates.length}`
      );
    }
    const byteOffset = C._ts_query_end_byte_for_pattern(this[0], patternIndex);
    return indexForByteOffset(this.source, byteOffset);
  }
  /** Get the number of patterns in the query. */
  patternCount() {
    return C._ts_query_pattern_count(this[0]);
  }
  /** Get the index for a given capture name. */
  captureIndexForName(captureName) {
    return this.captureNames.indexOf(captureName);
  }
  /** Check if a given pattern within a query has a single root node. */
  isPatternRooted(patternIndex) {
    return C._ts_query_is_pattern_rooted(this[0], patternIndex) === 1;
  }
  /** Check if a given pattern within a query has a single root node. */
  isPatternNonLocal(patternIndex) {
    return C._ts_query_is_pattern_non_local(this[0], patternIndex) === 1;
  }
  /**
   * Check if the step at the given index in the query's source is 'definite'.
   *
   * A query step is 'definite' if its parent pattern will be guaranteed to
   * match successfully once it reaches the step.
   */
  isPatternGuaranteedAtStep(index) {
    const byteOffset = C.lengthBytesUTF8(this.source.slice(0, index));
    return C._ts_query_is_pattern_guaranteed_at_step(this[0], byteOffset) === 1;
  }
};

// packages/graph/src/fields.ts
var SAYS_MORE = /^:\s*(asserts\s+)?this\s+is\b/;
function plainKey(member) {
  const key = member.childForFieldName("name");
  return /^(property|method)_signature$/.test(member.type) && key?.type === "property_identifier" && !SAYS_MORE.test(member.childForFieldName("return_type")?.text ?? "") ? memberName(key) : null;
}
function parentName(type) {
  const name2 = type?.type === "generic_type" ? type.childForFieldName("name") : type;
  if (/^(Omit|Partial|Required|Readonly)$/.test(name2?.text ?? "")) return parentName(type?.childForFieldName("type_arguments")?.firstNamedChild ?? null);
  return /^(type_)?identifier$/.test(name2?.type ?? "") ? name2.text : null;
}
function withParents(own) {
  const found = /* @__PURE__ */ new Map();
  const close = (name2) => {
    if (found.has(name2)) return found.get(name2);
    found.set(name2, null);
    const kin = own.get(name2);
    const parents = kin?.of.map((parent) => own.has(parent) ? close(parent) : { fields: /* @__PURE__ */ new Set(), of: [parent] });
    if (kin && parents.every((parent) => parent !== null)) found.set(name2, { fields: new Set([kin, ...parents].flatMap((one) => [...one.fields])), of: parents.flatMap((parent) => parent.of) });
    return found.get(name2);
  };
  for (const name2 of own.keys()) close(name2);
  return found;
}
function declaredFields(root) {
  const shapes = /* @__PURE__ */ new Map();
  for (const statement of root.namedChildren) {
    const node = statement?.type === "export_statement" ? statement.childForFieldName("declaration") : statement;
    if (node?.type !== "interface_declaration" && node?.type !== "type_alias_declaration") continue;
    const name2 = node.childForFieldName("name")?.text;
    if (!name2) continue;
    const body2 = node.childForFieldName("body") ?? node.childForFieldName("value");
    if (!body2) continue;
    const flat = (part) => part?.type === "intersection_type" ? part.namedChildren.flatMap(flat) : [part];
    const parts2 = [...flat(body2), ...node.namedChildren.find((child) => child?.type === "extends_type_clause")?.namedChildren ?? []];
    const bodies = parts2.filter((part) => /^(interface_body|object_type)$/.test(part?.type ?? ""));
    const of = parts2.filter((part) => !bodies.includes(part)).map(parentName);
    if (shapes.has(name2) || of.includes(null)) {
      shapes.set(name2, null);
      continue;
    }
    const fields = /* @__PURE__ */ new Set();
    shapes.set(name2, { fields, of });
    for (const member of bodies.flatMap((part) => part.namedChildren)) {
      if (!member || member.type === "comment") continue;
      const key = plainKey(member);
      if (key === null) {
        shapes.set(name2, null);
        break;
      }
      fields.add(key in Object.prototype ? `${key}()` : key);
    }
  }
  return shapes;
}
function enumMembers(root) {
  const found = /* @__PURE__ */ new Map();
  for (const statement of root.namedChildren) {
    const outer = statement?.type === "export_statement" ? statement.childForFieldName("declaration") : statement?.type === "expression_statement" ? statement.firstNamedChild : statement;
    const node = outer?.type === "ambient_declaration" ? outer.firstNamedChild : outer;
    const name2 = node?.childForFieldName("name")?.text;
    if (!name2 || !/^(enum_declaration|internal_module|module)$/.test(node.type)) continue;
    const members2 = (node.childForFieldName("body")?.namedChildren ?? []).filter((member) => member?.type !== "comment").map((member) => member?.childForFieldName("name") ?? member);
    const sure = node === outer && node.type === "enum_declaration" && !found.has(name2) && members2.every((member) => /^(property_identifier|string)$/.test(member?.type ?? ""));
    found.set(name2, sure ? new Set(members2.map((member) => member.text.replace(/^(["'])(.*)\1$/, "$2"))) : null);
  }
  return found;
}
var memberName = (name2) => name2.text.replace(/^(["'])(.*)\1$/, "$2").replace(/^usin_$/, "using");
function givenLater(root) {
  const names = /* @__PURE__ */ new Set();
  const bare = (node) => {
    if (node?.type === "type_assertion") return bare(node.lastNamedChild);
    return node && /^(parenthesized|as|satisfies|non_null)_expression$/.test(node.type) ? bare(node.firstNamedChild) : node;
  };
  for (const node of root.descendantsOfType(["assignment_expression", "augmented_assignment_expression", "call_expression"])) {
    const target = node?.type === "call_expression" ? null : bare(node?.childForFieldName("left") ?? null);
    if (target && /^(member|subscript)_expression$/.test(target.type)) names.add(bare(target.childForFieldName("object"))?.text ?? "");
    else if (/^(Object\s*\.\s*(assign|definePropert(y|ies)|setPrototypeOf)|Reflect\s*\.\s*(set|defineProperty|setPrototypeOf))$/.test(node?.childForFieldName("function")?.text ?? "")) names.add(bare(node.childForFieldName("arguments")?.firstNamedChild ?? null)?.text ?? "");
  }
  return names;
}
function objectKeys(root) {
  const found = /* @__PURE__ */ new Map();
  for (const statement of root.namedChildren) {
    const node = statement?.type === "export_statement" ? statement.childForFieldName("declaration") : statement;
    if (node?.type !== "lexical_declaration" || node.childForFieldName("kind")?.text !== "const") continue;
    for (const constant of node.namedChildren) {
      const name2 = constant?.childForFieldName("name");
      if (name2?.type !== "identifier" || constant.childForFieldName("type")) continue;
      let value = constant.childForFieldName("value");
      while (value?.type === "satisfies_expression" || value?.type === "parenthesized_expression" || value?.type === "as_expression" && value.lastChild?.type === "const") value = value.namedChildren.find((child) => child?.type !== "comment") ?? null;
      if (value?.type !== "object") continue;
      const parts2 = value.namedChildren.filter((part) => part?.type !== "comment");
      const keys = parts2.map((part) => part?.type === "shorthand_property_identifier" ? part : part?.childForFieldName("key") ?? part?.childForFieldName("name"));
      if (!keys.every((key) => /^(shorthand_property_identifier|property_identifier|string|number)$/.test(key?.type ?? ""))) continue;
      const names = keys.map((key) => memberName(key));
      if (!names.includes("__proto__")) found.set(name2.text, new Set(names.map((key) => key in Object.prototype ? `${key}()` : key)));
    }
  }
  if (found.size) for (const name2 of givenLater(root)) found.delete(name2);
  return found;
}
var fieldModifier = (param) => param?.children.find((child) => /^(accessibility_modifier|override_modifier|readonly)$/.test(child?.type ?? "")) ?? null;
var isStaticMember = (member) => member.children.some((child) => child?.type === "static");
function membersOf(node) {
  const base = node.namedChildren.find((part) => part?.type === "class_heritage")?.namedChildren.find((part) => part?.type !== "implements_clause");
  const of = base ? parentName(base.childForFieldName("value")) : void 0;
  if (of === null) return null;
  const members2 = { fields: /* @__PURE__ */ new Set(), statics: /* @__PURE__ */ new Set(), of: of ? [of] : [] };
  const isHidden = (modifier) => modifier?.type === "accessibility_modifier" && modifier.text !== "public";
  for (const member of node.childForFieldName("body")?.namedChildren ?? []) {
    if (!member || /^(comment|decorator|class_static_block)$/.test(member.type)) continue;
    const key = member.childForFieldName("name");
    if (key?.type === "computed_property_name" && /^\[\s*Symbol\./.test(key.text)) continue;
    if (!/^((private_)?property_identifier|string|number)$/.test(key?.type ?? "") || SAYS_MORE.test(member.childForFieldName("return_type")?.text ?? "")) return null;
    const name2 = memberName(key);
    const isStatic = isStaticMember(member);
    members2[isStatic ? "statics" : "fields"].add(name2 in (isStatic ? Function : Object).prototype || member.namedChildren.some(isHidden) ? `${name2}()` : name2);
    for (const param of name2 === "constructor" ? member.childForFieldName("parameters")?.namedChildren ?? [] : []) {
      const modifier = fieldModifier(param);
      if (modifier) members2.fields.add(`${memberName(param.childForFieldName("pattern"))}${isHidden(modifier) ? "()" : ""}`);
    }
  }
  return members2;
}
function classMembers(root) {
  const found = /* @__PURE__ */ new Map();
  const seen = /* @__PURE__ */ new Set();
  const given = new Set([...root.text.matchAll(/\bObject\.(?:assign|define\w+)\(\s*([\w$]+)|(?<![\w$]|\bObject\.create\()([\w$]+)\.prototype\b/g)].map(([, whole, values]) => whole ?? values));
  for (const statement of root.namedChildren) {
    const outer = statement?.type === "export_statement" ? statement.childForFieldName("declaration") : statement?.type === "expression_statement" ? statement.firstNamedChild : statement;
    const node = outer?.type === "ambient_declaration" ? outer.firstNamedChild : outer;
    const name2 = node?.childForFieldName("name")?.text;
    if (!node || !name2) continue;
    const isClass = /^(abstract_)?class_declaration$/.test(node.type);
    const isWhole = isClass && node === outer && !seen.has(name2) && !given.has(name2);
    if (isClass || found.has(name2)) found.set(name2, isWhole ? membersOf(node) : null);
    seen.add(name2);
  }
  return found;
}
function repeated(root) {
  const count = /* @__PURE__ */ new Map();
  const add2 = (space, name2) => {
    if (name2) count.set(`${space} ${name2}`, (count.get(`${space} ${name2}`) ?? 0) + 1);
  };
  const specifiers = (node, type, space) => {
    for (const item of node.descendantsOfType(type)) add2(space, (item?.childForFieldName("alias") ?? item?.childForFieldName("name"))?.text);
  };
  for (const statement of root.namedChildren) {
    const node = statement?.type === "export_statement" ? statement.childForFieldName("declaration") ?? statement : statement;
    const name2 = node?.childForFieldName("name")?.text;
    if (node?.type === "import_statement") {
      specifiers(node, "import_specifier", "import");
      add2("import", node.namedChildren.find((child) => child?.type === "import_clause")?.namedChildren.find((child) => child?.type === "identifier")?.text);
    } else if (node?.type === "export_statement") specifiers(node, "export_specifier", "export");
    else if (/^(generator_)?function_declaration$/.test(node?.type ?? "")) add2("value", name2);
    else if (node?.type === "lexical_declaration") {
      for (const item of node.namedChildren) if (item?.childForFieldName("name")?.type === "identifier") add2("value", item.childForFieldName("name")?.text);
    } else if (/^(abstract_)?class_declaration$/.test(node?.type ?? "")) add2("value", name2), add2("type", name2);
    else if (node?.type === "type_alias_declaration") add2("type", name2);
    const body2 = /^(interface|type_alias)_declaration$/.test(node?.type ?? "") ? node?.childForFieldName("body") ?? node?.childForFieldName("value") : null;
    if (body2 && /^(interface_body|object_type)$/.test(body2.type)) {
      for (const member of body2.namedChildren) if (member?.type === "property_signature") add2(`${body2.id}`, `${name2}.${member.childForFieldName("name")?.text}`);
    }
  }
  return [...new Set([...count].filter(([, times]) => times > 1).map(([key]) => key.slice(key.indexOf(" ") + 1)))];
}
var BINDS = /_pattern$|^(infer_type|parameters|lambda_parameters|typed_parameter|pattern_list|as_pattern_target|dotted_name|aliased_import|global_statement|nonlocal_statement)$/;
var NAMES = /* @__PURE__ */ new Set(["identifier", "type_identifier", "shorthand_property_identifier", "shorthand_property_identifier_pattern"]);
var AT_TOP = /^(program|(export|expression)_statement|\w+_declaration|function_signature|internal_module|variable_declarator)$|_pattern$/;
function freeNames(root) {
  const used = /* @__PURE__ */ new Set();
  const bound = /* @__PURE__ */ new Set();
  const declared = /* @__PURE__ */ new Set();
  const around = [];
  const read = (node, { node: parent, target }) => {
    if (/^(import_specifier|import_clause|namespace_import|nested_type_identifier|jsx_namespace_name)$/.test(parent.type)) return;
    if (/^jsx_.*_element$/.test(parent.type) && /^[a-z]/.test(node.text)) return;
    const is = (field2) => parent.childForFieldName(field2)?.id === node.id;
    if (parent.type === "export_specifier") {
      if (is("name") && !around.at(-3)?.node.childForFieldName("source")) used.add(node.text);
      return;
    }
    if (parent.type === "keyword_argument" && is("name") || is("attribute")) return;
    const isParameter = parent.type === "type" && around.at(-2)?.node.type === "type_parameter" && around.at(-3)?.node.type.endsWith("_definition") === true;
    const isAsked = parent.type === "unary_expression" && parent.childForFieldName("operator")?.text === "typeof";
    const binds = isAsked || isParameter || target.type === "as_pattern_target" || node.type.endsWith("_pattern") || BINDS.test(parent.type) || is("pattern") || is("parameter") || is("name") && !parent.type.startsWith("jsx_") || /^(for_(in_)?statement|for_in_clause|(augmented_)?assignment)$/.test(parent.type) && is("left");
    (binds ? bound : used).add(node.text);
    if (binds && around.every((one) => AT_TOP.test(one.node.type))) declared.add(node.text);
  };
  const cursor = root.walk();
  walk: for (; ; ) {
    const above = around.at(-1);
    if (NAMES.has(cursor.nodeType)) {
      if (above) read(cursor.currentNode, above);
    } else if (cursor.nodeIsNamed) {
      const node = cursor.currentNode;
      if (cursor.gotoFirstChild()) {
        around.push({ node, target: above && /^(tuple|list)$/.test(node.type) ? above.target : node });
        continue;
      }
    }
    for (; ; ) {
      if (!around.length) break walk;
      if (cursor.gotoNextSibling()) break;
      cursor.gotoParent();
      around.pop();
    }
  }
  cursor.delete();
  return { free: [...used].filter((name2) => !bound.has(name2)), declared: [...declared] };
}
function requiredFields(body2) {
  if (!body2) return null;
  const fields = /* @__PURE__ */ new Set();
  for (const member of body2.namedChildren) {
    if (!member || member.type === "comment") continue;
    const key = plainKey(member);
    if (key === null) return null;
    if (!member.children.some((child) => child?.type === "?") && !(key in Object.prototype)) fields.add(key);
  }
  return fields;
}
var COMPONENT_TYPE = /^(React\.)?(FC|FunctionComponent)$/;
function signatures(root, shapes) {
  const bodies = /* @__PURE__ */ new Map();
  const functions = [];
  const overloaded = /* @__PURE__ */ new Set();
  const classes = /* @__PURE__ */ new Map();
  const textOf = (type) => type?.firstNamedChild?.text ?? "";
  const typesOf = (params) => new Map(params.map((param, i2) => [`(${i2})`, textOf(param?.childForFieldName("type"))]));
  for (const statement of root.namedChildren) {
    const value = statement?.type === "export_statement" ? statement.childForFieldName("value") : null;
    if (value?.type === "arrow_function" || value?.type === "function_expression") functions.push(["default", value]);
    const node = statement?.type === "export_statement" ? statement.childForFieldName("declaration") : statement;
    if (!node) continue;
    const name2 = node.childForFieldName("name")?.text;
    if (node.type === "interface_declaration" || node.type === "type_alias_declaration") {
      const body2 = node.childForFieldName("body") ?? node.childForFieldName("value");
      if (name2 && body2 && shapes.get(name2)?.of.length === 0) bodies.set(name2, body2);
    } else if (node.type === "function_signature") {
      if (name2) overloaded.add(name2);
    } else if (node.type === "function_declaration") {
      if (name2) functions.push([name2, node]);
    } else if (/^(abstract_)?class_declaration$/.test(node.type)) {
      if (name2) classes.set(name2, (node.childForFieldName("body")?.namedChildren ?? []).filter((member) => member?.childForFieldName("name")?.text === "constructor"));
    } else if (node.type === "lexical_declaration") {
      for (const declarator of node.namedChildren) {
        const id = declarator?.childForFieldName("name");
        const value2 = declarator?.childForFieldName("value");
        if (id?.type !== "identifier" || value2?.type !== "arrow_function" && value2?.type !== "function_expression") continue;
        const type = declarator?.childForFieldName("type");
        if (type && !COMPONENT_TYPE.test(type.firstNamedChild?.childForFieldName("name")?.text ?? "")) continue;
        functions.push([id.text, value2, type ?? void 0]);
      }
    }
  }
  const found = /* @__PURE__ */ new Map();
  for (const [name2, fn, declared] of functions) {
    if (overloaded.has(name2)) continue;
    const list = fn.childForFieldName("parameters")?.namedChildren.filter((child) => child !== null && child.type !== "comment" && child.childForFieldName("pattern")?.type !== "this");
    if (!list) continue;
    const params = [];
    for (const param of list) {
      const pattern = param.childForFieldName("pattern");
      if (param.type !== "required_parameter" || param.childForFieldName("value") || !pattern || pattern.type === "rest_pattern") break;
      params.push(pattern.type === "identifier" ? pattern.text : `argument ${params.length + 1}`);
    }
    const type = params.length ? list[0]?.childForFieldName("type")?.firstNamedChild : null;
    const ofType = (of) => of?.type === "object_type" ? requiredFields(of) : of?.type === "type_identifier" ? requiredFields(bodies.get(of.text)) : null;
    const props = declared ? ofType(declared.firstNamedChild?.childForFieldName("type_arguments")?.firstNamedChild) : ofType(type);
    found.set(name2, { params, props, max: list.some((param) => param.childForFieldName("pattern")?.type === "rest_pattern") ? Infinity : list.length, shape: { required: /* @__PURE__ */ new Set(), types: typesOf(list).set("()", textOf(fn.childForFieldName("return_type"))) } });
  }
  for (const [name2, makers] of classes) {
    const list = makers.length === 1 ? makers[0].childForFieldName("parameters")?.namedChildren.filter((child) => child?.type !== "comment") : void 0;
    if (list) found.set(name2, { params: [], props: null, shape: { required: /* @__PURE__ */ new Set(), types: typesOf(list) } });
  }
  for (const [name2, body2] of bodies) {
    const required = requiredFields(body2);
    const types = new Map(body2.namedChildren.map((member) => [member?.childForFieldName("name")?.text ?? "", member?.childForFieldName("type")?.firstNamedChild?.text ?? ""]));
    if (required) found.set(name2, { ...found.get(name2) ?? { params: [], props: null }, shape: { required, types } });
  }
  return found;
}
var SAME_FIELDS = /^(React\.)?(Readonly|Required|Promise|PropsWithChildren)$/;
function importedFields(root, imports) {
  const direct = /* @__PURE__ */ new Map();
  if (imports.length === 0 && !/\b(?:require|import)\b/.test(root.text)) return direct;
  const byName = new Map(imports.map((item) => [item.local, item]));
  const bindings = /* @__PURE__ */ new Map();
  const scopes = [];
  const inner = /* @__PURE__ */ new Map();
  const bound = /* @__PURE__ */ new Set();
  const bind = (id, binding) => {
    if (id?.type.endsWith("_pattern") && id.type !== "shorthand_property_identifier_pattern") {
      const part = id.childForFieldName("left") ?? id.childForFieldName("value");
      if (part) bind(part, binding);
      else for (const inner2 of id.namedChildren) {
        const isSpared = binding?.item?.imported === "*" && /assignment_pattern$/.test((inner2?.childForFieldName("value") ?? inner2)?.type ?? "");
        bind(inner2, id.type === "object_pattern" && inner2 && !isSpared ? fieldOf(binding, inner2.childForFieldName("key") ?? inner2.childForFieldName("left") ?? inner2) : null);
      }
    }
    if (id?.type !== "identifier" && id?.type !== "shorthand_property_identifier_pattern" && id?.type !== "this") return;
    bound.add(id.text);
    const scope = scopes.at(-1);
    if (!scope.has(id.text)) {
      scope.set(id.text, bindings.get(id.text) ?? null);
      if (scopes.length > 1) inner.set(id.text, (inner.get(id.text) ?? 0) + 1);
    }
    bindings.set(id.text, binding);
    values.clear();
  };
  const fieldOf = (of, key) => {
    if (!of || of.array || !/^(shorthand_)?property_identifier(_pattern)?$/.test(key?.type ?? "")) return null;
    if (of.item && of.at) (of.item.literals ??= []).push({ at: of.at, gives: [key.text], part: true });
    else if (of.item) (of.item.fields ??= []).push(key.text);
    return of.fields?.get(key.text) ?? null;
  };
  const elementOf = (list) => list?.array ? { ...list, array: false } : list?.at ? { ...list, at: [...list.at, "[]"] } : null;
  const imported = (name2) => name2?.type === "identifier" && !inner.get(name2.text) ? byName.get(name2.text) : void 0;
  const values = /* @__PURE__ */ new Map();
  const valueOf = (node) => {
    if (node?.type === "identifier" || node?.type === "this") return bindings.get(node.text) ?? null;
    if (node?.type === "new_expression") {
      const item = byName.get(node.childForFieldName("constructor")?.text ?? "");
      return item && item.imported !== "*" ? { item, array: false } : null;
    }
    if (!node || !/^(await|non_null|member|call)_expression$/.test(node.type)) return null;
    const known2 = values.get(node.id);
    if (known2 !== void 0) return known2;
    let value = null;
    if (node.type === "call_expression") {
      const callee = node.childForFieldName("function");
      if (callee?.type === "member_expression" && /^(filter|slice|sort|toSorted|reverse|toReversed)$/.test(callee.childForFieldName("property")?.text ?? "")) {
        const element = elementOf(valueOf(callee.childForFieldName("object")));
        value = element && { ...element, array: true };
      }
      const item = imported(callee);
      if (item && item.imported !== "*") value = { item, at: ["()"], array: false };
    } else {
      const member = node.type === "member_expression";
      const of = valueOf(member ? node.childForFieldName("object") : node.firstNamedChild);
      value = member ? !of?.array && of?.fields?.get(node.childForFieldName("property")?.text ?? "") || null : of;
    }
    values.set(node.id, value);
    return value;
  };
  const narrow = (node) => {
    const of = valueOf(node);
    if (!of || of.item?.imported === "*") return;
    while (node?.type === "member_expression") node = node.childForFieldName("object");
    bind(node ?? null, null);
  };
  const selves = /* @__PURE__ */ new Map();
  const elements = /* @__PURE__ */ new Map();
  const own = /* @__PURE__ */ new Map();
  for (const statement of root.namedChildren) {
    const node = statement?.type === "export_statement" ? statement.childForFieldName("declaration") : statement;
    const name2 = /^(interface|type_alias)_declaration$/.test(node?.type ?? "") ? node?.childForFieldName("name")?.text : void 0;
    const body2 = node?.childForFieldName("body") ?? node?.childForFieldName("value");
    if (!name2 || !body2) continue;
    if (!own.has(name2)) own.set(name2, []);
    for (const part of body2.type === "intersection_type" ? body2.namedChildren : [body2]) if (part) own.get(name2).push(part);
  }
  const known = /* @__PURE__ */ new Map();
  const fieldsIn = (bodies, fields) => {
    for (const member of bodies.flatMap((body2) => /^(interface_body|object_type)$/.test(body2.type) ? body2.namedChildren : [])) {
      if (member?.type === "property_signature") fields.set(member.childForFieldName("name")?.text ?? "", typeOf(member.childForFieldName("type")));
    }
    return { fields, array: false };
  };
  const typeOf = (type) => {
    if (type?.type === "type_annotation" || type?.type === "readonly_type" || type?.type === "parenthesized_type") return typeOf(type.firstNamedChild);
    if (type?.type === "object_type") return fieldsIn([type], /* @__PURE__ */ new Map());
    if (type?.type === "union_type") {
      const parts2 = type.namedChildren.filter((part) => !/^(null|undefined)$/.test(part?.text ?? ""));
      return parts2.length === 1 ? typeOf(parts2[0]) : null;
    }
    const array = type?.type === "array_type";
    const name2 = type?.type === "generic_type" ? type.childForFieldName("name")?.text ?? "" : "";
    if (array || /^(Readonly)?Array$/.test(name2)) {
      const one = typeOf(array ? type?.firstNamedChild : type?.childForFieldName("type_arguments")?.firstNamedChild);
      return one && !one.array ? { ...one, array: true } : null;
    }
    if (SAME_FIELDS.test(name2)) return typeOf(type?.childForFieldName("type_arguments")?.firstNamedChild);
    if (type?.type !== "type_identifier") return null;
    const item = byName.get(type.text);
    if (item) return { item, array: false };
    if (!known.has(type.text) && own.has(type.text)) {
      const fields = /* @__PURE__ */ new Map();
      known.set(type.text, { fields, array: false });
      fieldsIn(own.get(type.text), fields);
    }
    return known.get(type.text) ?? null;
  };
  const written = (value, item, at = []) => {
    if (value?.type === "parenthesized_expression") written(value.firstNamedChild, item, at);
    else if (value?.type === "array") for (const element of value.namedChildren) written(element, item, [...at, "[]"]);
    else if (value?.type === "object") {
      const gives = [];
      let whole = true;
      for (const member of value.namedChildren) {
        if (!member || member.type === "comment") continue;
        const key = member.type === "shorthand_property_identifier" ? member : member.childForFieldName("key") ?? (member.type === "method_definition" ? member.childForFieldName("name") : null);
        const name2 = key && /^(shorthand_property_identifier|property_identifier|string)$/.test(key.type) ? memberName(key) : null;
        if (name2 === null) whole = false;
        else gives.push(name2), written(member.childForFieldName("value"), item, [...at, name2]);
      }
      if (whole) (item.literals ??= []).push({ at, gives });
    }
  };
  const checked = (value, type) => {
    if (!type?.item) return;
    if (type.array && value?.type === "array") for (const element of value.namedChildren) written(element, type.item);
    else if (!type.array) written(value, type.item);
  };
  const returns = [];
  const unsure = /* @__PURE__ */ new Set();
  const stars = /* @__PURE__ */ new Set();
  const modules = [];
  const moduleOf = (from) => {
    const local = `import ${from}`;
    let item = byName.get(local);
    if (!item) {
      item = { local, imported: "*", from };
      byName.set(local, item);
      modules.push(item);
    }
    return item;
  };
  const without = /* @__PURE__ */ new Set();
  let maybe = 0;
  let filled = false;
  const cursor = root.walk();
  let depth = 0;
  const scoped = /* @__PURE__ */ new Set(["program", "statement_block", "catch_clause", "function_declaration", "function_expression", "generator_function_declaration", "generator_function", "arrow_function", "method_definition", "public_field_definition", "class_static_block", "for_in_statement", "function_type", "constructor_type", "function_signature", "method_signature", "abstract_method_signature", "call_signature", "construct_signature"]);
  walk: for (; ; ) {
    const kind = cursor.nodeType;
    if (depth && !maybe && !ALWAYS.test(kind)) maybe = depth;
    const part = SPARES.has(kind) ? spared(cursor.currentNode) : null;
    if (part) without.add(part.id);
    if (scoped.has(kind)) {
      scopes.push(/* @__PURE__ */ new Map());
      returns.push(/^(function|arrow|method|generator)_/.test(kind) ? typeOf(cursor.currentNode.childForFieldName("return_type")) : returns.at(-1) ?? null);
      if (OWN_THIS.test(kind)) {
        scopes.at(-1).set("this", bindings.get("this") ?? null);
        bindings.set("this", selves.get(cursor.currentNode.id) ?? null);
      }
    }
    if (kind === "required_parameter" || kind === "optional_parameter" || kind === "variable_declarator") {
      const node = cursor.currentNode;
      const type = node.childForFieldName("type");
      const binding = typeOf(type);
      const inferred = !type && kind === "required_parameter" ? elements.get(node.id) : null;
      const value = node.childForFieldName("value");
      const whole = scopes.length === 1 ? byName.get(node.childForFieldName("name")?.text ?? "") : void 0;
      bind(node.childForFieldName("pattern") ?? node.childForFieldName("name"), whole?.imported === "*" ? { item: whole, array: false } : binding ?? inferred ?? (type || kind !== "variable_declarator" ? null : valueOf(value)));
      if (/^(React\.)?useState$/.test(value?.childForFieldName("function")?.text ?? "")) bind(node.childForFieldName("name")?.firstNamedChild ?? null, typeOf(value?.childForFieldName("type_arguments")?.firstNamedChild));
      checked(value, binding);
    } else if (kind === "program") {
      for (const item of cursor.currentNode.namedChildren.flatMap((child) => /^(lexical|variable)_declaration$/.test(child?.type ?? "") ? child.namedChildren : [])) {
        const name2 = item?.childForFieldName("name") ?? null;
        const whole = byName.get(name2?.text ?? "");
        if (whole?.imported === "*") bind(name2, { item: whole, array: false });
      }
      for (const item of imports) if (item.imported === "*" && !bindings.has(item.local)) stars.add(item), bindings.set(item.local, { item, array: false });
    } else if (kind === "statement_block") {
      for (const child of cursor.currentNode.namedChildren) {
        for (const item of child?.type === "lexical_declaration" ? child.namedChildren : child?.type.endsWith("function_declaration") ? [child] : []) bind(item?.childForFieldName("name") ?? null, null);
      }
    } else if (kind === "class_body") {
      const fields = /* @__PURE__ */ new Map();
      for (const member of cursor.currentNode.namedChildren) {
        if (!member || isStaticMember(member)) continue;
        selves.set(member.id, { fields, array: false });
        const params = member.childForFieldName("name")?.text === "constructor" ? member.childForFieldName("parameters")?.namedChildren.filter(fieldModifier) : null;
        for (const field2 of params ?? (member.type === "public_field_definition" ? [member] : [])) {
          const [type, value] = [field2?.childForFieldName("type"), field2?.childForFieldName("value")];
          fields.set((field2?.childForFieldName("name") ?? field2?.childForFieldName("pattern"))?.text ?? "", type ? typeOf(type) : value?.type === "new_expression" ? valueOf(value) : null);
        }
      }
    } else if (kind === "catch_clause") {
      bind(cursor.currentNode.childForFieldName("parameter"), null);
    } else if (kind === "return_statement") {
      checked(cursor.currentNode.firstNamedChild, returns.at(-1));
    } else if (kind === "arrow_function") {
      const arrow = cursor.currentNode;
      const parameter = arrow.childForFieldName("parameter");
      const given = elements.get(arrow.id);
      const first = given && arrow.childForFieldName("parameters")?.firstNamedChild;
      if (parameter) bind(parameter, given ?? null);
      else if (first) elements.set(first.id, given);
      checked(arrow.childForFieldName("body"), returns.at(-1));
    } else if (kind === "for_in_statement") {
      const node = cursor.currentNode;
      const list = node.childForFieldName("operator")?.text === "of" ? valueOf(node.childForFieldName("right")) : null;
      bind(node.childForFieldName("left"), elementOf(list));
    } else if (kind === "member_expression") {
      const node = cursor.currentNode;
      const [object, property] = [node.childForFieldName("object"), node.childForFieldName("property")];
      const of = valueOf(object);
      fieldOf(of, property);
      const whole = !of && object?.type === "identifier" ? byName.get(object.text) : void 0;
      const needed = () => !without.has(node.id) && !isChained(node);
      if (whole && property) {
        (whole.members ??= []).push(property.text);
        if (!needed()) (whole.spared ??= []).push(property.text);
      }
      if (of?.item?.imported === "*" && !needed()) unsure.add(`${of.item.local}.${property?.text}`);
      let target = object;
      let isAwaited = false;
      while (target?.type === "parenthesized_expression") target = target.firstNamedChild;
      if (target?.type === "await_expression") {
        isAwaited = true;
        target = target.firstNamedChild;
        while (target?.type === "parenthesized_expression") target = target.firstNamedChild;
      }
      const isImport = target?.type === "call_expression" && target.childForFieldName("function")?.type === "import";
      if (property && needed() && (isImport ? isAwaited || inType(node) : !maybe && object?.type === "call_expression")) {
        direct.set(target.id, property.text);
      }
    } else if (kind === "nested_type_identifier" || kind === "nested_identifier") {
      const node = cursor.currentNode;
      const [object, property] = [node.childForFieldName("module") ?? node.childForFieldName("object"), node.childForFieldName("name") ?? node.childForFieldName("property")];
      const whole = object?.type === "identifier" ? byName.get(object.text) : void 0;
      if (whole && property) (whole.imported === "*" ? whole.fields ??= [] : whole.members ??= []).push(property.text);
    } else if (kind === "binary_expression") {
      const [left, operator, right] = ["left", "operator", "right"].map((field2) => cursor.currentNode.childForFieldName(field2));
      const item = operator?.type === "in" && left?.type === "string" && right?.type === "identifier" ? bindings.get(right.text)?.item ?? byName.get(right.text) : null;
      if (item) unsure.add(`${item.local}.${left.text.slice(1, -1)}`), (item.spared ??= []).push(left.text.slice(1, -1));
      if (operator?.type === "instanceof" || operator?.type === "in") narrow(operator.type === "in" ? right : left);
    } else if (kind === "assignment_expression") {
      const left = cursor.currentNode.childForFieldName("left");
      const item = left?.type === "identifier" ? bindings.get(left.text)?.item : null;
      if (item) unsure.add(item.local);
    } else if (NAMED.has(kind)) {
      const name2 = cursor.currentNode.childForFieldName("name") ?? cursor.currentNode.firstNamedChild;
      if (/identifier$/.test(name2?.type ?? "")) bound.add(name2.text);
    } else if (kind === "jsx_element") filled = cursor.currentNode.namedChildCount > 2;
    else if (kind === "jsx_self_closing_element" || kind === "jsx_opening_element" || kind === "call_expression" || kind === "new_expression") {
      const node = cursor.currentNode;
      const callee = node.childForFieldName("name") ?? node.childForFieldName("function") ?? node.childForFieldName("constructor");
      const item = imported(callee);
      const args2 = node.childForFieldName("arguments");
      const arrow = args2?.type === "arguments" ? args2.firstNamedChild : null;
      const method = callee?.childForFieldName("property")?.text ?? "";
      const slots = /^(map|filter|find|some|every|forEach|flatMap)$/.test(method) ? [0] : /^(sort|toSorted)$/.test(method) ? [0, 1] : method === "reduce" ? [1] : null;
      if (slots && arrow?.type === "arrow_function") {
        const element = elementOf(valueOf(callee?.childForFieldName("object")));
        if (element) {
          const params = arrow.childForFieldName("parameters")?.namedChildren.filter((child) => child && child.type !== "comment");
          if (params) {
            for (const index of slots) if (params[index]?.type === "required_parameter") elements.set(params[index].id, element);
          } else if (slots.includes(0)) elements.set(arrow.id, element);
        }
      }
      const then = (args2?.namedChildren ?? []).find((child) => child && child.type !== "comment");
      const from = method === "then" ? literalImport(callee?.childForFieldName("object")) : null;
      if (from && /^(arrow_function|function_expression)$/.test(then?.type ?? "")) {
        const whole = moduleOf(from);
        const parameter = then.childForFieldName("parameter");
        const first = then.childForFieldName("parameters")?.namedChildren.find((child) => child && child.type !== "comment");
        if (parameter) elements.set(then.id, { item: whole, array: false });
        else if (first) elements.set(first.id, { item: whole, array: false });
      }
      const known2 = args2?.namedChildren.filter(valueOf);
      const check = (callee?.childForFieldName("property") ?? callee)?.text ?? "";
      if (known2?.length && check !== "isArray" && (/^((is|has)[A-Z]|assert)/.test(check) || decides(node))) known2.forEach(narrow);
      const given = (args2 || kind === "call_expression" ? args2?.type === "arguments" ? args2.namedChildren : null : node.childrenForFieldName("attribute"))?.filter((child) => child?.type !== "comment");
      if (item && given && !given.some((child) => child?.type === "jsx_expression" || child?.type === "spread_element")) {
        if (kind === "call_expression") (item.calls ??= []).push(given.length);
        if (args2) given.forEach((value, i2) => written(value, item, [`(${i2})`]));
        else if (kind !== "new_expression") (item.jsx ??= []).push([...given.map((child) => child?.firstNamedChild ? memberName(child.firstNamedChild) : ""), ...filled && kind === "jsx_opening_element" ? ["children"] : []]);
      }
    }
    if (cursor.gotoFirstChild()) {
      depth++;
      continue;
    }
    for (; ; ) {
      if (scoped.has(cursor.nodeType)) {
        for (const [id, previous] of scopes.pop()) {
          bindings.set(id, previous);
          if (scopes.length) inner.set(id, inner.get(id) - 1);
        }
        values.clear();
        returns.pop();
      }
      if (maybe === depth) maybe = 0;
      if (depth === 0) break walk;
      if (cursor.gotoNextSibling()) break;
      cursor.gotoParent();
      depth--;
    }
  }
  cursor.delete();
  for (const item of imports) {
    if (!bound.has(item.local)) continue;
    delete item.members;
    if (item.imported !== "*") delete item.fields;
  }
  for (const { local } of stars) if (bound.has(local)) unsure.add(local);
  const supplied = new Set([...root.text.matchAll(SUPPLIED)].map(([, from]) => from));
  for (const item of supplied.size ? [...imports, ...modules] : []) if (supplied.has(item.from)) unsure.add(item.local), item.spared = item.members;
  for (const { local, from, fields } of [...imports, ...modules].filter((item) => item.imported === "*" && !unsure.has(item.local))) {
    for (const name2 of new Set(fields)) if (!unsure.has(`${local}.${name2}`)) imports.push({ local: local.includes(" ") ? `import ${from} ${name2}` : local, imported: name2, from });
  }
  return direct;
}
var SUPPLIED = /\b(?:declare\s+module|(?:vi|jest)\.(?:doMock|mock|unstable_mockModule)\((?:\s*import\()?)\s*['"]([^'"\n]+)['"]\)?\s*[,{]/g;
function spared(node) {
  if (/^(call|member|subscript)_expression$/.test(node.type)) {
    const on = node.childForFieldName("function") ?? node.childForFieldName("object");
    return on?.type === "member_expression" && isChained(node) ? on : null;
  }
  if (node.type === "binary_expression" && !/^(&&|\|\||\?\?)$/.test(node.childForFieldName("operator")?.text ?? "") && !/^(undefined|null)$/.test(node.childForFieldName("right")?.type ?? "")) return null;
  return node.childForFieldName("left") ?? node.childForFieldName("condition") ?? node.childForFieldName("argument") ?? node.firstNamedChild;
}
function inType(node) {
  for (let up = node.parent, child = node; up; child = up, up = up.parent) {
    if (up.type === "type_query" || up.type === "type_annotation" || up.type === "type_predicate_annotation" || up.type === "asserts_annotation" || up.type === "type_arguments" || up.type === "constraint" || up.type === "default_type" || up.type === "implements_clause") return true;
    if (up.type === "type_alias_declaration") return up.childForFieldName("value")?.id === child.id;
    if (up.type === "as_expression" || up.type === "satisfies_expression") {
      return up.namedChildren.filter((part) => part && part.type !== "comment").at(-1)?.id === child.id;
    }
    if (!/(?:_type|type_)/.test(up.type) && up.type !== "asserts") return false;
  }
  return false;
}
var isChained = (node) => node.children.some((child) => child?.type === "?." || child?.type === "optional_chain");
function literalImport(node) {
  if (node?.type !== "call_expression" || node.childForFieldName("function")?.type !== "import") return null;
  const parts2 = (node.childForFieldName("arguments")?.namedChildren ?? []).filter((child) => child && child.type !== "comment");
  const [argument, more] = parts2;
  if (argument?.type !== "string" || more) return null;
  return (argument.namedChildren.find((child) => child?.type === "string_fragment")?.text ?? argument.text.slice(1, -1)) || null;
}
var SPARES = /* @__PURE__ */ new Set(["call_expression", "member_expression", "subscript_expression", "binary_expression", "ternary_expression", "unary_expression", "parenthesized_expression", "assignment_expression"]);
var decides = (node) => {
  const up = node.parent;
  return !!up && (up.childForFieldName("condition")?.id === node.id || /^(&&|\|\|)$/.test(up.childForFieldName("operator")?.text ?? "") || /^(parenthesized|unary)_expression$/.test(up.type) && decides(up));
};
var OWN_THIS = /^((generator_)?function(_declaration|_expression)?|(method|public_field)_definition|class_static_block)$/;
var NAMED = /* @__PURE__ */ new Set(["class_declaration", "abstract_class_declaration", "class", "enum_declaration", "internal_module", "module", "function_expression", "generator_function", "import_alias", "type_alias_declaration", "interface_declaration", "type_parameter", "infer_type"]);
var ALWAYS = /^((member|call|new|assignment)_expression|arguments|object|pair|array|variable_declarator|(lexical|variable)_declaration|expression_statement)$/;
function isOnlyCalled(root, value) {
  const name2 = value?.text;
  if (value?.type !== "identifier" || !root.namedChildren.some((node) => /^(generator_)?function_declaration$/.test(node?.type ?? "") && node.childForFieldName("name")?.text === name2)) return false;
  const text = root.text;
  return root.descendantsOfType(["identifier", "shorthand_property_identifier", "shorthand_property_identifier_pattern"]).filter((node) => node?.text === name2 && !/^\s*\(/.test(text.slice(node.endIndex, node.endIndex + 20))).length === 1;
}
function commonNames(root) {
  const names = /* @__PURE__ */ new Set();
  const known = /* @__PURE__ */ new Set();
  const whole = [];
  const is = (node, name2) => node?.type === "identifier" && node.text === name2;
  const isExports = (node) => is(node, "exports") || node?.type === "member_expression" && is(node.childForFieldName("object"), "module") && node.childForFieldName("property")?.text === "exports";
  for (const node of root.descendantsOfType(["expression_statement", "member_expression", "binary_expression", "identifier", "shorthand_property_identifier"])) {
    if (node?.type === "expression_statement") {
      const all = node.firstNamedChild;
      let value = all;
      for (let left = value?.childForFieldName("left"); value?.type === "assignment_expression" && left && isExports(left); left = value?.childForFieldName("left")) {
        known.add(left.id);
        value = value.childForFieldName("right");
      }
      if (value === all) continue;
      while (value?.type === "assignment_expression") value = value.childForFieldName("right");
      if (value?.type !== "object") whole.push(value);
      for (const member of value?.type === "object" ? value.namedChildren : []) {
        const key = member?.childForFieldName("key") ?? member?.childForFieldName("name") ?? member;
        if (member?.type !== "comment") names.add(/^(shorthand_property_identifier|property_identifier|string)$/.test(key?.type ?? "") ? key.text.replace(/^(["'])(.*)\1$/, "$2") : "*");
      }
    } else if (node?.type === "member_expression") {
      const object = node.childForFieldName("object");
      const property = node.childForFieldName("property")?.text ?? "*";
      if (isExports(object)) names.add(property);
      if (isExports(object) || is(object, "module") && (property !== "exports" || known.has(node.id))) known.add(object.id);
    } else if (node?.type === "binary_expression") {
      for (const side of [node.childForFieldName("left"), node.childForFieldName("right")]) if (is(side, "module")) known.add(side.id);
    } else if (node && !known.has(node.id) && /^(module|exports)$/.test(node.text)) names.add("*");
  }
  if (whole.length > 1 || whole.length && !isOnlyCalled(root, whole[0])) names.add("*");
  for (const name2 of names) if (name2 in (whole.length ? Function.prototype : {})) names.delete(name2);
  return names;
}
var children = (node) => (node?.namedChildren ?? []).filter((child) => child !== null && child.type !== "comment" && child.type !== "line_continuation");
var isClosedExtra = (value) => {
  if (!value) return false;
  if (value.type === "string") return /^(["'])(forbid|ignore)\1$/.test(value.text);
  if (value.type === "attribute") return /^(?:[A-Za-z_]\w*\.)*Extra\.(forbid|ignore)$/.test(value.text);
  return false;
};
function hasModelConfig(value) {
  if (!value) return true;
  if (value.type === "call") {
    const callee = value.childForFieldName("function")?.text ?? "";
    const args2 = value.childForFieldName("arguments");
    if (!/(^|\.)ConfigDict$|^dict$/.test(callee) || args2?.type !== "argument_list") return true;
    return children(args2).some((arg) => {
      if (arg.type !== "keyword_argument") return true;
      const name2 = arg.childForFieldName("name")?.text ?? "";
      return name2 === "alias_generator" || name2 === "extra" && !isClosedExtra(arg.childForFieldName("value"));
    });
  }
  if (value.type === "dictionary") {
    return children(value).some((entry) => {
      if (entry.type !== "pair" || entry.childForFieldName("key")?.type !== "string") return true;
      const key = entry.childForFieldName("key").text.replace(/^(["'])(.*)\1$/, "$2");
      return key === "alias_generator" || key === "extra" && !isClosedExtra(entry.childForFieldName("value"));
    });
  }
  return true;
}
function hasModelConfigClass(definition) {
  const body2 = definition.childForFieldName("body");
  if (!body2 || children(definition.childForFieldName("superclasses")).length) return true;
  for (const statement of children(body2)) {
    const inner = statement.type === "expression_statement" ? children(statement)[0] : statement;
    if (inner?.type === "assignment") {
      const left = inner.childForFieldName("left");
      if (left?.type !== "identifier" || /^(alias_generator|fields)$/.test(left.text)) return true;
      if (left.text === "extra" && !isClosedExtra(inner.childForFieldName("right"))) return true;
    } else if (inner?.type !== "string" && inner?.type !== "pass_statement") return true;
  }
  return false;
}
var hasFieldAlias = (node) => node?.descendantsOfType("keyword_argument").some((arg) => /^(validation_|serialization_)?alias$/.test(arg?.childForFieldName("name")?.text ?? "")) ?? false;
function pythonFields(definition, decorators, isEnum = false, isModel = false, isPlain = false) {
  const body2 = definition.childForFieldName("body");
  if (!body2 || !isEnum && !isModel && children(definition.childForFieldName("superclasses")).length) return null;
  if (!decorators.every((item) => /^@\s*(dataclasses\.)?dataclass\s*(\(|$)/.test(item.text))) return null;
  if ((isPlain ? /__(new|getattr|getattribute|setattr|dict|slots)__|__class__\s*=[^=]|\b(setattr|vars|update_wrapper)\(/ : /__(init|new|getattr|getattribute|setattr|dict)__|\bsetattr\(/).test(body2.text)) return null;
  const fields = /* @__PURE__ */ new Set();
  let annotated = false;
  for (const statement of children(body2)) {
    const node = statement.type === "decorated_definition" ? statement.childForFieldName("definition") : statement;
    const inner = node?.type === "expression_statement" ? children(node)[0] : node;
    if (inner?.type === "assignment") {
      const left = inner.childForFieldName("left");
      if (left?.type !== "identifier" || inner.childForFieldName("right")?.type === "assignment") return null;
      if (isModel) {
        if (left.text === "model_config") {
          if (hasModelConfig(inner.childForFieldName("right"))) return null;
          fields.add("model_config()");
          continue;
        }
        if (hasFieldAlias(inner.childForFieldName("type")) || hasFieldAlias(inner.childForFieldName("right"))) return null;
      }
      const field2 = inner.childForFieldName("type") !== null;
      annotated ||= field2;
      fields.add(field2 ? left.text : `${left.text}()`);
    } else if (inner?.type === "function_definition" || inner?.type === "class_definition") {
      if (isModel && inner.type === "class_definition" && inner.childForFieldName("name")?.text === "Config" && hasModelConfigClass(inner)) return null;
      fields.add(`${inner.childForFieldName("name")?.text}()`);
      for (const item of inner.descendantsOfType("assignment")) {
        const set = /^self\.(\w+)$/.exec(item?.childForFieldName("left")?.text ?? "");
        if (set) fields.add(`${set[1]}()`);
      }
    } else if (inner?.type !== "string" && inner?.type !== "pass_statement") return null;
  }
  return annotated || isEnum || isPlain ? fields : null;
}
var PYTHON_VALUE = new Set(
  "as_integer_ratio bit_count bit_length capitalize casefold center conjugate count denominator encode endswith expandtabs find format format_map from_bytes imag index is_integer isalnum isalpha isascii isdecimal isdigit isidentifier islower isnumeric isprintable isspace istitle isupper join ljust lower lstrip maketrans numerator partition real removeprefix removesuffix replace rfind rindex rjust rpartition rsplit rstrip split splitlines startswith strip swapcase title to_bytes translate upper zfill".split(" ")
);
function pythonEnum(definition) {
  const names = pythonFields(definition, [], true);
  return names && new Set([...names].map((name2) => name2.replace("()", "")).filter((name2) => !name2.startsWith("_") && !PYTHON_VALUE.has(name2)));
}
function pythonMembers(definition) {
  const names = pythonFields(definition, [], false, false, true);
  return names && /* @__PURE__ */ new Set([...[...names].map((name2) => name2.replace("()", "")), ...[...definition.text.matchAll(/\bself\.([\p{L}\p{N}_]+)/gu)].map(([, name2]) => `${name2}?`)]);
}
function pythonSignature(definition, isMethod = false) {
  const args2 = [];
  let by;
  for (const param of children(definition.childForFieldName("parameters"))) {
    const name2 = param.childForFieldName("name") ?? (param.type === "typed_parameter" ? param.firstNamedChild : param);
    if (param.type === "positional_separator") for (const arg of args2) arg.by = "place";
    else if (param.type === "keyword_separator") by = "name";
    else if (name2?.type !== "identifier") return null;
    else args2.push({ name: name2.text, needed: !param.childForFieldName("value"), ...by && { by } });
  }
  if (isMethod) args2.shift();
  return { params: args2.filter((arg) => arg.needed && arg.by !== "name").map((arg) => arg.name), props: null, args: args2 };
}
function pythonConstructor(definition) {
  const bases = children(definition.childForFieldName("superclasses"));
  if (bases.some((base) => /(Enum|Flag)$/.test(base.text) || base.type === "keyword_argument" && !/=\s*(abc\.)?ABCMeta$/.test(base.text))) return null;
  const made = [];
  for (const statement of children(definition.childForFieldName("body"))) {
    const method = statement.type === "function_definition" ? statement.childForFieldName("name")?.text : void 0;
    if (method === "__init__") made.push(statement);
    else if (method ? method === "__new__" : statement.type !== "class_definition" && statement.firstNamedChild?.type !== "string" && /\bdef\s+__(init|new)__|\b__(init|new)__\s*=/.test(statement.text)) return null;
  }
  if (made.length === 1) return pythonSignature(made[0], true);
  return made.length || bases.length ? null : { params: [], props: null, args: [] };
}
var PYTHON_SCOPES = /* @__PURE__ */ new Set(["function_definition", "class_definition", "lambda", "list_comprehension", "set_comprehension", "dictionary_comprehension", "generator_expression"]);
var PYTHON_COLLECTIONS = /^(typing\.)?(list|set|frozenset|List|Set|FrozenSet|Sequence|Iterable|Iterator|Collection)$/;
var PYTHON_TUPLES = /^(?:(?:typing|builtins)\.)?(tuple|Tuple)$/;
function pythonTypeArgs(inner) {
  const parts2 = [];
  let depth = 0;
  let start2 = 0;
  let quote = "";
  for (let i2 = 0; i2 < inner.length; i2 += 1) {
    const c = inner[i2];
    if (quote) {
      if (c === quote && inner[i2 - 1] !== "\\") quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "[" || c === "(") depth += 1;
    else if (c === "]" || c === ")") depth -= 1;
    else if (c === "," && depth === 0) {
      parts2.push(inner.slice(start2, i2).trim());
      start2 = i2 + 1;
    }
  }
  parts2.push(inner.slice(start2).trim());
  return parts2;
}
function importedPythonFields(root, imports) {
  if (imports.length === 0) return;
  const top = { names: /* @__PURE__ */ new Map(), parent: null, isClass: false };
  let scope = top;
  const bind = (name2, value = null, where = scope) => {
    if (name2 === "self") where.self = false;
    if (name2) where.names.set(name2, where.names.has(name2) ? null : value);
  };
  const byName = /* @__PURE__ */ new Map();
  for (const item of imports) {
    const dotted = item.imported === "*" && item.from.startsWith(`${item.local}/`);
    const name2 = dotted ? item.from.replaceAll("/", ".") : item.local;
    if (!dotted || !top.names.has(item.local) || byName.has(name2)) bind(item.local, () => ({ item, is: "name" }));
    byName.set(name2, item);
  }
  const lookup = (name2, from) => {
    for (let at = from; at; at = at.parent) {
      if (at.isClass && at !== from) continue;
      const value = at.names.get(name2);
      if (value === void 0) continue;
      at.names.set(name2, null);
      const found = value?.() ?? null;
      for (const { names } of [at, from]) names.set(name2, found && (() => found));
      return found;
    }
    from.names.set(name2, null);
    return null;
  };
  const imported = (text, from) => {
    if (!/^[\w.]+$/.test(text) || lookup(text.split(".", 1)[0], from)?.is !== "name") return null;
    const known = byName.get(text);
    if (known) return known;
    const dot = text.lastIndexOf(".");
    const module2 = byName.get(text.slice(0, dot));
    if (dot < 0 || !module2) return null;
    const name2 = text.slice(dot + 1);
    const item = { local: text, imported: name2, from: module2.imported === "*" ? module2.from : `${module2.from}/${module2.imported}` };
    imports.push(item);
    byName.set(text, item);
    return item;
  };
  const typeOf = (raw, from, depth2) => {
    if (depth2 > 8) return null;
    let text = raw.trim();
    if (/^(["'])(.*)\1$/s.test(text)) text = text.slice(1, -1).trim();
    text = text.replace(/\s*\|\s*None$|^None\s*\|\s*/, "");
    const optional = /^(?:typing\.)?Optional\[(.*)\]$/s.exec(text);
    if (optional) return typeOf(optional[1], from, depth2 + 1);
    const generic = /^([\w.]+)\[(.*)\]$/s.exec(text);
    if (!generic) {
      const item2 = imported(text, from);
      return item2 && { item: item2, is: "one" };
    }
    const collection = generic[1];
    const args2 = pythonTypeArgs(generic[2]);
    if (/^(?:typing\.)?Annotated$/.test(collection) && args2.length > 1) return typeOf(args2[0], from, depth2 + 1);
    const many = PYTHON_COLLECTIONS.test(collection) || PYTHON_TUPLES.test(collection) && args2.length === 2 && args2[1] === "...";
    if (!many) return null;
    const item = typeOf(args2[0], from, depth2 + 1);
    return item?.is === "one" ? { item: item.item, is: "many" } : null;
  };
  const annotated = (node, from) => node ? typeOf(node.text, from, 0) : null;
  const selfField = (node, from) => {
    const object = node.childForFieldName("object");
    if (object?.type !== "identifier" || object.text !== "self") return null;
    const field2 = node.childForFieldName("attribute")?.text;
    if (!field2 || lookup(`self.${field2}?`, from)) return null;
    for (let at = from; at; at = at.parent) {
      if (at.isClass || at.self === false) return null;
      if (at.self && at.parent) {
        return at.parent.annotations?.has(field2) ? lookup(field2, at.parent) : null;
      }
    }
    return null;
  };
  const later = [];
  let caught = 0;
  const cursor = root.walk();
  let depth = 0;
  walk: for (; ; ) {
    const kind = cursor.nodeType;
    if (kind === "function_definition" || kind === "class_definition") bind(cursor.currentNode.childForFieldName("name")?.text);
    if (PYTHON_SCOPES.has(kind)) scope = { names: /* @__PURE__ */ new Map(), parent: scope, isClass: kind === "class_definition" };
    const here = scope;
    if (kind === "parameters" || kind === "lambda_parameters") {
      const params = children(cursor.currentNode);
      for (const param of params) {
        const name2 = param.childForFieldName("name") ?? (param.type === "identifier" ? param : param.firstNamedChild);
        const type = param.childForFieldName("type");
        if (name2?.type === "identifier") bind(name2.text, type && (() => annotated(type, here)));
        else bind(name2?.firstNamedChild?.text);
        if (kind === "parameters" && here.parent?.isClass && param === params[0] && name2?.text === "self") {
          const definition = cursor.currentNode.parent?.parent;
          here.self = definition?.type !== "decorated_definition" || !children(definition).some((part) => part.type === "decorator" && /^(?:builtins\.)?(?:staticmethod|classmethod)$/.test(part.firstNamedChild?.text ?? ""));
        }
      }
    } else if (kind === "assignment" || kind === "augmented_assignment" || kind === "for_statement" || kind === "for_in_clause") {
      const node = cursor.currentNode;
      const left = node.childForFieldName("left");
      const right = node.childForFieldName("right");
      if (left?.type !== "identifier") {
        if (left && left.type !== "attribute") for (const id of left.descendantsOfType("identifier")) bind(id?.text);
      } else if (kind === "assignment") {
        const type = node.childForFieldName("type");
        if (type) {
          if (here.isClass) (here.annotations ??= /* @__PURE__ */ new Set()).add(left.text);
          bind(left.text, () => annotated(type, here));
        } else if (right?.type === "call") {
          bind(left.text, () => {
            const item = imported(right.childForFieldName("function")?.text ?? "", here);
            return item && { item, is: "one" };
          });
        } else bind(left.text);
      } else if (kind !== "augmented_assignment" && (right?.type === "identifier" || right?.type === "attribute")) {
        bind(left.text, () => {
          const list = right.type === "identifier" ? lookup(right.text, here) : selfField(right, here);
          return list?.is === "many" ? { item: list.item, is: "one" } : null;
        });
      } else bind(left.text);
    } else if (kind === "named_expression") bind(cursor.currentNode.childForFieldName("name")?.text);
    else if (kind === "as_pattern_target") for (const id of cursor.currentNode.descendantsOfType("identifier")) bind(id?.text);
    else if ((kind === "import_statement" || kind === "import_from_statement") && scope !== top) {
      for (const item of cursor.currentNode.childrenForFieldName("name")) bind(item?.childForFieldName("alias")?.text ?? item?.text.split(".", 1)[0]);
    } else if (kind === "global_statement" || kind === "nonlocal_statement") {
      for (const id of children(cursor.currentNode)) for (let at = scope; at; at = at.parent) at.names.set(id.text, null);
    } else if (kind === "attribute") {
      const node = cursor.currentNode;
      const object = node.childForFieldName("object");
      const field2 = node.childForFieldName("attribute")?.text;
      if ((object?.type === "identifier" || object?.type === "attribute") && field2) {
        const isNeeded2 = node.startIndex >= caught && !field2.startsWith("_");
        later.push(() => {
          const value = object.type === "identifier" ? lookup(object.text, here) : selfField(object, here);
          if (isNeeded2 && value && value.is !== "many" && !lookup(`${object.text}?`, here) && !lookup(`${value.item.local}?`, here)) (value.item.reads ??= []).push(field2);
          if (value?.is === "one") (value.item.fields ??= []).push(field2);
          else if (value?.is === "name") {
            (value.item.members ??= []).push(field2);
            imported(`${object.text}.${field2}`, here);
          }
        });
      }
    } else if (kind === "try_statement" || kind === "with_statement") {
      const parts2 = children(cursor.currentNode);
      if (parts2.some((part) => /^(except|with)_clause$/.test(part.type) && /^[^:]*\bAttributeError\b/.test(part.text))) caught = Math.max(caught, parts2.find((part) => part.type === "block")?.endIndex ?? 0);
    } else if (kind === "match_statement") {
      const node = cursor.currentNode;
      const subjects = node.childrenForFieldName("subject");
      const hasClass = (pattern) => {
        if (!pattern) return false;
        if (pattern.type === "class_pattern") return true;
        if (pattern.type === "case_pattern" || pattern.type === "as_pattern" || pattern.type === "union_pattern") return children(pattern).some(hasClass);
        return false;
      };
      const clauses = children(node.childForFieldName("body")).filter((part) => part.type === "case_clause");
      const onePattern = (clause) => {
        const patterns = children(clause).filter((part) => part.type === "case_pattern");
        return patterns.length === 1 && children(patterns[0]).some(hasClass);
      };
      if (subjects.length === 1 && subjects[0] && clauses.some(onePattern)) {
        here.names.set(`${subjects[0].text}?`, () => ({ item: imports[0], is: "name" }));
      }
    } else if (kind === "comparison_operator") {
      const raw = cursor.currentNode.children.filter((child) => child && child.type !== "comment" && child.type !== "line_continuation");
      for (const [i2, part] of raw.entries()) {
        if (!part || part.type !== "call" || part.childForFieldName("function")?.text !== "type") continue;
        const adjacent = raw[i2 - 1]?.type === "is" || raw[i2 - 1]?.type === "==" || raw[i2 + 1]?.type === "is" || raw[i2 + 1]?.type === "==";
        if (!adjacent) continue;
        const list = part.childForFieldName("arguments");
        const args2 = list?.type === "argument_list" ? children(list) : [];
        if (args2.length === 1 && args2[0]) here.names.set(`${args2[0].text}?`, () => ({ item: imports[0], is: "name" }));
      }
    } else if (kind === "call") {
      const node = cursor.currentNode;
      const callee = node.childForFieldName("function")?.text ?? "";
      const list = node.childForFieldName("arguments");
      const args2 = list?.type === "argument_list" ? children(list) : [];
      if (/^(hasattr|getattr|setattr|isinstance)$/.test(callee) && args2[0]) here.names.set(`${args2[0].text}?`, () => ({ item: imports[0], is: "name" }));
      if (callee === "hasattr" && args2[0]?.type === "identifier") here.names.set(args2[0].text, null);
      else if (list?.type === "argument_list") {
        later.push(() => {
          const item = imported(callee, here);
          if (!item) return;
          const names = args2.filter((arg) => arg.type === "keyword_argument").map((arg) => arg.childForFieldName("name")?.text ?? "");
          if (names.length) (item.fields ??= []).push(...names);
          if (list.hasError || args2.some((arg) => arg.type === "list_splat" || arg.type === "dictionary_splat")) return;
          if (names.length) (item.named ??= []).push({ count: args2.length - names.length, names });
          else (item.calls ??= []).push(args2.length);
        });
      }
    }
    if (cursor.gotoFirstChild()) {
      depth++;
      continue;
    }
    for (; ; ) {
      if (PYTHON_SCOPES.has(cursor.nodeType)) scope = scope.parent ?? top;
      if (depth === 0) break walk;
      if (cursor.gotoNextSibling()) break;
      cursor.gotoParent();
      depth--;
    }
  }
  cursor.delete();
  for (const use of later) use();
}

// packages/graph/src/syntax.ts
var MAX_REFS = 500;
var MAX_TOGETHER = 5e4;
var MAX_NESTED = 10;
var named = (node) => (node?.namedChildren ?? []).filter((child) => child !== null && !child.type.endsWith("comment"));
var field = (node, name2) => node.childrenForFieldName(name2).filter((child) => child !== null && child.isNamed);
var emptyInfo = () => ({ symbols: [], imports: [], reexports: [], defaultExport: null, exportAliases: {} });
function namesUnder(node, pick) {
  const found = /* @__PURE__ */ new Set();
  const cursor = node.walk();
  const parents = [];
  const at = { type: "", parent: "", text: () => cursor.nodeText, field: () => cursor.currentFieldName };
  walk: while (found.size < MAX_REFS) {
    at.type = cursor.nodeType;
    at.parent = parents.at(-1) ?? "";
    const name2 = pick(at);
    if (name2) found.add(name2);
    if (name2 === null && cursor.gotoFirstChild()) {
      parents.push(at.type);
      continue;
    }
    for (; ; ) {
      if (parents.length === 0) break walk;
      if (cursor.gotoNextSibling()) break;
      cursor.gotoParent();
      parents.pop();
    }
  }
  cursor.delete();
  return found;
}
function symbolOf(name2, kind, range, refs, exported, first = range) {
  refs.delete(name2);
  return { name: name2, kind, startLine: first.startPosition.row + 1, endLine: range.endPosition.row + 1, exported, refs: [...refs], memberRefs: [] };
}

// packages/graph/src/go.ts
var PREDECLARED = new Set(
  "any bool byte comparable complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr true false iota nil append cap clear close complex copy delete imag len make max min new panic print println real recover _".split(" ")
);
var SCOPES = /* @__PURE__ */ new Set(["block", "if_statement", "for_statement", "expression_switch_statement", "type_switch_statement", "select_statement", "expression_case", "default_case", "communication_case", "func_literal"]);
var NAME = String.raw`[\p{L}_][\p{L}\p{N}_]*`;
var ONE = new RegExp(String.raw`^\*?(?:(${NAME})\.)?(${NAME})(?:\[.*\])?$`, "su");
var MANY = new RegExp(String.raw`^(?:\[[^\]]*\]|map\[[^[\]]*\])\*?(?:(${NAME})\.)?(${NAME})(?:\[.*\])?$`, "su");
var CHANNEL = new RegExp(String.raw`^(?:<-\s*)?chan(?=\s|\*)\s*\*?(?:(${NAME})\.)?(${NAME})(?:\[.*\])?$`, "su");
function initializerType(value) {
  if (!value) return void 0;
  const target = value.type === "unary_expression" && value.childForFieldName("operator")?.text === "&" ? value.childForFieldName("operand") : value;
  if (target?.type === "composite_literal") {
    const text = target.childForFieldName("type")?.text;
    return text && goType(text) ? text : void 0;
  }
  if (target?.type === "call_expression") {
    const fn = target.childForFieldName("function")?.text;
    const args2 = named(target.childForFieldName("arguments"));
    const arg = args2[0];
    if (fn === "make" && arg?.type === "channel_type") return arg.text;
    if (fn === "new" && args2.length === 1 && arg?.text && goType(arg.text) && !PREDECLARED.has(arg.text)) return arg.text;
  }
  return void 0;
}
function goType(text) {
  const [one, many, channel] = [ONE.exec(text), MANY.exec(text), CHANNEL.exec(text)];
  const found = one ?? many ?? channel;
  const sequence = many && text.startsWith("[") ? text.startsWith("[]") ? "slice" : "array" : void 0;
  return found && { of: found[1] ?? "", name: found[2], many: !one, ...channel && { channel: true }, ...sequence && { sequence } };
}
function parametersOf(list) {
  const all = named(list).map((parameter) => ({ parameter, names: field(parameter, "name").map((name2) => name2.text) }));
  if (!all.some(({ names }) => names.length)) return all;
  let first = [];
  return all.flatMap(({ parameter, names }) => {
    const type = names.length ? null : parameter.childForFieldName("type");
    if (type?.type === "type_identifier") return first.push(type.text), [];
    names.unshift(...first);
    first = [];
    return [{ parameter, names }];
  });
}
var MAX_STEPS = 6;
function extractGo(root, check) {
  const info2 = { ...emptyInfo(), open: [] };
  if (root.hasError) info2.broken = true;
  if (check === "imports") info2.uses = [];
  const uses = /* @__PURE__ */ new Map();
  let refs = /* @__PURE__ */ new Set();
  let memberRefs = /* @__PURE__ */ new Set();
  let scopes = [];
  const aliases = [];
  const lookup = (name2) => {
    for (let i2 = scopes.length - 1; i2 >= 0; i2--) {
      const value = scopes[i2].get(name2);
      if (value !== void 0) return value;
    }
    return void 0;
  };
  const bind = (name2, value = null) => {
    const scope = scopes.at(-1);
    if (name2 && scope && !scope.has(name2)) scope.set(name2, value);
  };
  const free = (name2) => !PREDECLARED.has(name2) && lookup(name2) === void 0;
  const use = (item, calls, literal2) => {
    if (!info2.uses) return;
    const key = [item.of, item.name, item.held, item.builtinAppend, ...item.steps ?? []].join("\n");
    if (!uses.has(key)) uses.set(key, item), info2.uses.push(item);
    if (calls !== void 0) (uses.get(key).calls ??= []).push(calls);
    if (literal2) (uses.get(key).literals ??= []).push(literal2);
  };
  const plain2 = (name2, calls) => {
    if (!free(name2)) return;
    if (refs.size < MAX_REFS) refs.add(name2);
    use({ of: "", name: name2 }, calls);
  };
  const qualified = (of, name2, calls) => {
    if (!free(of)) return;
    if (memberRefs.size < MAX_REFS) memberRefs.add(`${of}.${name2}`);
    use({ of, name: name2 }, calls);
  };
  const fieldOf = (value, name2, calls) => {
    if (!value || value.many || value.fields) return;
    const { of, held, steps, builtinAppend } = value;
    const builtin = builtinAppend ? { builtinAppend } : {};
    if (held || steps.length) use({ of, name: value.name, steps: [...steps, name2], ...held ? { held } : {}, ...builtin }, calls);
    else use({ of, name: `${value.name}.${name2}`, ...builtin }, calls);
  };
  const typed = (text) => {
    const type = text && info2.uses ? goType(text) : null;
    return type && free(type.of || type.name) ? { ...type, steps: [] } : null;
  };
  const anonymous = (type) => {
    if (!type || !info2.uses) return null;
    const many = /^(slice_type|array_type|implicit_length_array_type|map_type)$/.test(type.type);
    const bare = (child) => child?.type === "pointer_type" ? named(child)[0] : child;
    const struct = type.type === "struct_type" ? type : many ? bare(named(type).find((child) => ["struct_type", "pointer_type"].includes(child.type))) : void 0;
    if (struct?.type !== "struct_type") return null;
    const fields = /* @__PURE__ */ new Map();
    for (const member of named(named(struct)[0])) {
      if (member.type !== "field_declaration") continue;
      const text = member.childForFieldName("type")?.text;
      const value = text ? typed(text) : null;
      for (const id of field(member, "name")) fields.set(id.text, value);
    }
    const sequence = type.type === "slice_type" ? "slice" : many && type.type !== "map_type" ? "array" : void 0;
    return { of: "", name: "", many, ...sequence && { sequence }, fields, steps: [] };
  };
  const step = (value, to) => {
    if (!value || value.many) return null;
    if (value.fields) return value.fields.get(to) ?? null;
    return value.steps.length < MAX_STEPS ? { ...value, steps: [...value.steps, to] } : null;
  };
  const elementOf = (value) => value?.channel ? null : value?.many ? { ...value, many: false } : step(value, "[]");
  const received = (value) => value?.channel ? { ...value, many: false, channel: void 0 } : value?.held || value?.steps.length ? step(value, "<-") : null;
  const sliceOf = (value, appending = false) => {
    if (!value || value.many && (!value.sequence || appending && value.sequence !== "slice")) return null;
    const sliced = value.many ? { ...value, sequence: "slice" } : step(value, appending ? "append()" : "[:]");
    return appending && sliced ? { ...sliced, builtinAppend: true } : sliced;
  };
  const valueOf = (node) => {
    if (!info2.uses || !node) return null;
    switch (node.type) {
      case "identifier": {
        const value = lookup(node.text);
        return value !== void 0 ? value : free(node.text) ? { of: "", name: node.text, many: false, held: true, steps: [] } : null;
      }
      case "parenthesized_expression":
        return valueOf(named(node)[0]);
      case "unary_expression":
        return node.childForFieldName("operator")?.text === "<-" ? received(valueOf(node.childForFieldName("operand"))) : /^[&*]/.test(node.text) ? valueOf(node.childForFieldName("operand")) : null;
      case "composite_literal":
        return typed(node.childForFieldName("type")?.text) ?? anonymous(node.childForFieldName("type"));
      case "type_assertion_expression":
        return typed(node.childForFieldName("type")?.text);
      case "index_expression":
        return elementOf(valueOf(node.childForFieldName("operand")));
      case "slice_expression":
        return sliceOf(valueOf(node.childForFieldName("operand")));
      case "selector_expression": {
        const operand = node.childForFieldName("operand");
        const name2 = node.childForFieldName("field")?.text ?? "";
        if (operand?.type === "identifier" && free(operand.text)) return { of: operand.text, name: name2, many: false, held: true, steps: [] };
        return step(valueOf(operand), name2);
      }
      case "call_expression": {
        const callee = node.childForFieldName("function");
        if (callee?.type === "identifier" && callee.text === "append" && lookup(callee.text) === void 0) return sliceOf(valueOf(named(node.childForFieldName("arguments"))[0]), true);
        if (callee?.type === "identifier" && (callee.text === "new" || callee.text === "make") && lookup(callee.text) === void 0) return typed(named(node.childForFieldName("arguments"))[0]?.text);
        if (callee?.type !== "identifier" && callee?.type !== "selector_expression") return null;
        return callee.type === "identifier" && lookup(callee.text) !== void 0 ? null : step(valueOf(callee), "()");
      }
      default:
        return null;
    }
  };
  const scoped = (inside) => {
    scopes.push(/* @__PURE__ */ new Map());
    inside();
    scopes.pop();
  };
  const each = (node) => {
    for (const child of named(node)) visit(child);
  };
  const bindAll = (names, values, type) => {
    const known = names.map((_, i2) => type ? typed(type) : values.length === names.length || i2 === 0 ? valueOf(values[i2]) : null);
    names.forEach((name2, i2) => bind(name2.type === "identifier" ? name2.text : void 0, known[i2]));
  };
  const bindParameters = (list) => {
    if (list?.type !== "parameter_list") return;
    for (const { parameter, names } of parametersOf(list)) {
      const type = parameter.childForFieldName("type")?.text;
      const value = typed(parameter.type === "variadic_parameter_declaration" ? `[]${type}` : type);
      for (const name2 of names) bind(name2, value);
    }
  };
  const bindTypeParameters = (node) => {
    for (const parameter of named(node.childForFieldName("type_parameters"))) for (const name2 of field(parameter, "name")) bind(name2.text);
    const receiver = named(node.childForFieldName("receiver"))[0];
    if (receiver) for (const args2 of receiver.descendantsOfType("type_arguments")) for (const id of args2?.descendantsOfType("type_identifier") ?? []) bind(id?.text);
  };
  const literal = (body2, value, indexed) => {
    const items = named(body2);
    if (value && !value.many && !value.held && !value.steps.length && !value.fields && !indexed && items.length && items.every((item) => item.type !== "keyed_element")) use({ of: value.of, name: value.name }, void 0, { at: [], gives: items.length });
    for (const item of items) {
      const key = item.type === "keyed_element" ? named(item.childForFieldName("key"))[0] : null;
      const element = named(item.type === "keyed_element" ? item.childForFieldName("value") : item)[0];
      if (key?.type === "literal_value") literal(key, null, false);
      else if (key?.type === "identifier" && !indexed) fieldOf(value, key.text);
      else if (key) visit(key);
      if (element?.type === "literal_value") literal(element, elementOf(value), false);
      else if (element) visit(element);
    }
  };
  const callable = (node) => {
    scoped(() => {
      bindTypeParameters(node);
      const parts2 = ["receiver", "type_parameters", "parameters", "result"].map((part) => node.childForFieldName(part));
      for (const part of parts2) if (part) visit(part);
      for (const part of [parts2[0], parts2[2], parts2[3]]) bindParameters(part ?? null);
      each(node.childForFieldName("body"));
    });
  };
  const visit = (node) => {
    switch (node.type) {
      case "identifier":
      case "type_identifier":
        return plain2(node.text);
      case "qualified_type":
        return qualified(node.childForFieldName("package")?.text ?? "", node.childForFieldName("name")?.text ?? "");
      case "selector_expression":
      case "call_expression": {
        const call = node.type === "call_expression";
        const target = call ? node.childForFieldName("function") : node;
        const args2 = call ? named(node.childForFieldName("arguments")) : [];
        const calls = call && !args2.some((arg) => arg.type === "variadic_argument") && !(args2.length === 1 && args2[0]?.type === "call_expression") ? args2.length : void 0;
        if (target?.type === "identifier") plain2(target.text, calls);
        else if (target?.type === "selector_expression") {
          const operand = target.childForFieldName("operand");
          const name2 = target.childForFieldName("field")?.text ?? "";
          if (operand?.type === "identifier" && free(operand.text)) {
            plain2(operand.text);
            qualified(operand.text, name2, calls);
          } else if (operand) {
            fieldOf(valueOf(operand), name2, calls);
            visit(operand);
          }
        } else if (target) visit(target);
        if (call) {
          for (const type of field(node, "type_arguments")) visit(type);
          for (const arg of args2) visit(arg);
        }
        return;
      }
      case "composite_literal": {
        const type = node.childForFieldName("type");
        if (type) visit(type);
        return literal(node.childForFieldName("body"), typed(type?.text) ?? anonymous(type), /^(map_type|slice_type|array_type|implicit_length_array_type)$/.test(type?.type ?? ""));
      }
      case "short_var_declaration":
      case "receive_statement":
      case "range_clause": {
        const [left, right] = [node.childForFieldName("left"), node.childForFieldName("right")];
        if (right) visit(right);
        if (!node.children.some((child) => child?.type === ":=")) return each(left);
        const list = right?.type === "expression_list" ? named(right) : right ? [right] : [];
        const names = named(left);
        if (node.type !== "range_clause") return bindAll(names, list);
        const value = valueOf(list[0]);
        const element = names.length === 1 ? received(value) : elementOf(value);
        return names.forEach((name2, i2) => bind(name2.text, i2 === (names.length === 1 ? 0 : 1) ? element : null));
      }
      case "var_spec":
      case "const_spec": {
        const [type, value] = [node.childForFieldName("type"), node.childForFieldName("value")];
        if (type) visit(type);
        if (value) visit(value);
        return bindAll(field(node, "name"), node.type === "var_spec" ? named(value) : [], type?.text);
      }
      case "type_spec":
      case "type_alias":
        bind(node.childForFieldName("name")?.text);
        return scoped(() => {
          bindTypeParameters(node);
          for (const part of [node.childForFieldName("type_parameters"), node.childForFieldName("type")]) if (part) visit(part);
        });
      case "parameter_list":
        for (const { parameter } of parametersOf(node)) visit(parameter);
        return;
      case "parameter_declaration":
      case "variadic_parameter_declaration":
      case "type_parameter_declaration": {
        const type = node.childForFieldName("type");
        return type ? visit(type) : void 0;
      }
      case "func_literal":
        return callable(node);
      case "type_switch_statement":
        return scoped(() => {
          const alias = named(node.childForFieldName("alias"))[0]?.text;
          for (const part of [node.childForFieldName("initializer"), node.childForFieldName("value")]) if (part) visit(part);
          bind(alias);
          aliases.push(alias);
          for (const child of named(node)) if (child.type === "type_case" || child.type === "default_case") visit(child);
          aliases.pop();
        });
      case "type_case":
        return scoped(() => {
          const types = field(node, "type");
          const [alias, value] = [aliases.at(-1), types.length === 1 ? typed(types[0]?.text) : null];
          for (const type of types) visit(type);
          bind(alias, value);
          for (const child of named(node)) if (child.type === "statement_list") visit(child);
        });
      default:
        if (SCOPES.has(node.type)) scoped(() => each(node));
        else if (node.namedChildCount) each(node);
    }
  };
  const used = (inside) => {
    refs = /* @__PURE__ */ new Set();
    memberRefs = /* @__PURE__ */ new Set();
    scopes = [];
    if (check !== "exports") inside();
    return { refs: [...refs], memberRefs: [...memberRefs] };
  };
  const add2 = (name2, kind, range, { refs: refs2, memberRefs: memberRefs2 }, result2) => {
    const symbol = {
      name: name2,
      kind,
      startLine: range.startPosition.row + 1,
      endLine: range.endPosition.row + 1,
      exported: new RegExp("^\\p{Lu}", "u").test(name2.slice(name2.lastIndexOf(".") + 1)),
      refs: refs2.filter((ref) => ref !== name2),
      memberRefs: memberRefs2
    };
    if (result2) symbol.result = result2;
    if (name2 !== "_") info2.symbols.push(symbol);
  };
  const addAll = (names, kind, range, inside, result2) => {
    const all = used(inside);
    for (const [i2, name2] of names.entries()) add2(name2, kind, range, i2 * (all.refs.length + all.memberRefs.length) > MAX_TOGETHER ? { refs: [], memberRefs: [] } : all, result2);
  };
  const declareType = (spec, range) => {
    const name2 = spec.childForFieldName("name")?.text;
    const type = spec.childForFieldName("type");
    if (!name2 || !type) return;
    add2(name2, type.type === "interface_type" ? "interface" : "type", range, used(() => visit(spec)), goType(type.text)?.channel ? void 0 : own(spec, type.text));
    let open = spec.type === "type_alias" || goType(type.text)?.many === false && !PREDECLARED.has(type.text);
    const inner = (part) => () => {
      if (!check) scoped(() => (bindTypeParameters(spec), visit(part)));
    };
    for (const member of named(type.type === "struct_type" ? named(type)[0] : type.type === "interface_type" ? type : null)) {
      const names = field(member, "name");
      const memberType = member.childForFieldName("type");
      if (member.type === "method_elem") {
        add2(`${name2}.${names[0]?.text}`, "method", member, used(inner(member)), result(member));
        if (check === "exports") (info2.signatures ??= /* @__PURE__ */ new Map()).set(`${name2}.${names[0]?.text}`, asks(member));
      } else if (names.length && memberType) addAll(names.map((id) => `${name2}.${id.text}`), "field", member, inner(memberType), own(spec, memberType.text));
      else {
        open = true;
        const embedded = goType(memberType?.text ?? "");
        if (embedded && member.type === "field_declaration") add2(`${name2}.${embedded.name}`, "field", member, used(inner(member)));
      }
    }
    if (open) info2.open?.push(name2);
    if (check === "exports" && type.type === "struct_type") {
      const fields = named(named(type)[0]).flatMap((member) => field(member, "name").length ? field(member, "name").map((id) => id.text) : [goType(member.childForFieldName("type")?.text ?? "")?.name ?? "_"]);
      if (new Set(fields).size === fields.length) (info2.signatures ??= /* @__PURE__ */ new Map()).set(name2, { params: [], props: null, shape: { required: new Set(fields) } });
    }
  };
  const own = (node, type) => {
    const found = type ? goType(type) : null;
    const parameters = named(node.childForFieldName("type_parameters")).flatMap((parameter) => field(parameter, "name").map((name2) => name2.text));
    const receiver = /\[(.*)\]/s.exec(node.childForFieldName("receiver")?.text ?? "")?.[1]?.split(/[\s,]+/) ?? [];
    return found && ![...parameters, ...receiver].includes(found.name) ? type : void 0;
  };
  const result = (node) => {
    const given = node.childForFieldName("result");
    return own(node, given?.type === "parameter_list" ? parametersOf(given)[0]?.parameter.childForFieldName("type")?.text : given?.text);
  };
  const asks = (node) => {
    const params = [];
    for (const { parameter, names } of parametersOf(node.childForFieldName("parameters"))) {
      if (parameter.type !== "parameter_declaration") return { params, props: null, max: Infinity };
      for (const name2 of names.length ? names : ["_"]) params.push(name2 === "_" ? `argument ${params.length + 1}` : name2);
    }
    return { params, props: null, max: params.length };
  };
  for (const statement of named(root)) {
    if (statement.type === "package_clause") info2.package = named(statement)[0]?.text;
    else if (statement.type === "import_declaration") {
      for (const spec of statement.descendantsOfType("import_spec")) {
        const from = spec?.childForFieldName("path")?.text.slice(1, -1);
        if (from) info2.imports.push({ local: spec?.childForFieldName("name")?.text ?? "", imported: "*", from });
      }
    } else if (statement.type === "function_declaration" || statement.type === "method_declaration") {
      const name2 = statement.childForFieldName("name")?.text;
      const receiver = statement.type === "method_declaration" ? goType(named(statement.childForFieldName("receiver"))[0]?.childForFieldName("type")?.text ?? "") : null;
      if (!name2 || statement.type === "method_declaration" && !receiver) continue;
      const full = receiver ? `${receiver.name}.${name2}` : name2;
      add2(full, receiver ? "method" : "function", statement, used(() => callable(statement)), result(statement));
      if (check === "exports") (info2.signatures ??= /* @__PURE__ */ new Map()).set(full, asks(statement));
    } else if (statement.type === "type_declaration" || statement.type === "const_declaration" || statement.type === "var_declaration") {
      const specs = statement.descendantsOfType(["type_spec", "type_alias", "const_spec", "var_spec"]).filter((spec) => spec !== null);
      const direct = specs.filter((spec) => spec.parent?.id === statement.id || spec.parent?.type.endsWith("_spec_list") && spec.parent.parent?.id === statement.id);
      for (const spec of direct) {
        const range = direct.length === 1 ? statement : spec;
        if (spec.type.startsWith("type")) declareType(spec, range);
        else {
          const names = field(spec, "name").map((name2) => name2.text);
          let type = spec.childForFieldName("type")?.text;
          if (!type && names.length === 1 && spec.type === "var_spec") {
            const values = named(spec.childForFieldName("value"));
            if (values.length === 1) type = initializerType(values[0]);
          }
          addAll(names, "variable", range, () => visit(spec), type);
        }
      }
    }
  }
  if (check === "exports") {
    info2.namedExports = new Map(info2.symbols.map((symbol) => [symbol.name, null]));
    const names = [...info2.symbols.map((symbol) => symbol.name).filter((name2) => name2 !== "init"), ...info2.imports.filter((item) => item.local !== "_").map((item) => `${item.local} "${item.from}"`.trimStart())];
    const seen = /* @__PURE__ */ new Set();
    info2.repeated = [...new Set(names.filter((name2) => seen.has(name2) || !seen.add(name2)))];
  }
  const head = root.namedChildren.findIndex((child) => child?.type === "package_clause");
  const build = root.namedChildren.slice(0, Math.max(0, head)).map((child) => child?.text ?? "").filter((text) => /^\/\/\s*(go:build|\+build)\b/.test(text));
  if (build.length) info2.build = build.join("\n");
  if (info2.uses && build.some((line) => /\bignore\b|!go1\./.test(line))) info2.uses = [];
  return info2;
}

// packages/graph/src/resolve.ts
import { posix } from "node:path";
var byNamespace = (path) => /\.(java|cs)$/.test(path);
var packageFolder = (path) => posix.join(posix.dirname(path), "/");
function goPackage(from, specifier, modules = []) {
  const moduleOf = (path) => modules.find(({ dir }) => dir === "." || path.startsWith(`${dir}/`));
  let best = null;
  for (const item of moduleOf(from)?.sees ?? []) {
    if ((specifier === item[0] || specifier.startsWith(`${item[0]}/`)) && item[0].length > (best?.[0].length ?? 0)) best = item;
  }
  if (!best) return null;
  const folder = posix.join(best[1], specifier.slice(best[0].length), "/");
  return moduleOf(folder)?.dir === best[1] ? folder : null;
}
function rustModule(from, specifier, candidates, crates = []) {
  const first = (paths) => paths.map((path) => posix.normalize(path)).find((path) => candidates.has(path)) ?? null;
  const rootIn = (dir) => crates.find(([, file]) => posix.dirname(file) === dir && candidates.has(file))?.[1] ?? first([`${dir}/lib.rs`, `${dir}/main.rs`]);
  const isRoot = (file) => {
    if (/(^|\/)(lib|main|build)\.rs$/.test(file) || crates.some(([, root2]) => root2 === file)) return true;
    const dir = posix.dirname(file);
    if (!/(^|\/)(tests|examples|benches|bin)$/.test(dir)) return false;
    if (/(^|\/)src\/bin$/.test(dir)) return true;
    const parentDir = posix.dirname(dir);
    return !/(^|\/)src(\/|$)/.test(parentDir) || rootIn(posix.join(parentDir, "src")) !== null;
  };
  const child = (file, name2) => {
    const dir = isRoot(file) || file.endsWith("/mod.rs") ? posix.dirname(file) : file.slice(0, -3);
    return first([`${dir}/${name2}.rs`, `${dir}/${name2}/mod.rs`]);
  };
  const parent = (file) => {
    if (isRoot(file)) return null;
    const dir = posix.dirname(file.replace(/\/mod\.rs$/, ""));
    return first([`${dir}.rs`, `${dir}/mod.rs`]) ?? rootIn(dir);
  };
  const root = (file) => {
    if (isRoot(file)) return file;
    for (let dir = posix.dirname(file); ; dir = posix.dirname(dir)) {
      const found = rootIn(dir);
      if (found || dir === ".") return found;
    }
  };
  const [start2 = "", ...rest] = specifier.split("::");
  let at = start2 === "crate" ? root(from) : start2 === "self" ? from : start2 === "super" ? parent(from) : child(from, start2) ?? crates.find(([name2]) => name2 === start2)?.[1] ?? null;
  for (const part of rest) at = at && (part === "super" ? parent(at) : child(at, part));
  return at;
}
var COMPONENT = /\.(vue|svelte)$/i;
var EXTENSIONS = [".ts", ".tsx", ".d.ts", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs"];
var PLATFORMS = [".ios", ".android", ".native", ".web"];
var hasPlatformSuffix = (path) => /\.(?:ios|android|native|web)\.(?:[cm]?[jt]s|[jt]sx|d\.ts)$/.test(path);
var COMPILED_FROM = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };
function builtFrom(path) {
  const [, dir = "", format = "", source] = /^(|.*?\/)dist\/((?:esm|cjs)\/)?(.+?)(?:(?:\.d)?\.[cm]?[jt]sx?)?$/.exec(path) ?? [];
  return source ? [`${dir}src/`, dir].flatMap((root) => [.../* @__PURE__ */ new Set([root + format + source, root + source])]) : [];
}
var PYTHON_PACKAGES = new Set(
  "asyncio collections concurrent ctypes curses dbm email encodings ensurepip html http importlib json logging multiprocessing os pathlib pydoc_data re sqlite3 string sysconfig tkinter tomllib turtledemo unittest urllib venv wsgiref xml xmlrpc zipfile zoneinfo".split(" ")
);
var PYTHON_MODULES = new Set(
  "__future__ abc annotationlib antigravity argparse array ast atexit base64 bdb binascii bisect builtins bz2 cProfile calendar cmath cmd code codecs codeop colorsys compileall configparser contextlib contextvars copy copyreg csv dataclasses datetime decimal difflib dis doctest enum errno faulthandler fcntl filecmp fileinput fnmatch fractions ftplib functools gc genericpath getopt getpass gettext glob graphlib grp gzip hashlib heapq hmac imaplib inspect io ipaddress itertools keyword linecache locale lzma mailbox marshal math mimetypes mmap modulefinder msvcrt netrc nt ntpath nturl2path numbers opcode operator optparse pdb pickle pickletools pkgutil platform plistlib poplib posix posixpath pprint profile pstats pty pwd py_compile pyclbr pydoc pyexpat queue quopri random readline reprlib resource rlcompleter runpy sched secrets select selectors shelve shlex shutil signal site smtplib socket socketserver sre_compile sre_constants sre_parse ssl stat statistics stringprep struct subprocess symtable sys syslog tabnanny tarfile tempfile termios textwrap this threading time timeit token tokenize trace traceback tracemalloc tty turtle types typing unicodedata uuid warnings wave weakref webbrowser winreg winsound zipapp zipimport zlib".split(" ")
);
function pythonModule(name2) {
  const [, dots = "", rest = ""] = /^(\.*)(.*)$/.exec(name2.replace(/[\s\\]/g, "")) ?? [];
  return (dots.length > 1 ? "../".repeat(dots.length - 1) : dots && "./") + rest.replaceAll(".", "/");
}
function besideScript(from, specifier, has, declares) {
  const cut = specifier.lastIndexOf("/");
  const module2 = specifier.slice(0, Math.max(0, cut));
  if (!from.endsWith(".py") || !(PYTHON_MODULES.has(module2) || PYTHON_PACKAGES.has(module2))) return null;
  const [file, init2] = [`${module2}.py`, "__init__.py"].map((name2) => posix.join(posix.dirname(from), name2));
  return file !== from && declares(file, specifier.slice(cut + 1)) && !has(init2) ? file : null;
}
function resolveAmong(from, specifier, candidates, aliases, known = candidates, sure = false, platforms = true) {
  return resolveAllAmong(from, specifier, candidates, aliases, known, sure, platforms)[0] ?? null;
}
function resolveAllAmong(from, specifier, candidates, aliases, known = candidates, sure = false, platforms = true) {
  if (from.endsWith(".go")) {
    const folder = goPackage(from, specifier, aliases.modules);
    return folder ? [folder] : [];
  }
  if (from.endsWith(".rs")) {
    const mod = rustModule(from, specifier, candidates, aliases.crates);
    return mod ? [mod] : [];
  }
  if (byNamespace(from)) return [];
  const first = (path) => {
    const extension = EXTENSIONS.find((extension2) => candidates.has(path + extension2));
    return extension && path + extension;
  };
  const bases = [];
  const python = from.endsWith(".py");
  if (specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../")) {
    const base = posix.join(posix.dirname(from), specifier);
    if ((EXTENSIONS.includes(posix.extname(from)) || COMPONENT.test(from)) && /\/$|(?:^|\/)\.\.?$/.test(specifier)) {
      if (base === ".." || base.startsWith("../")) return [];
      const found = [];
      const add2 = (file) => {
        if (file && !found.includes(file)) found.push(file);
      };
      add2(first(posix.join(base, "index")));
      if (platforms) {
        for (const platform of PLATFORMS) {
          add2(first(posix.join(base, `index${platform}`)));
        }
      }
      return found;
    }
    bases.push(base);
  } else if (python) {
    if (PYTHON_MODULES.has(specifier) || PYTHON_PACKAGES.has(specifier.split("/", 1)[0])) return [];
    const own = posix.dirname(from);
    const dirs = ["."];
    for (let dir = own; dir !== "."; dir = posix.dirname(dir)) if (!known.has(`${dir}/__init__.py`)) dirs.splice(-1, 0, dir);
    if (dirs[0] === own) dirs.push(dirs.shift());
    bases.push(...dirs.flatMap((dir) => [posix.join(dir, specifier), posix.join(dir, "src", specifier)]));
    if (aliases.projects) {
      const parts2 = specifier.split("/");
      const name2 = parts2[0];
      let project;
      for (let i2 = parts2.length; i2 > 0 && !project; i2--) {
        const key = parts2.slice(0, i2).join("/");
        if (Object.hasOwn(aliases.projects, key)) project = aliases.projects[key];
      }
      if (project) {
        const near = dirs.flatMap((dir) => [posix.join(dir, name2), posix.join(dir, "src", name2)]);
        if (![...near, ...bases].some((path) => known.has(`${path}.py`) || known.has(`${path}/__init__.py`))) bases.push(posix.join(project, specifier));
      }
    }
  } else {
    const { paths, baseUrl } = aliases.nested?.find(([dir]) => from.startsWith(`${dir}/`))?.[1] ?? aliases;
    const fits = (alias) => (alias.exact ? specifier === alias.prefix : specifier.length >= alias.prefix.length + alias.suffix.length) && specifier.startsWith(alias.prefix) && specifier.endsWith(alias.suffix);
    const follow = (among) => {
      for (const alias of among) {
        if (sure && alias.guess || !fits(alias)) continue;
        const star = specifier.slice(alias.prefix.length, specifier.length - alias.suffix.length);
        for (const target of alias.targets) bases.push(posix.normalize(target.replace("*", star)));
      }
    };
    follow(paths);
    if (baseUrl !== null) bases.push(posix.join(baseUrl, specifier));
    const name2 = /^(@[^/]+\/)?[^/]+/.exec(specifier)?.[0] ?? "";
    const asked = aliases.published?.get(name2);
    let asks = posix.dirname(from);
    while (asked && asks !== "." && !asked.has(asks)) asks = posix.dirname(asks);
    if (aliases.packages && Object.hasOwn(aliases.packages, name2) && !asked?.get(asks)) follow(aliases.packages[name2]);
    const own = specifier.startsWith("#") ? aliases.imports?.find(([dir]) => dir === "." || from.startsWith(`${dir}/`))?.[1].find(fits) : void 0;
    if (own) follow([own]);
  }
  if (!python && !sure) bases.push(...bases.flatMap(builtFrom));
  for (const base of bases) {
    const clean = posix.normalize(base).replace(/^\.\//, "").replace(/\/$/, "");
    if (!clean || clean === "." || clean.startsWith("../")) continue;
    if (python) {
      const file = [`${clean}/__init__.py`, `${clean}.py`].find((path) => candidates.has(path));
      if (file) return [file];
      continue;
    }
    const found = [];
    const add2 = (file) => {
      if (file && !found.includes(file)) found.push(file);
    };
    const extension = posix.extname(clean);
    const compiledFrom = COMPILED_FROM[extension] ?? [];
    if (candidates.has(clean)) add2(clean);
    else {
      const direct = first(clean);
      if (direct) add2(direct);
      else {
        const compiled = compiledFrom.map((source) => clean.slice(0, -extension.length) + source).find((file) => candidates.has(file));
        add2(compiled ?? first(`${clean}/index`));
      }
    }
    if (platforms) {
      if (!PLATFORMS.some((p) => clean.endsWith(p)) && !EXTENSIONS.some((ext) => clean.endsWith(ext))) {
        for (const platform of PLATFORMS) {
          add2(first(clean + platform) ?? first(`${clean}/index${platform}`));
        }
      } else if (compiledFrom.length) {
        const stem = clean.slice(0, -extension.length);
        if (!PLATFORMS.some((p) => stem.endsWith(p))) {
          for (const platform of PLATFORMS) {
            add2(compiledFrom.map((source) => stem + platform + source).find((file) => candidates.has(file)));
          }
        }
      }
    }
    if (found.length) return found;
  }
  return [];
}

// packages/graph/src/model.ts
var shapeOf = (label) => label.replace(/\((.*)\)$/s, (_, params) => `/${params ? params.split(", ").length : 0}`);
var TOP_LEVEL = "(top level)";
var nodeId = (path, symbol) => symbol ? `${path}#${symbol}` : path;
function splitNodeId(id) {
  const hash = id.indexOf("#", id.lastIndexOf("/") + 1);
  return hash < 0 ? { path: id, symbol: "" } : { path: id.slice(0, hash), symbol: id.slice(hash + 1) };
}
function listElement(text) {
  const type = text.replace(/\s+/g, "").replace(/\?$/, "");
  const inner = type.endsWith("[]") ? type.slice(0, -2) : /^(?:List|IReadOnlyList|IList|IEnumerable|ArrayList|Iterable)<(.+)>$/.exec(type)?.[1];
  return inner && new RegExp("^\\p{Lu}[\\w$]*(\\.\\p{Lu}[\\w$]*)*$", "u").test(inner) ? inner : null;
}
var rootSymbol = (symbol) => symbol.split(".", 1)[0] ?? symbol;
function outermost(info2) {
  const names = new Set(info2.symbols.map((symbol) => symbol.name));
  return [...names].filter((name2) => !name2.includes(".") || !names.has(rootSymbol(name2)));
}
var symbolsOverlap = (a, b) => a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);
var isRead = ({ scripts }, first, last = first) => !scripts || scripts.some(([from, to]) => from <= first && last <= to);
var MAX_LINES_PER_RANGE = 5e3;
function symbolsAt(info2, ranges, limit = 24) {
  const found = /* @__PURE__ */ new Set();
  for (const [start2, end] of ranges) {
    const last = Math.min(end, start2 + MAX_LINES_PER_RANGE);
    for (let line = start2; line <= last; line++) {
      let best = [];
      for (const symbol of info2.symbols) {
        if (symbol.startLine > line || line > symbol.endLine) continue;
        const wider = best[0] ? symbol.endLine - symbol.startLine - (best[0].endLine - best[0].startLine) : -1;
        if (wider < 0) best = [symbol];
        else if (wider === 0 && !symbol.name.includes(".")) best.push(symbol);
      }
      if (!best.length && isRead(info2, line)) found.add(TOP_LEVEL);
      for (const symbol of best) found.add(symbol.name);
    }
  }
  const names = [...found].filter((name2) => name2 !== TOP_LEVEL);
  if (found.has(TOP_LEVEL)) names.push(TOP_LEVEL);
  return names.slice(0, limit);
}

// packages/graph/src/rust.ts
var ITEMS = {
  function_item: "function",
  function_signature_item: "function",
  struct_item: "class",
  union_item: "class",
  enum_item: "enum",
  trait_item: "interface",
  type_item: "type",
  associated_type: "type",
  const_item: "variable",
  static_item: "variable",
  mod_item: "namespace",
  macro_definition: "function"
};
var PRELUDE = new Set(
  "Self Option Some None Result Ok Err Vec String Box ToOwned ToString Copy Send Sized Sync Unpin Drop Fn FnMut FnOnce AsyncFn AsyncFnMut AsyncFnOnce AsMut AsRef From Into TryFrom TryInto Iterator Extend IntoIterator DoubleEndedIterator ExactSizeIterator FromIterator Future IntoFuture Default Clone Eq Ord PartialEq PartialOrd Debug Hash drop size_of size_of_val align_of align_of_val".split(" ")
);
var capital = (name2) => new RegExp("^\\p{Lu}", "u").test(name2 ?? "");
function usePaths(node, before) {
  if (!node) return [];
  const parts2 = (path) => path ? path.text.replace(/\s+/g, "").split("::").filter(Boolean) : [];
  switch (node.type) {
    case "use_list":
      return named(node).flatMap((item) => usePaths(item, before));
    case "scoped_use_list":
      return usePaths(node.childForFieldName("list"), [...before, ...parts2(node.childForFieldName("path"))]);
    case "use_wildcard":
      return [{ path: [...before, ...parts2(named(node)[0]), "*"], local: "*" }];
    case "use_as_clause":
      return usePaths(node.childForFieldName("path"), before).map(({ path }) => ({ path, local: node.childForFieldName("alias")?.text ?? "" }));
    default: {
      const path = [...before, ...parts2(node)];
      if (path.length > 1 && path.at(-1) === "self") path.pop();
      return [{ path, local: path.at(-1) ?? "" }];
    }
  }
}
function extractRust(root, check) {
  const info2 = emptyInfo();
  if (root.hasError) info2.broken = true;
  const locals = /* @__PURE__ */ new Map();
  const unclear = /* @__PURE__ */ new Set();
  let repoGlob = false;
  const globs = /* @__PURE__ */ new Map();
  const exportedGlobs = [];
  const seen = /* @__PURE__ */ new Set();
  const bring = (path, local) => {
    const type = path.findIndex(capital);
    const whole = type >= 0 && type < path.length - 1 ? path.slice(0, type + 1) : path;
    if (whole.length > 1 && !/^(std|core|alloc)$/.test(whole[0])) info2.imports.push({ local, imported: whole.at(-1), from: whole.slice(0, -1).join("::") });
    return whole;
  };
  const modules = root.descendantsOfType("mod_item").filter((node) => node !== null).reverse();
  const around = [];
  const modulesAround = (node) => {
    const leave = (at) => {
      while (around.length && around.at(-1).endIndex <= at) around.pop();
    };
    while (modules.length && modules.at(-1).startIndex < node.startIndex) {
      leave(modules.at(-1).startIndex);
      around.push(modules.pop());
    }
    leave(node.startIndex);
    return around.length;
  };
  const fromFile = (path, depth) => {
    let up = 0;
    while (path[up] === "super") up++;
    if (!up || !depth) return path;
    return up <= depth ? ["self", ...path.slice(up)] : path.slice(depth);
  };
  for (const node of root.descendantsOfType("use_declaration")) {
    if (!node) continue;
    const depth = modulesAround(node);
    const isPublic = !depth && named(node).some((child) => child.type === "visibility_modifier");
    for (const { path, local } of usePaths(node.childForFieldName("argument"), [])) {
      const whole = bring(fromFile(path, depth), local);
      if (!depth && local === "*" && !/^(std|core|alloc)$/.test(whole[0] ?? "")) repoGlob = true;
      if (!depth && local === "*") globs.set(path.join(), path.slice(0, -1));
      if (check === "exports" && local === "*" && node.parent?.type === "source_file") exportedGlobs.push({ parts: path.slice(0, -1), public: isPublic });
      if (local !== "*" && (whole.length > 1 || whole[0] !== local) && !(depth && check === "imports")) {
        if (locals.has(local) && locals.get(local)?.join() !== whole.join()) unclear.add(local);
        locals.set(local, whole);
      }
      if (whole.length > 1 && isPublic) info2.reexports.push({ exported: local, imported: whole.at(-1), from: whole.slice(0, -1).join("::") });
    }
  }
  const refs = (node, depth) => {
    const pick = ({ type, parent, text, field: field2 }) => {
      if (type === "identifier" || type === "type_identifier") return /_(item|variant)$|^associated_type$/.test(parent) && field2() === "name" ? "" : text();
      if (type !== "scoped_identifier" && type !== "scoped_type_identifier") return null;
      if (parent === type) return null;
      const written = text().replace(/\s+/g, "");
      if (!/^[\w:]+$/.test(written)) return null;
      const path = written.split("::").filter(Boolean);
      const [first = "", ...rest] = path;
      if (first === "Self") return "";
      if (capital(first)) return first;
      const known = locals.get(first);
      const local = depth ? `${written} ${depth}` : written;
      if (!seen.has(local)) {
        seen.add(local);
        bring(known ? [...known, ...rest] : fromFile(path, depth), local);
      }
      return local;
    };
    return namesUnder(node, pick);
  };
  let of = /* @__PURE__ */ new Set();
  const types = new Set(named(root).flatMap((node) => /^(struct|union|enum|trait|type)_item$/.test(node.type) ? [node.childForFieldName("name")?.text] : []));
  const items = (body2, owner, depth, open) => {
    if (owner.split(".").length > MAX_NESTED) return;
    let first;
    for (const node of named(body2)) {
      if (node.type === "attribute_item") {
        first ??= node;
        continue;
      }
      const start2 = first ?? node;
      first = void 0;
      const add2 = (name3, kind2, range = node, from = start2) => {
        const symbol = symbolOf(name3, kind2, range, check ? /* @__PURE__ */ new Set() : /* @__PURE__ */ new Set([...of, ...refs(range, depth)]), open || range.namedChildren.some((child) => child?.type === "visibility_modifier"), from);
        const result = /^(function(_signature)?|const|static)_item$|^field_declaration$/.test(range.type) ? (range.childForFieldName("return_type") ?? range.childForFieldName("type"))?.text : void 0;
        if (result) symbol.result = result;
        info2.symbols.push(symbol);
      };
      if (node.type === "foreign_mod_item") items(node.childForFieldName("body"), owner, depth, open);
      if (node.type === "impl_item") {
        const type = /^(?:&\s*(?:'\w+\s*)?(?:mut\s+)?)?(?:\w+\s*::\s*)*(\w+)/.exec(node.childForFieldName("type")?.text ?? "")?.[1];
        if (!type) continue;
        const trait = node.childForFieldName("trait")?.text.replace(/<.*/s, "").split("::").at(-1)?.trim();
        if (trait) ((info2.bases ??= {})[type] ??= []).push(trait);
        const name3 = owner ? `${owner}.${type}` : type;
        if (owner || types.has(type)) add2(name3, "class");
        else of = refs(node.childForFieldName("type"), depth);
        items(node.childForFieldName("body"), name3, depth, node.childForFieldName("trait") !== null);
        of = /* @__PURE__ */ new Set();
        continue;
      }
      const kind = ITEMS[node.type];
      const own = node.childForFieldName("name")?.text;
      if (!kind || !own) continue;
      const name2 = owner ? `${owner}.${own}` : own;
      const inner = node.childForFieldName("body");
      if (node.type === "mod_item" && !inner) {
        info2.imports.push({ local: own, imported: "*", from: `self::${own}` });
        continue;
      }
      add2(name2, kind === "function" && owner && /^(impl|trait)_item$/.test(node.parent?.parent?.type ?? "") ? "method" : kind);
      if (node.type === "mod_item") items(inner, name2, depth + 1, false);
      else if (node.type === "trait_item") items(inner, name2, depth, true);
      else if (inner && /^(struct|union|enum)_item$/.test(node.type)) {
        let above;
        for (const part of named(inner)) {
          if (part.type === "attribute_item") {
            above ??= part;
            continue;
          }
          const partName = part.childForFieldName("name")?.text;
          if (partName) add2(`${name2}.${partName}`, "field", part, above ?? part);
          above = void 0;
        }
      }
    }
  };
  items(root, "", 0, false);
  if (check === "exports") {
    if (exportedGlobs.length) info2.rustGlobs = exportedGlobs.map(({ parts: parts2, public: visible }) => ({
      from: parts2.join("::"),
      public: visible,
      ...parts2.some(capital) || locals.has(parts2[0] ?? "") ? { uncertain: true } : {}
    }));
    exportsOf(root, info2, locals);
  }
  if (check === "imports") usesOf(root, info2, locals, unclear, repoGlob, [...globs.values()]);
  return info2;
}
var PLAIN = /^(derive|doc|allow|expect|warn|deny|cfg|repr|non_exhaustive|must_use|serde|error|default|Debug|Clone|Copy|PartialEq|Eq|PartialOrd|Ord|Hash|Default|Serialize|Deserialize|Error|thiserror)$/;
var paramsOf = (list) => named(list).flatMap((param) => param.type === "self_parameter" ? ["self"] : param.type === "parameter" ? [param.childForFieldName("pattern")?.text.replace(/,\s*/g, " ") ?? "_"] : []);
function membersOf2(node) {
  const items = named(node.childForFieldName("body"));
  if (items.some((item) => item.type === "macro_invocation")) return null;
  return items.flatMap((item) => {
    const name2 = item.childForFieldName("name")?.text;
    if (!name2) return [];
    const params = item.childForFieldName("parameters");
    return [{ node: item, label: params ? `${name2}(${paramsOf(params).join(", ")})` : name2 }];
  });
}
function exportsOf(root, info2, locals) {
  const names = info2.namedExports = /* @__PURE__ */ new Map();
  const needs = info2.needs = /* @__PURE__ */ new Map();
  const signatures2 = info2.signatures = /* @__PURE__ */ new Map();
  const takes = info2.takes = /* @__PURE__ */ new Map();
  if (named(root).some((node) => /^macro_invocation|expression_statement$/.test(node.type))) names.set("*", null);
  for (const name2 of locals.keys()) names.set(name2, null);
  for (const item of info2.reexports) if (item.exported !== "*") names.set(item.exported, null);
  const twice = /* @__PURE__ */ new Set();
  const callable = (node, name2) => {
    names.set(name2, null);
    const list = node.childForFieldName("parameters");
    if (list) {
      const params = paramsOf(list);
      takes.set(name2, [...takes.get(name2) ?? [], { params, min: params.length, max: params.length }]);
    }
    if (twice.has(name2)) signatures2.delete(name2);
    else if (node.type === "function_item" || node.type === "function_signature_item") {
      signatures2.set(name2, { params: paramsOf(list), props: null });
    }
    twice.add(name2);
  };
  let attributes = [];
  const wordsOf = (attribute) => attribute.text.replace(/\b(doc|serde|error|cfg|repr|allow|expect)\b[^]*/, "$1").match(/\w+/g) ?? [];
  for (const node of named(root)) {
    if (node.type === "attribute_item") {
      attributes.push(node);
      continue;
    }
    const name2 = node.childForFieldName("name")?.text;
    const type = node.type === "impl_item" ? /^\w+/.exec(node.childForFieldName("type")?.text ?? "")?.[0] : name2;
    const words = attributes.flatMap(wordsOf);
    const given = /^(struct|enum|union|impl)_item$/.test(node.type) && words.some((word) => !PLAIN.test(word));
    if (type && given) (info2.open ??= []).push(type);
    const exact = given && node.type === "enum_item" && attributes.every((attribute) => /^#\[\s*derive\b/.test(attribute.text) || wordsOf(attribute).every((word) => PLAIN.test(word)));
    if (name2 && node.type === "mod_item" && (node.childForFieldName("body") || attributes.some((attribute) => /\bpath\s*=/.test(attribute.text)))) (info2.rustAlternates ??= []).push(name2);
    attributes = [];
    if (node.type === "foreign_mod_item") for (const item of named(node.childForFieldName("body"))) names.set(item.childForFieldName("name")?.text ?? "", null);
    if (name2 && (ITEMS[node.type] || node.type === "mod_item") && node.type !== "macro_definition") callable(node, name2);
    const members2 = name2 && node.type === "trait_item" ? membersOf2(node) : null;
    if (name2 && members2) {
      for (const { node: item, label } of members2) callable(item, `${name2}.${label.replace(/\(.*/s, "")}`);
      const always = members2.filter(({ node: item }) => /^(function_signature_item|associated_type|const_item)$/.test(item.type) && !item.childForFieldName("value") && item.previousNamedSibling?.type !== "attribute_item");
      needs.set(name2, needs.has(name2) ? null : always.map(({ label }) => label));
    }
    if (!type || node.childForFieldName("trait")) continue;
    if (!/^(struct|enum|union|impl)_item$/.test(node.type)) continue;
    const body2 = named(node.childForFieldName("body"));
    const macro = body2.some((item) => item.type === "macro_invocation");
    if (macro) (info2.open ??= []).push(type);
    for (const item of body2) {
      const own = item.childForFieldName("name")?.text;
      if (own) callable(item, `${type}.${own}`);
      if (exact && !macro && own) (info2.variants ??= []).push(`${type}.${own}`);
    }
  }
}
function usesOf(root, info2, locals, unclear, repoGlob, globs) {
  const found = /* @__PURE__ */ new Map();
  const heirs = [];
  const starred = globs.some((path) => path.some(capital));
  const own = /* @__PURE__ */ new Set([...unclear, ...info2.symbols.flatMap(({ name: name2 }) => starred || !name2.includes(".") ? [name2.slice(name2.lastIndexOf(".") + 1)] : [])]);
  for (const node of root.descendantsOfType(["type_parameter", "const_parameter"])) own.add(node?.childForFieldName("name")?.text ?? "");
  const glob = globs.some((path) => /^(std|core|alloc)$/.test(path[0] ?? "") || path.some(capital)) ? void 0 : globs.length > 1 ? ["*"] : globs[0];
  if (glob) {
    for (const node of root.descendantsOfType([...Object.keys(ITEMS), "extern_crate_declaration"])) own.add((node?.childForFieldName("alias") ?? node?.childForFieldName("name"))?.text ?? "");
    for (const node of named(root)) {
      const macro = node.type === "expression_statement" ? named(node)[0] : node;
      if (macro?.type === "macro_invocation") for (const id of macro.descendantsOfType("identifier")) own.add(id?.text ?? "");
    }
  }
  const brought = (name2) => own.has(name2) ? void 0 : locals.get(name2) ?? (glob && name2 && !PRELUDE.has(name2) ? [...glob, name2] : void 0);
  const use = (path, member, calls) => {
    const far = path.indexOf(">");
    const steps = far < 0 ? void 0 : [...path.slice(far + 1), member];
    if (steps) path = path.slice(0, far);
    if (path.length < 2 || /^(std|core|alloc|Self)$/.test(path[0])) return;
    const imported = [path.at(-1), ...member && !steps ? [member] : []].join(".");
    const from = path.slice(0, -1).join("::");
    const key = `${from}::${imported} ${steps ?? ""}`;
    if (!found.has(key)) found.set(key, { local: "", imported, from, ...steps && { steps } });
    if (calls !== void 0) (found.get(key).calls ??= []).push(calls);
  };
  const pathOf = (written) => {
    const [first = "", ...rest] = written.replace(/\s+/g, "").split("::").filter(Boolean);
    const known = rest.length && !capital(first) ? own.has(first) ? void 0 : locals.get(first) : brought(first);
    return known ? [...known, ...rest] : rest.length && !capital(first) && !own.has(first) ? [first, ...rest] : null;
  };
  const typePath = (text) => {
    const bare = (text ?? "").replace(/^(&\s*('\w+\s*)?(mut\s+)?)+/, "");
    const boxed = /^(?:Box|Rc|Arc)<(.*)>$/s.exec(bare)?.[1] ?? bare;
    const path = /^[\w:\s]+(<.*>)?$/s.test(boxed) ? pathOf(boxed.replace(/<.*/s, "")) : null;
    return path && path.findIndex(capital) === path.length - 1 ? path : null;
  };
  const listPath = (text) => {
    const bare = (text ?? "").replace(/^(&\s*('\w+\s*)?(mut\s+)?)+/, "").trim();
    const inner = /^Vec<(.*)>$/s.exec(bare)?.[1] ?? /^\[(.*)\]$/s.exec(bare)?.[1];
    const element = inner?.replace(/;\s*[^;]+$/, "").trim();
    const path = inner === void 0 || own.has("Vec") || locals.has("Vec") || !element || /[<,\[\]]/.test(element) ? null : typePath(element);
    return path && [...path, ">", "[]"];
  };
  const step = (from, name2) => from && name2 ? [...from, ...from.includes(">") ? [] : [">"], name2] : null;
  const bind = (names2, name2, type) => {
    const before = names2.get(name2);
    names2.set(name2, before === void 0 || before?.join() === type?.join() ? type : null);
  };
  const unknown = (names2, pattern) => {
    for (const id of pattern?.descendantsOfType(["identifier", "shorthand_field_identifier"]) ?? []) bind(names2, id?.text ?? "", null);
  };
  const bindWrapped = (names2, pattern, value) => {
    if (repoGlob || pattern?.type !== "tuple_struct_pattern") return false;
    const parts2 = named(pattern);
    const variant = parts2[0];
    if (parts2.length !== 2 || variant?.type !== "identifier" || !/^(Some|Ok)$/.test(variant.text) || own.has(variant.text) || locals.has(variant.text)) return false;
    let variable = parts2[1];
    while (variable && /^(mut_pattern|ref_pattern)$/.test(variable.type)) {
      const inner = named(variable).filter((child) => child.type !== "mutable_specifier");
      if (inner.length !== 1) return false;
      variable = inner[0];
    }
    if (variable?.type !== "identifier") return false;
    bind(names2, variable.text, step(valueOf(value), "?"));
    return true;
  };
  const collect = (node, names2) => {
    if (node.type === "mod_item") return;
    if (/^(parameter|let_declaration|const_item|static_item)$/.test(node.type)) {
      const pattern = node.childForFieldName("pattern") ?? node.childForFieldName("name");
      const value = node.childForFieldName("value");
      const type = node.childForFieldName("type");
      if (pattern?.type === "identifier") bind(names2, pattern.text, type ? typePath(type.text) ?? listPath(type.text) : valueOf(value));
      else if (!bindWrapped(names2, pattern, value)) unknown(names2, pattern);
    } else if (node.type === "let_condition") {
      const pattern = node.childForFieldName("pattern");
      if (!bindWrapped(names2, pattern, node.childForFieldName("value"))) unknown(names2, pattern);
    } else if (node.type === "match_pattern") {
      const match = node.parent?.parent?.parent;
      if (match?.type !== "match_expression" || !bindWrapped(names2, named(node)[0], match.childForFieldName("value"))) unknown(names2, node);
    } else if (node.type === "for_expression") {
      const list = valueOf(node.childForFieldName("value"));
      const pattern = node.childForFieldName("pattern");
      if (list?.slice(-2).join() === ">,[]" && pattern?.type === "identifier") bind(names2, pattern.text, list.slice(0, -2));
      else unknown(names2, pattern);
    } else if (/^(closure_parameters|function_item)$/.test(node.type)) {
      const part = node.type === "function_item" ? node.childForFieldName("name") : node;
      unknown(names2, part);
    }
    for (const child of named(node)) collect(child, names2);
  };
  const fields = /* @__PURE__ */ new Map();
  const given = /* @__PURE__ */ new Map();
  const owners = /* @__PURE__ */ new Map();
  let skipTo = 0;
  for (const node of root.descendantsOfType(["mod_item", "struct_item", "impl_item", "function_item"])) {
    if (!node || node.startIndex < skipTo) continue;
    if (node.type === "mod_item") skipTo = node.endIndex;
    else if (node.type === "struct_item") {
      const names2 = /* @__PURE__ */ new Map();
      for (const item of named(node.childForFieldName("body"))) bind(names2, item.childForFieldName("name")?.text ?? "", typePath(item.childForFieldName("type")?.text));
      const name2 = node.childForFieldName("name")?.text ?? "";
      fields.set(name2, fields.has(name2) ? /* @__PURE__ */ new Map() : names2);
    } else if (node.type === "impl_item") {
      const type = /^\w+/.exec(node.childForFieldName("type")?.text ?? "")?.[0];
      for (const item of named(node.childForFieldName("body"))) owners.set(item.id, `${type}.`);
    } else {
      bind(given, `${owners.get(node.id) ?? ""}${node.childForFieldName("name")?.text}()`, typePath(node.childForFieldName("return_type")?.text));
    }
  }
  let names = /* @__PURE__ */ new Map();
  let self = "";
  const valueOf = (node) => {
    if (node?.type === "identifier") return names.get(node.text) ?? null;
    switch (node?.type) {
      case "field_expression": {
        const [value, name2] = [node.childForFieldName("value"), node.childForFieldName("field")?.text ?? ""];
        if (value?.type === "self") return fields.get(self)?.get(name2) ?? null;
        const from = valueOf(value);
        return from?.slice(-2).join() === ">,[]" ? null : step(from, name2);
      }
      case "call_expression": {
        const called = node.childForFieldName("function");
        if (called?.type === "field_expression") {
          const [value, name2] = [called.childForFieldName("value"), `${called.childForFieldName("field")?.text}()`];
          if (value?.type === "self") return given.get(`${self}.${name2}`) ?? null;
          const from = valueOf(value);
          return from?.slice(-2).join() === ">,[]" ? /^(iter|iter_mut|into_iter)\(\)$/.test(name2) && !named(node.childForFieldName("arguments")).length ? from : null : step(from, name2);
        }
        if (called?.type === "identifier") return names.has(called.text) ? null : own.has(called.text) ? given.get(`${called.text}()`) ?? null : step(brought(called.text) ?? null, "()");
        const path = called?.type === "scoped_identifier" && /^[\w:\s]+$/.test(called.text) ? pathOf(called.text) : null;
        const type = path ? path.findIndex(capital) : -1;
        return !path || type >= 0 && type !== path.length - 2 ? null : type < 0 ? step(path, "()") : step(path.slice(0, -1), `${path.at(-1)}()`);
      }
      case "try_expression":
        return step(valueOf(named(node)[0]), "?");
      case "await_expression":
        return step(valueOf(named(node)[0]), "await");
      case "struct_expression":
        return typePath(node.childForFieldName("name")?.text);
      case "parenthesized_expression":
      case "reference_expression":
        return valueOf(named(node).at(-1));
      case "unary_expression":
        return node.text.startsWith("*") ? valueOf(named(node)[0]) : null;
      default:
        return null;
    }
  };
  const visit = (node, parent) => {
    if (node.type === "use_declaration" || node.type === "attribute_item" || node.type === "macro_definition") return;
    if (node.type === "mod_item") return;
    if (glob && /^(token_tree|label|lifetime)$/.test(node.type)) return;
    const outer = { names, self };
    if (node.type === "impl_item") {
      self = /^\w+/.exec(node.childForFieldName("type")?.text ?? "")?.[0] ?? "";
      const trait = typePath(node.childForFieldName("trait")?.text);
      const members2 = trait && trait.length > 1 && !/^(std|core|alloc)$/.test(trait[0]) ? membersOf2(node) : null;
      const heir = { members: (members2 ?? []).map(({ label }) => shapeOf(label)), bases: [] };
      const [name2, from] = [trait?.at(-1), trait?.slice(0, -1).join("::") ?? ""];
      if (members2) heirs.push({ local: "", imported: name2, from, heir });
      for (const { label } of members2 ?? []) heirs.push({ local: "", imported: `${name2}.${label.replace(/\(.*/s, "")}`, from, heir, ...label.endsWith(")") && { calls: [Number(shapeOf(label).split("/")[1])] } });
    }
    if ((node.type === "function_item" || glob && /^(const|static)_item$/.test(node.type)) && parent.type !== "block") collect(node, names = /* @__PURE__ */ new Map());
    const called = parent.type === "generic_function" ? parent.parent : parent;
    const args2 = called?.type === "call_expression" && called.childForFieldName("function")?.startIndex === node.startIndex && called.childForFieldName("function")?.endIndex === (parent.type === "generic_function" ? parent : node).endIndex ? named(called.childForFieldName("arguments")).filter((arg) => arg.type !== "attribute_item").length : void 0;
    if (node.type === "scoped_identifier" || node.type === "scoped_type_identifier") {
      const path = pathOf(node.text);
      const type = path && /^[\w:*]+$/.test(path.join("::")) ? path.findIndex(capital) : -1;
      if (path && type >= 0) use(path.slice(0, type + 1)), path[type + 1] && use(path.slice(0, type + 1), path[type + 1], path.length === type + 2 ? args2 : void 0);
      else if (path && /^[\w:*]+$/.test(path.join("::"))) use(path, void 0, args2);
      return;
    }
    if (node.type === "identifier" && !names.has(node.text) || node.type === "type_identifier") {
      const other = (parent.type === "macro_invocation" ? parent.childForFieldName("macro") : parent.type === "parameter" ? parent.childForFieldName("pattern") : /^(type_binding|enum_variant)$/.test(parent.type) ? parent.childForFieldName("name") : null)?.id === node.id;
      const path = other ? void 0 : brought(node.text);
      if (path && (args2 !== void 0 || !locals.has(node.text))) use(path, void 0, args2);
    } else if (node.type === "field_expression") {
      const type = valueOf(node.childForFieldName("value"));
      const name2 = node.childForFieldName("field");
      const isList = type?.slice(-2).join() === ">,[]";
      if (type && !isList && name2?.type === "field_identifier") use(type, name2.text, args2 === void 0 ? void 0 : args2 + 1);
    } else if (node.type === "struct_expression" || node.type === "struct_pattern") {
      const type = typePath(node.childForFieldName(node.type === "struct_expression" ? "name" : "type")?.text);
      const parts2 = node.type === "struct_expression" ? named(node.childForFieldName("body")) : named(node);
      for (const part of type ? parts2 : []) {
        const name2 = part.type === "shorthand_field_initializer" ? named(part).at(-1) : part.childForFieldName("field") ?? part.childForFieldName("name");
        if (/^(shorthand_field_initializer|field_initializer|field_pattern)$/.test(part.type) && name2) use(type, name2.text);
      }
    }
    for (const child of named(node)) visit(child, node);
    ({ names, self } = outer);
  };
  for (const child of named(root)) visit(child, root);
  info2.imports = [...info2.imports.filter((item) => item.local !== "*" && item.imported !== "*" && !item.local.includes("::")), ...[...found.values(), ...heirs].map((item) => item.from === "*" ? { ...item, globs: globs.map((path) => path.join("::")) } : item)];
}

// packages/graph/src/types.ts
var TYPES = {
  class_declaration: "class",
  record_declaration: "class",
  struct_declaration: "class",
  union_declaration: "class",
  interface_declaration: "interface",
  annotation_type_declaration: "interface",
  enum_declaration: "enum",
  delegate_declaration: "type"
};
var MEMBERS = {
  method_declaration: "method",
  constructor_declaration: "method",
  compact_constructor_declaration: "method",
  annotation_type_element_declaration: "method",
  indexer_declaration: "method",
  field_declaration: "field",
  constant_declaration: "field",
  property_declaration: "field",
  event_declaration: "field",
  event_field_declaration: "field",
  enum_constant: "field",
  enum_member_declaration: "field"
};
var AROUND = /* @__PURE__ */ new Set(["enum_body_declarations", "preproc_if", "preproc_elif", "preproc_else", "declaration_list", "ERROR"]);
var FOR_HEIRS = /^(clone|finalize)$/;
var plain = (text) => text.replace(/\s+/g, "").replace(/^global::/, "");
var splitType = (path) => {
  const parts2 = path.split(".");
  const at = parts2.findIndex((part) => new RegExp("^\\p{Lu}", "u").test(part));
  const type = at < 0 ? parts2.length - 1 : at;
  return [parts2.slice(0, type).join("."), parts2.slice(type).join(".")];
};
function extractTypes(root, language, check) {
  const info2 = emptyInfo();
  if (root.hasError) info2.broken = true;
  const java = language === "java";
  const using = [];
  const spaces = [];
  const pick = ({ type, parent, text, field: field2 }) => {
    if (type !== "identifier" && type !== "type_identifier") return null;
    const name2 = text();
    if (!new RegExp("^\\p{Lu}", "u").test(name2)) return java && info2.imports.some((item) => item.local === name2) ? name2 : "";
    const own = java ? /_(declaration|constant)$/.test(parent) : parent !== "qualified_name" && parent !== "attribute";
    return own && field2() === "name" ? "" : name2;
  };
  const add2 = (name2, kind, range, space, result) => {
    const symbol = symbolOf(name2, kind, range, check ? /* @__PURE__ */ new Set() : namesUnder(range, pick), !range.children.some((child) => /^(modifiers?)$/.test(child?.type ?? "") && /\bprivate\b/.test(child?.text ?? "")));
    if (space) symbol.namespace = space;
    if (result) symbol.result = result;
    info2.symbols.push(symbol);
    return symbol;
  };
  const members2 = (body2, owner, space) => {
    for (const node of named(body2)) {
      if (TYPES[node.type]) declare2(node, owner, space);
      else if (AROUND.has(node.type)) members2(node, owner, space);
      else if (node.type === "extension_declaration") {
        const inner = named(node).find((child) => child.type === "extension_body") ?? null;
        (info2.extensions ??= []).push(...named(inner).flatMap((child) => child.childForFieldName("name")?.text ?? []));
        members2(inner, owner, space);
      }
      const kind = MEMBERS[node.type];
      if (!kind) continue;
      if (!java && node.type === "method_declaration" && /^\(\s*(\[[^\]]*\]\s*)?this\s/.test(node.childForFieldName("parameters")?.text ?? "")) (info2.extensions ??= []).push(node.childForFieldName("name")?.text ?? "");
      const list = java ? field(node, "declarator") : named(named(node).find((child) => child.type === "variable_declaration")).filter((child) => child.type === "variable_declarator");
      const names = list.length ? list.map((item) => item.childForFieldName("name")?.text) : [node.type === "indexer_declaration" ? "this" : node.childForFieldName("name")?.text];
      const holder = java || !list.length ? node : named(node).find((child) => child.type === "variable_declaration");
      const result = list.some((item) => item.childForFieldName("dimensions")) || node.type === "indexer_declaration" ? void 0 : node.type === "enum_constant" ? owner : (holder?.childForFieldName("returns") ?? holder?.childForFieldName("type"))?.text;
      let one;
      for (const [i2, name2] of names.entries()) {
        if (one && name2) info2.symbols.push({ ...one, name: `${owner}.${name2}`, ...i2 * one.refs.length > MAX_TOGETHER && { refs: [] } });
        else if (name2) one = add2(`${owner}.${name2}`, kind, node, space, result);
      }
    }
  };
  const declare2 = (node, owner, space) => {
    const own = node.childForFieldName("name")?.text;
    if (!own || owner.split(".").length > MAX_NESTED) return;
    const name2 = owner ? `${owner}.${own}` : own;
    ((info2.bases ??= {})[name2] ??= []).push(...basesOf(node, java), ...givenBy(node, java));
    const symbol = add2(name2, TYPES[node.type], node, space);
    if (!java && node.children.some((child) => child?.type === "modifier" && child.text === "static")) symbol.isStatic = true;
    if (node.type === "union_declaration") add2(`${name2}.Value`, "field", node, space);
    if (node.type === "record_declaration") {
      const parameters = node.childForFieldName("parameters") ?? named(node).find((child) => child.type === "parameter_list");
      for (const parameter of named(parameters)) {
        const part = parameter.childForFieldName("name") ?? named(parameter).find((child) => child.type === "variable_declarator")?.childForFieldName("name");
        if (part) add2(`${name2}.${part.text}`, "field", parameter, space, parameter.childForFieldName("type")?.text);
      }
    }
    members2(node.childForFieldName("body"), name2, space);
  };
  const bring = (node) => {
    const parts2 = named(node).filter((child) => child.type !== "asterisk");
    const path = plain(parts2.at(-1)?.text ?? "").replace(/<.*/s, "");
    const words = new Set(node.children.map((child) => child?.type));
    const alias = java ? void 0 : node.childForFieldName("name")?.text;
    if (java ? words.has("asterisk") && !words.has("static") && !new RegExp("(^|\\.)\\p{Lu}", "u").test(path) : !alias && !words.has("static")) {
      if (words.has("global")) (info2.global ??= []).push(path);
      using.push(path);
      return;
    }
    const dot = path.lastIndexOf(".");
    const [from, imported] = java ? splitType(path) : [path.slice(0, Math.max(0, dot)), path.slice(dot + 1)];
    if (imported) info2.imports.push({ local: words.has("asterisk") || !java && !alias ? "*" : alias ?? path.slice(dot + 1), imported, from });
  };
  const inside = (node, space) => {
    for (const child of named(node)) {
      if (child.type === "package_declaration") space = plain(named(child).at(-1)?.text ?? ""), spaces.push(space);
      else if (child.type === "import_declaration" || child.type === "using_directive") bring(child);
      else if (child.type.endsWith("namespace_declaration")) {
        const name2 = plain(child.childForFieldName("name")?.text ?? "");
        const full = space ? `${space}.${name2}` : name2;
        for (let at = full; at && at !== space; at = at.slice(0, Math.max(0, at.lastIndexOf(".")))) spaces.push(at);
        inside(child.childForFieldName("body") ?? child, full);
      } else if (TYPES[child.type]) declare2(child, "", space);
      else if (AROUND.has(child.type)) inside(child, space);
    }
  };
  inside(root, "");
  if (check === "imports") info2.uses = usesOf2(root, java, info2);
  if (check === "exports") {
    if (!java) for (const part of root.descendantsOfType("preproc_else")) (info2.extensions ??= []).push(...new Set(part?.text.match(/[\p{L}_][\p{L}\p{N}_]*/gu)));
    info2.namedExports = new Map(info2.symbols.map((symbol) => [symbol.name, null]));
    info2.needs = /* @__PURE__ */ new Map();
    info2.takes = formsOf(root, java, info2.needs);
    info2.signatures = new Map([...info2.takes].flatMap(([name2, forms]) => {
      const [form, other] = forms.filter((one) => !one.made);
      return form && !other && form.max < Infinity ? [[name2, { params: form.params.slice(0, form.min), props: null }]] : [];
    }));
    for (const name2 of info2.namedExports.keys()) if (isConstructor(name2)) info2.namedExports.delete(name2);
  }
  info2.sees = [.../* @__PURE__ */ new Set([...spaces, ...java && spaces.length ? [] : [""], ...using])];
  return info2;
}
var isConstructor = (name2) => /(?:^|\.)([^.]+)\.\1$/.test(name2);
var modifiersOf = (node) => node.children.filter((child) => /^(modifiers?|attribute_list)$/.test(child?.type ?? "")).map((child) => child?.text).join(" ");
function basesOf(node, java) {
  const lists = named(node).filter((child) => /^(superclass|super_interfaces|extends_interfaces|base_list)$/.test(child.type));
  const types = lists.flatMap((list) => named(list)).flatMap((item) => item.type === "type_list" ? named(item) : [item]).filter((item) => item.type !== "argument_list");
  const names = types.map((type) => {
    const text = type.text;
    if (!text.includes("<")) return plain(text);
    let name2 = "", from = 0;
    for (const args2 of type.descendantsOfType(java ? "type_arguments" : "type_argument_list")) {
      if (!args2 || args2.startIndex - type.startIndex < from) continue;
      name2 += text.slice(from, args2.startIndex - type.startIndex);
      from = args2.endIndex - type.startIndex;
    }
    return plain(name2 + text.slice(from));
  });
  const written = modifiersOf(node);
  const made = java ? /@(lombok\.(\w+\.)*)?(Data|Value|Getter|Setter|Builder|SuperBuilder|With|Accessors|Delegate|FieldNameConstants|StandardException|\w*Constructor)\b/.test(node.text) : /\bpartial\b/.test(written);
  return made ? [...names, "?"] : names;
}
function givenBy(node, java) {
  const type = node.type === "enum_declaration" ? "Enum" : null;
  if (java) return ["java.lang.Object", ...type ? ["java.lang.Enum"] : [], ...node.type === "record_declaration" ? ["java.lang.Record"] : []];
  const struct = type || node.type === "struct_declaration" || node.type === "union_declaration" || node.children.some((child) => child?.type === "struct");
  return ["System.Object", ...type ? ["System.Enum"] : [], ...struct ? ["System.Nullable"] : [], ...node.type === "record_declaration" ? ["record"] : []];
}
function membersOf3(type, java) {
  const inner = (at) => named(at).flatMap((child) => AROUND.has(child.type) ? inner(child) : [child]);
  const found = inner(type.childForFieldName("body") ?? named(type).find((child) => child.type === "class_body")).flatMap((node) => {
    const name2 = node.childForFieldName("name")?.text;
    if (node.type === "method_declaration") {
      const list = node.childForFieldName("parameters");
      const names = [...named(list).filter((child) => /^(formal_|spread_)?parameter$/.test(child.type)).map((child) => (child.childForFieldName("name") ?? named(child).at(-1)?.childForFieldName("name"))?.text ?? "_"), ...field(list, "name").map((child) => child.text)];
      return [{ node, label: `${name2}(${names.join(", ")})` }];
    }
    if (java) return [];
    if (node.type === "event_field_declaration") return named(named(node).find((child) => child.type === "variable_declaration")).flatMap((child) => child.type === "variable_declarator" ? [{ node, label: child.childForFieldName("name")?.text ?? "" }] : []);
    return /^(property|indexer|event)_declaration$/.test(node.type) ? [{ node, label: name2 ?? "this" }] : [];
  });
  const first = type.type === "record_declaration" ? type.childForFieldName("parameters") ?? named(type).find((child) => child.type === "parameter_list") : null;
  for (const node of named(first)) found.push({ node, label: `${node.childForFieldName("name")?.text}${java ? "()" : ""}` });
  if (type.type === "union_declaration") found.push({ node: type.childForFieldName("name") ?? type, label: "Value" });
  return found;
}
function givenAbove(type, java) {
  const makers = named(type.childForFieldName("body")).filter((node) => node.type === "constructor_declaration" && !/\bstatic\b/.test(modifiersOf(node)));
  const count = (node) => named(named(node).find((child) => child.type === "argument_list")).length;
  const given = makers.flatMap((maker) => {
    const call = java ? named(maker.childForFieldName("body"))[0] : named(maker).find((child) => child.type === "constructor_initializer");
    if (!call || java && call.type !== "explicit_constructor_invocation") return [0];
    return /^(:\s*)?this\b/.test(call.text) ? [] : [count(call)];
  });
  const first = java ? void 0 : named(type).find((child) => child.type === "parameter_list");
  return first || !makers.length ? [count(named(type).find((child) => child.type === "base_list"))] : given;
}
function isNeeded(node, inInterface, java) {
  const written = modifiersOf(node);
  if (/\babstract\b/.test(written)) return true;
  if (!inInterface || /\b(static|default|private|sealed)\b/.test(written) || node.childForFieldName("body") || node.childForFieldName("value")) return false;
  return java || !named(node.childForFieldName("accessors")).some((accessor) => accessor.childForFieldName("body"));
}
function formsOf(root, java, needs) {
  const found = /* @__PURE__ */ new Map();
  const add2 = (name2, form) => found.set(name2, [...found.get(name2) ?? [], form]);
  const visit = (node, owner) => {
    for (const child of named(node)) {
      const own = child.childForFieldName("name")?.text ?? "";
      const list = child.childForFieldName("parameters") ?? named(child).find((part) => part.type === "parameter_list");
      const type = TYPES[child.type] !== void 0;
      const maker = `${owner}${own}.${own}`;
      const makers = found.get(maker)?.length;
      if (list && own && (type || child.type === "method_declaration" || child.type === "constructor_declaration") && child.type !== "delegate_declaration") {
        const name2 = type ? maker : `${owner}${own}`;
        const params = [];
        let min = 0;
        let max = 0;
        for (const parameter of named(list)) {
          if (parameter.type === "attribute_list" || parameter.type === "receiver_parameter") continue;
          if (parameter.type !== (java ? "formal_parameter" : "parameter")) {
            if (max < Infinity) params.push("...");
            max = Infinity;
            continue;
          }
          max++;
          if (java || !parameter.children.some((part) => part?.type === "=")) min++;
          params.push(parameter.childForFieldName("name")?.text ?? "_");
        }
        if (child.type !== "constructor_declaration" || !/\bstatic\b/.test(modifiersOf(child))) add2(name2, { params, min, max });
      }
      if (type) {
        const direct = membersOf3(child, java).filter(({ node: node2 }) => node2.parent?.type.startsWith("preproc_") !== true && isNeeded(node2, child.type === "interface_declaration", java));
        needs.set(`${owner}${own}`, needs.has(`${owner}${own}`) ? null : direct.map(({ label }) => label));
        visit(child.childForFieldName("body") ?? child, `${owner}${own}.`);
        if (java && child.type === "record_declaration") {
          for (const part of named(list)) {
            const name2 = `${owner}${own}.${(part.childForFieldName("name") ?? named(part).at(-1)?.childForFieldName("name"))?.text}`;
            if (!found.get(name2)?.some((form) => form.max === 0)) add2(name2, { params: [], min: 0, max: 0 });
          }
        }
        if (/^(class|record|struct)_declaration$/.test(child.type) && (found.get(maker)?.length === makers || child.type === "struct_declaration")) add2(maker, { params: [], min: 0, max: 0, made: true });
        if (child.type === "union_declaration") add2(maker, { params: ["value"], min: 0, max: 1, made: true });
      } else if (AROUND.has(child.type) || child.type.endsWith("namespace_declaration")) visit(child, owner);
    }
  };
  visit(root, "");
  return found;
}
function usesOf2(root, java, info2) {
  const uses = /* @__PURE__ */ new Map();
  const heirs = [];
  const own = new Set(info2.symbols.filter((symbol) => symbol.kind !== "method" && symbol.kind !== "field").map((symbol) => symbol.name.slice(symbol.name.lastIndexOf(".") + 1)));
  for (const node of root.descendantsOfType(["type_parameter", "class_declaration", "interface_declaration", "enum_declaration", "record_declaration", "struct_declaration", "union_declaration"])) {
    const name2 = node?.childForFieldName("name") ?? (node?.type === "type_parameter" ? named(node).find((child) => child.type === "type_identifier") : null);
    if (name2) own.add(name2.text);
  }
  let scopes = [];
  let locals = /* @__PURE__ */ new Map();
  let untold = 0;
  const starred = java ? named(root).flatMap((child) => child.type === "import_declaration" && /\bstatic\b.*\*/s.test(child.text) ? plain(named(child)[0]?.text ?? "") : []) : [];
  const staticStars = java ? [...root.descendantsOfType("import_declaration")].flatMap((child) => {
    const words = new Set(child.children.map((part) => part?.type));
    if (!words.has("static") || !words.has("asterisk")) return [];
    const path = splitType(plain(named(child).filter((part) => part.type !== "asterisk").at(-1)?.text ?? ""))[1];
    return path ? [path] : [];
  }) : [...root.descendantsOfType("using_directive")].flatMap((child) => {
    const words = new Set(child.children.map((part) => part?.type));
    if (!words.has("static") || child.childForFieldName("name")) return [];
    const path = plain(named(child).filter((part) => part.type !== "asterisk").at(-1)?.text ?? "").replace(/<.*/s, "");
    const imported = path.slice(path.lastIndexOf(".") + 1);
    return imported ? [imported] : [];
  });
  const use = (path, calls, bare, beside = []) => {
    const [name2 = "", ...steps] = path.split(" ");
    if (own.has(name2.split(".", 1)[0])) return;
    const key = `${path}${bare ?? ""}${beside}`;
    if (!uses.has(key)) uses.set(key, { of: "", name: name2, ...bare && { bare }, ...steps.length && { steps }, ...beside.length && { beside } });
    if (calls !== void 0) (uses.get(key).calls ??= []).push(calls);
  };
  const typeName = (node) => {
    const text = plain(node?.text ?? "").replace(java ? /<.*>$/s : /<.*>\??$|\?$/s, "");
    return new RegExp("^\\p{Lu}[\\w$]*(\\.\\p{Lu}[\\w$]*)*$", "u").test(text) && !own.has(text.split(".", 1)[0]) ? text : null;
  };
  const bind = (names, name2, type, written) => {
    if (!name2) return;
    const element = written ? listElement(written.text) : null;
    const before = names.get(name2);
    names.set(name2, {
      type: before && before.type !== type ? null : type,
      element: before && before.element !== element ? null : element
    });
  };
  const made = (node) => node?.type === "object_creation_expression" ? typeName(node.childForFieldName("type")) : null;
  const collect = (node, names) => {
    const type = node.childForFieldName(node.type === "instanceof_expression" ? "right" : "type");
    if (/^(field|constant|local_variable|variable)_declaration$/.test(node.type)) {
      for (const item of named(node)) {
        if (item.type !== "variable_declarator") continue;
        const written = item.childForFieldName("dimensions") ? null : type;
        bind(names, item.childForFieldName("name")?.text, written?.text === "var" ? typeOf(java ? item.childForFieldName("value") : named(item).at(-1)) : typeName(written), written);
      }
    } else if (type?.text === "var" && node.type === "resource") {
      const name2 = node.childForFieldName("name");
      if (name2?.type === "identifier") bind(names, name2.text, typeOf(node.childForFieldName("value")));
    } else if (type?.text === "var" && node.type === (java ? "enhanced_for_statement" : "foreach_statement")) {
      const source = node.childForFieldName(java ? "value" : "right");
      const name2 = node.childForFieldName(java ? "name" : "left");
      if (name2?.type === "identifier") bind(names, name2.text, elementOf(source));
    } else if (/^(type_pattern|record_pattern_component)$/.test(node.type)) {
      const [written, name2] = named(node);
      if (name2?.type === "identifier") bind(names, name2.text, typeName(written));
    } else if (/^(lambda_expression|inferred_parameters|spread_parameter)$/.test(node.type)) {
      for (const item of node.type === "lambda_expression" ? field(node, "parameters") : named(node)) {
        if (/^(identifier|implicit_parameter|variable_declarator)$/.test(item.type)) bind(names, item.childForFieldName("name")?.text ?? item.text, null);
      }
    } else if (!/^(member_\w+_expression|qualified_name|scoped_identifier|method_invocation|argument|(marker_)?annotation|attribute|variable_declarator|(?!catch_)\w+_(declaration|constant))$/.test(node.type)) {
      for (const name2 of field(node, node.type === "foreach_statement" ? "left" : "name")) if (name2.type === "identifier") bind(names, name2.text, typeName(type), type);
    }
    for (const child of named(node)) collect(child, names);
  };
  const lookup = (name2, part = "type") => {
    if (locals.has(name2)) return locals.get(name2)?.[part];
    for (const scope of scopes) {
      if (scope.fields.has(name2)) return scope.fields.get(name2)?.[part];
      if (scope.open && (name2.endsWith(")") || !new RegExp("^\\p{Lu}", "u").test(name2))) return null;
    }
    return void 0;
  };
  const wild = (name2, calls) => {
    if (!staticStars.length || own.has(name2) || locals.has(name2) || info2.imports.some((item) => item.local === name2)) return;
    if (scopes.some((scope) => scope.open || scope.fields.has(name2) || scope.fields.has(`${name2}()`))) return;
    for (const item of staticStars) use(`${item}.${name2}`, calls);
  };
  const typeAt = (node) => {
    const path = plain(node.text);
    return new RegExp("^\\p{Lu}[\\w$]*(\\.\\p{Lu}[\\w$]*)*$", "u").test(path) && lookup(path.split(".", 1)[0]) === void 0 ? path : null;
  };
  const step = (object, name2) => {
    const from = object && name2 ? typeOf(object) ?? (java || !scopes.some((scope) => scope.open) ? typeAt(object) : null) : null;
    return from && !own.has(rootSymbol(from.split(" ", 1)[0])) ? `${from} ${name2}` : null;
  };
  const typeOf = (node) => {
    switch (node?.type) {
      case "identifier":
        return lookup(node.text) ?? null;
      case "parenthesized_expression":
      case "postfix_unary_expression":
        return node.type === "parenthesized_expression" || node.text.endsWith("!") ? typeOf(named(node)[0]) : null;
      case "cast_expression":
        return typeName(node.childForFieldName("type"));
      case "as_expression":
        return typeName(node.childForFieldName("right"));
      case "object_creation_expression":
        return made(node);
      case "field_access":
      case "member_access_expression": {
        const object = node.childForFieldName(java ? "object" : "expression");
        const name2 = node.childForFieldName(java ? "field" : "name")?.text ?? "";
        return /^this\s*\./.test(node.text) && (!object || object.text === "this") ? scopes[0]?.fields.get(name2)?.type ?? null : step(object, name2);
      }
      case "method_invocation":
      case "invocation_expression": {
        const called = java ? node : node.childForFieldName("function");
        const name2 = called?.type === "identifier" ? called : called?.childForFieldName("name");
        const object = called?.childForFieldName(java ? "object" : "expression");
        const method = `${(name2?.type === "generic_name" ? named(name2)[0] : name2)?.text}()`;
        if (!/^(method_invocation|member_access_expression|identifier)$/.test(called?.type ?? "")) return null;
        if (java && name2?.text === "verify") {
          const imported = object?.type === "identifier" ? object.text === "Mockito" && lookup("Mockito") === void 0 && info2.imports.some((item) => item.local === "Mockito" && item.imported === "Mockito" && item.from === "org.mockito") : !object && !locals.has("verify") && !scopes.some((scope) => scope.fields.has("verify") || scope.fields.has("verify()")) && info2.imports.some((item) => item.from === "org.mockito" && (item.local === "verify" && item.imported === "Mockito.verify" || item.local === "*" && item.imported === "Mockito"));
          if (imported) return typeOf(named(node.childForFieldName("arguments"))[0]);
        }
        return object && object.text !== "this" ? step(object, method) : (object ? scopes[0]?.fields.get(method)?.type : lookup(method)) ?? null;
      }
      case "await_expression": {
        const value = typeOf(named(node)[0]);
        return value?.includes(" ") ? `${value} await` : null;
      }
      default:
        return null;
    }
  };
  const elementOf = (source) => {
    if (!source) return null;
    if (source.type === "identifier") {
      const element = lookup(source.text, "element");
      if (element) return element;
    }
    if (source.type === (java ? "field_access" : "member_access_expression") && source.childForFieldName(java ? "object" : "expression")?.text === "this") {
      return scopes[0]?.fields.get(source.childForFieldName(java ? "field" : "name")?.text ?? "")?.element ?? null;
    }
    const type = typeOf(source);
    return type?.includes(" ") ? `${type} []` : null;
  };
  const member = (object, name2, calls) => {
    if (!object || !name2) return;
    const type = typeOf(object);
    if (type) use(`${type}${type.includes(" ") ? " " : "."}${name2}`, calls);
    if (type && !type.includes(" ")) return;
    const path = typeAt(object);
    if (!path) return;
    const bare = !java && scopes.some((scope) => scope.open) ? true : void 0;
    use(path, void 0, bare);
    use(`${path}.${name2}`, calls, bare);
  };
  const argumentsOf = (node) => {
    const list = node.childForFieldName("arguments");
    return list ? named(list).length : void 0;
  };
  const isType = (node, parent) => java ? node.type === "type_identifier" || node.type === "scoped_type_identifier" : (node.type === "identifier" || node.type === "qualified_name" || node.type === "generic_name") && (/^(base_list|type_argument_list|nullable_type|array_type|type_parameter_constraint|union_case_list)$/.test(parent.type) || [...field(parent, "type"), ...field(parent, "returns")].some((type) => type.id === node.id));
  const NAMES2 = /* @__PURE__ */ new Set([
    "annotation",
    "marker_annotation",
    "attribute",
    "annotation_type_element_declaration",
    "class_declaration",
    "compact_constructor_declaration",
    "constructor_declaration",
    "delegate_declaration",
    "enum_constant",
    "enum_declaration",
    "enum_member_declaration",
    "event_declaration",
    "event_field_declaration",
    "file_scoped_namespace_declaration",
    "indexer_declaration",
    "interface_declaration",
    "local_function_statement",
    "method_declaration",
    "namespace_declaration",
    "property_declaration",
    "record_declaration",
    "struct_declaration",
    "type_parameter",
    "union_declaration",
    "variable_declarator"
  ]);
  const DECLARES = /* @__PURE__ */ new Set([
    "catch_formal_parameter",
    "declaration_expression",
    "declaration_pattern",
    "formal_parameter",
    "parameter",
    "spread_parameter"
  ]);
  const writes = (node, parent) => {
    const at = (name2) => parent.childForFieldName(name2)?.id === node.id;
    if (NAMES2.has(parent.type) && at("name") || DECLARES.has(parent.type) && (at("name") || named(parent).length === 1)) return true;
    if (parent.type === "labeled_statement" || /^(break|continue|goto)_statement$/.test(parent.type)) return true;
    if (parent.type === "instanceof_expression" && at("name")) return true;
    if (parent.type === "argument" && at("name")) return true;
    if (parent.type === "element_value_pair" && at("key")) return true;
    if (parent.type === "assignment_expression" && at("left") && parent.parent?.type === "initializer_expression") return true;
    if (/^(anonymous_object_creation_expression|with_initializer|subpattern|attribute_argument)$/.test(parent.type) && /^[=:]$/.test(node.nextSibling?.type ?? "")) return true;
    if (parent.type === "switch_label") return true;
    return parent.type === "ERROR";
  };
  const elsewhere = (node, parent) => {
    const at = (name2) => parent.childForFieldName(name2)?.id === node.id;
    if (parent.type === "method_invocation" && at("name")) return true;
    if (parent.type === "invocation_expression" && at("function")) return true;
    if (parent.type === "field_access" && at("field")) return true;
    if (parent.type === "member_access_expression" && at("name")) return true;
    if (parent.type === "member_binding_expression" && at("name")) return true;
    if (parent.type === "generic_name" || parent.type === "qualified_name" || parent.type === "alias_qualified_name") return true;
    if (parent.type === "method_reference") return named(parent).at(-1)?.id === node.id;
    return false;
  };
  const fromAbove = (name2, aside, calls) => {
    if (untold || FOR_HEIRS.test(name2)) return;
    const open = scopes.filter((scope) => scope.open);
    const above = open.length === 1 ? open[0]?.above : void 0;
    if (!above || aside === "super" && open[0] !== scopes[0] || own.has(rootSymbol(above))) return;
    if (!aside && info2.imports.some((item) => item.local === name2)) return;
    if (aside !== "super" && scopes.some(({ fields }) => fields.has(`${name2}()`) || fields.has(name2))) return;
    use(`${above}.${name2}`, calls, void 0, aside === "super" ? [] : [...open[0]?.beside ?? [], ...aside ? [] : starred]);
  };
  const visit = (node, parent) => {
    if (TYPES[node.type] && node.type !== "delegate_declaration") return declare2(node);
    if (node.type.endsWith("import_declaration") || node.type === "using_directive" || node.type === "package_declaration") return;
    if (isType(node, parent)) {
      const type = typeName(node);
      if (type) use(type);
      if (node.type !== "generic_name") return;
    }
    if (!java && node.type === "identifier" && (parent.type === "constant_pattern" || /^(is|as)_expression$/.test(parent.type) && parent.childForFieldName("right")?.id === node.id)) {
      const type = typeAt(node);
      if (parent.type === "constant_pattern") wild(node.text);
      if (type) use(type);
      return;
    }
    if (java && node.type === "switch_label") {
      const expression = parent.parent?.parent;
      const selector = expression?.type === "switch_expression" ? expression.childForFieldName("condition") : null;
      for (const label of named(node)) if (label.type === "identifier") member(selector, label.text);
    } else if (node.type === "method_invocation") {
      const object = node.childForFieldName("object");
      const name2 = node.childForFieldName("name")?.text ?? "";
      const calls = argumentsOf(node);
      const aside = !object ? "" : object.text === "this" ? "this" : object.text === "super" ? "super" : null;
      if (aside === null) member(object, name2, calls);
      else {
        if (!object && info2.imports.some((item) => item.local === name2) && !scopes.some((scope) => scope.open) && !info2.symbols.some((symbol) => symbol.name.endsWith(`.${name2}`))) use(name2, calls);
        if (!object && !info2.imports.some((item) => item.local === name2)) wild(name2, calls);
        if (java && name2) fromAbove(name2, aside, calls);
      }
    } else if (!java && node.type === "invocation_expression") {
      const called = node.childForFieldName("function");
      const name2 = called?.type === "identifier" ? called : called?.type === "generic_name" ? named(called).find((child) => child.type === "identifier") : null;
      if (name2) wild(name2.text, argumentsOf(node));
    } else if (node.type === "method_reference") {
      const [object, name2] = named(node);
      if (object?.type === "identifier") {
        if (name2) member(object, name2.text);
        else {
          const path = typeAt(object);
          if (path) use(path);
        }
      }
    } else if (node.type === "field_access") member(node.childForFieldName("object"), node.childForFieldName("field")?.text);
    else if (node.type === "member_access_expression") {
      const name2 = node.childForFieldName("name");
      member(node.childForFieldName("expression"), (name2?.type === "generic_name" ? named(name2)[0] : name2)?.text, parent.type === "invocation_expression" ? argumentsOf(parent) : void 0);
    } else if (node.type === "conditional_access_expression") {
      const [object, then] = named(node);
      const call = then?.type === "invocation_expression" ? then.childForFieldName("function") : then;
      if (call?.type === "member_binding_expression") member(object, call.childForFieldName("name")?.text, then === call ? void 0 : argumentsOf(then));
    } else if (node.type === "object_creation_expression") {
      const type = made(node);
      if (named(node).some((child) => child.type === "class_body")) inherit(node, [plain(node.childForFieldName("type")?.text ?? "").replace(/<.*/s, "")], ["java.lang.Object"]);
      if (type) {
        use(`${type}.${type.slice(type.lastIndexOf(".") + 1)}`, argumentsOf(node));
        for (const item of named(node.childForFieldName("initializer"))) if (item.type === "assignment_expression" && item.childForFieldName("left")?.type === "identifier") use(`${type}.${item.childForFieldName("left")?.text}`);
      }
    } else if (staticStars.length && node.type === "identifier" && !writes(node, parent) && !elsewhere(node, parent)) {
      const qualifier = parent.type === "field_access" && parent.childForFieldName("object")?.id === node.id || parent.type === "member_access_expression" && parent.childForFieldName("expression")?.id === node.id || parent.type === "method_invocation" && parent.childForFieldName("object")?.id === node.id;
      if (!(qualifier && typeAt(node))) wild(node.text);
    }
    for (const child of named(node)) {
      const body2 = node.type === "object_creation_expression" && child.type === "class_body";
      if (body2) untold++;
      visit(child, node);
      if (body2) untold--;
    }
  };
  const inherit = (node, bases, given) => {
    if (bases.includes("?") || bases.length > 100) return;
    const members2 = membersOf3(node, java);
    const whole = node.type !== "interface_declaration" && !/\babstract\b/.test(modifiersOf(node)) && !(java && node.descendantsOfType("enum_constant").some((item) => item?.childForFieldName("body")));
    for (const base of bases) {
      if (!new RegExp("^\\p{Lu}[\\w$]*(\\.\\p{Lu}[\\w$]*)*$", "u").test(base) || own.has(rootSymbol(base))) continue;
      const heir = { members: members2.map(({ label }) => shapeOf(label)), bases: [...bases.filter((other) => other !== base), ...given] };
      if (whole) heirs.push({ of: "", name: base, heir });
      for (const { node: member2, label } of members2) {
        if (java && FOR_HEIRS.test(label.replace(/\(.*/s, ""))) continue;
        const only = named(member2).find((child) => child.type === "explicit_interface_specifier");
        if (only ? plain(only.text).replace(/<.*|\.$/s, "") === base : (java ? /@Override\b/ : /\boverride\b/).test(modifiersOf(member2))) heirs.push({ of: "", name: `${base}.${label.replace(/\(.*/s, "")}`, heir, ...label.endsWith(")") && { calls: [Number(shapeOf(label).split("/")[1])] } });
      }
    }
    const above = node.type === "class_declaration" && (!java || node.childForFieldName("superclass")) ? bases[0] : void 0;
    if (above && new RegExp("^(?!I\\p{Lu})\\p{Lu}[\\w$]*(\\.\\p{Lu}[\\w$]*)*$", "u").test(above)) for (const given2 of givenAbove(node, java)) use(`${above}.${above.slice(above.lastIndexOf(".") + 1)}`, given2);
  };
  const declare2 = (node) => {
    if (scopes.length > MAX_NESTED) return;
    const before = { scopes, locals, untold };
    if (node.type === "enum_declaration") untold++;
    inherit(node, basesOf(node, java), givenBy(node, java));
    const fields = /* @__PURE__ */ new Map();
    const body2 = node.childForFieldName("body");
    const parts2 = (at) => named(at).flatMap((child) => AROUND.has(child.type) ? parts2(child) : [child]);
    for (const child of named(node)) if (/^(formal_parameters|parameter_list)$/.test(child.type)) collect(child, fields);
    for (const item of parts2(body2)) {
      if (/^(field|constant|event_field)_declaration$/.test(item.type)) for (const inner of java ? [item] : named(item)) collectOwn(inner, fields);
      else if (item.type === "property_declaration") bind(fields, item.childForFieldName("name")?.text, typeName(item.childForFieldName("type")), item.childForFieldName("type"));
      else if (item.type === "method_declaration") bind(fields, `${item.childForFieldName("name")?.text}()`, typeName(item.childForFieldName(java ? "type" : "returns")));
    }
    const bases = basesOf(node, java).filter((name2) => java || node.type === "interface_declaration" || !new RegExp("(^|\\.)I\\p{Lu}", "u").test(name2));
    const above = java && node.type === "class_declaration" && node.childForFieldName("superclass") && new RegExp("^\\p{Lu}[\\w$]*(\\.\\p{Lu}[\\w$]*)*$", "u").test(bases[0]) ? bases[0] : void 0;
    scopes = [{ fields, open: java ? bases.length > 0 : bases.length > 0 || /\bpartial\b/.test(modifiersOf(node)), ...above && { above, beside: bases.slice(1) } }, ...scopes];
    for (const child of named(node)) if (child.id !== body2?.id) visit(child, node);
    for (const item of parts2(body2)) {
      locals = /* @__PURE__ */ new Map();
      if (!TYPES[item.type] && !/^(field|property)_declaration$/.test(item.type)) collect(item, locals);
      else if (!TYPES[item.type]) for (const child of named(item)) for (const inner of named(child)) collect(inner, locals);
      visit(item, body2);
    }
    ({ scopes, locals, untold } = before);
  };
  const collectOwn = (node, names) => {
    const type = node.childForFieldName("type");
    for (const item of named(node)) {
      if (item.type !== "variable_declarator") continue;
      const written = item.childForFieldName("dimensions") ? null : type;
      bind(names, item.childForFieldName("name")?.text, typeName(written), written);
    }
  };
  for (const item of info2.imports) for (const name2 of /* @__PURE__ */ new Set([rootSymbol(item.imported), item.imported])) use(name2);
  const main = /* @__PURE__ */ new Map();
  locals = main;
  for (const child of named(root)) if (child.type === "global_statement") collect(child, main);
  for (const child of named(root)) {
    locals = child.type === "global_statement" ? main : /* @__PURE__ */ new Map();
    visit(child, root);
  }
  return [...uses.values(), ...heirs];
}

// packages/graph/src/extract.ts
var GRAMMARS = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".jsx": "tsx",
  ".js": "tsx",
  ".mjs": "tsx",
  ".cjs": "tsx",
  ".vue": "typescript",
  ".svelte": "typescript",
  ".py": "python",
  ".go": "go",
  ".java": "java",
  ".cs": "c_sharp",
  ".rs": "rust"
};
var PACKAGES = {
  typescript: "tree-sitter-typescript",
  tsx: "tree-sitter-typescript",
  python: "tree-sitter-python",
  go: "tree-sitter-go",
  java: "tree-sitter-java",
  c_sharp: "tree-sitter-c-sharp",
  rust: "tree-sitter-rust"
};
function scriptsOf(source) {
  const lineAt = (offset) => source.slice(0, offset).split("\n").length;
  const ends = new Map([...source.matchAll(/^<\/([\w:.-]+)/gm)].map((end) => [end[1], end.index]));
  const starts = /<!--|^<([a-z][\w:.-]*)/gim;
  const lines = [];
  let [code, line, grammar] = ["", 1, "typescript"];
  for (let start2 = starts.exec(source); start2; start2 = starts.exec(source)) {
    const name2 = start2[1];
    if (name2?.toLowerCase() === "script") {
      const tag = /^(?:"[^"]*"|'[^']*'|[^>"'])*>/.exec(source.slice(starts.lastIndex))?.[0] ?? "";
      const from = starts.lastIndex + tag.length;
      const length = tag.endsWith("/>") ? 0 : source.slice(from).search(/<\/script/i);
      if (!tag || length < 0) break;
      if (!/\slang=["']?(ts|typescript)\b/i.test(tag)) grammar = "tsx";
      const src = /\ssrc=("[^"\n]+"|'[^'\n]+')/.exec(tag)?.[1];
      code += "\n".repeat(lineAt(from) - line) + (src ? `export * from ${src};` : "") + source.slice(from, from + length);
      line = lineAt(from + length);
      lines.push([lineAt(start2.index), line]);
      starts.lastIndex = from + length;
    } else if (!name2 || (ends.get(name2) ?? 0) > start2.index) {
      const end = source.indexOf(name2 ? `
</${name2}` : "-->", start2.index);
      if (end < 0) break;
      starts.lastIndex = end;
    }
  }
  return { code, lines, grammar };
}
var grammarOf = (path) => GRAMMARS[extname(path).toLowerCase()];
var isSupported = (path) => grammarOf(path) !== void 0 && !/(^|\/)vendor\/.*\.go$/i.test(path);
function wasm(file, pkg) {
  const bundled = join(dirname(fileURLToPath(import.meta.url)), file);
  return existsSync(bundled) ? bundled : createRequire(import.meta.url).resolve(`${pkg}/${file.replace(/\.br$/, "")}`);
}
var GO_NEW_VALUE = /(?<!\.|func |\) )\bnew\((?!\s*(?:(?:\*|\[\w*\]|map\[[\w.*]+\]|(?:<-)?chan(?:<-)? )*[\p{L}_]\w*(?:\.\w+)?(?:\[[\p{L}_*[][^{()"]*\])?|\w+ [\w.[\]]+|(?:struct|interface) ?\{[^}]*\})\s*\))/gu;
var PYTHON_TOKEN = /("""|''')(?:\\[^]|[^\\])*?\1|"(?:\\[^]|[^"\\\n])*"|'(?:\\[^]|[^'\\\n])*'|#.*|\b(?:class|def|type)\s+[\p{L}_][\p{L}\p{N}_]*\s*\[|[:=!<>]=|=\s*\*|[[\](){},:=]/gu;
function withoutDefaults(source) {
  let depth = 0;
  let bounded = false;
  let given = false;
  return source.replace(PYTHON_TOKEN, (token) => {
    if (/^(class|def|type)\b/.test(token)) {
      if (depth === 0) bounded = given = false;
      depth += 1;
      return token;
    }
    if (depth === 0) return token;
    if (token === "[" || token === "(" || token === "{") {
      depth += 1;
      return token;
    }
    if (token === "]" || token === ")" || token === "}") {
      depth -= 1;
      return token;
    }
    if (depth !== 1) return token;
    if (token === ",") bounded = given = false;
    else if (token === ":") bounded = true;
    else if (token.startsWith("=") && token !== "==" && !given) {
      given = true;
      return (bounded ? "|" : ":") + token.slice(1).replace("*", " ");
    }
    return token;
  });
}
var TYPE_PARTS = /\/\/.*|\/\*[^]*?\*\/|'[^'\n]*'|"[^"\n]*"|`[^`]*`|=>|[<>()[\]{};]/g;
var MAX_TYPE_ARGUMENTS = 2e3;
function typeArgumentsEnd(source, start2) {
  let depth = 0;
  TYPE_PARTS.lastIndex = start2;
  for (let part = TYPE_PARTS.exec(source); part && part.index < start2 + MAX_TYPE_ARGUMENTS; part = TYPE_PARTS.exec(source)) {
    if (/^[<([{]$/.test(part[0])) depth++;
    else if (/^[>)\]}]$/.test(part[0]) && --depth === 0) return part[0] === ">" ? part.index + 1 : -1;
    else if (part[0] === ";" && depth === 1) return -1;
  }
  return -1;
}
function plainTypeArguments(text, parser) {
  const tree = parser.parse(`type _ = _${text}`, null, { progressCallback: ({ hasError }) => hasError });
  if (!tree) {
    parser.reset();
    return null;
  }
  try {
    const args2 = tree.rootNode.descendantsOfType("type_arguments")[0];
    if (tree.rootNode.hasError || !args2) return null;
    const names = /* @__PURE__ */ new Set();
    const visit = (node) => {
      const whole = node.type === "call_expression" ? requested(node) !== null : /^(member_expression|nested_type_identifier|nested_identifier)$/.test(node.type) ? /^[\p{L}\p{N}_$.]+$/u.test(node.text) : REFERENCE_TYPES.has(node.type);
      if (whole) names.add(node.text);
      else for (const child of named2(node)) visit(child);
    };
    visit(args2);
    const plain2 = [...names].join("|").replace(/^(?=import\b|$)/, (_, at, all) => all ? "0|" : "0");
    const lines = "\n".repeat(text.split("\n").length - 1);
    return `<${plain2.padEnd(text.length - 2 - lines.length)}${lines}>`;
  } finally {
    tree.delete();
  }
}
function withPlainTypeArguments(source, parser) {
  let out2 = "";
  let done = 0;
  for (const { index } of source.matchAll(/(?<=[\p{L}\p{N}_$)\]])</gu)) {
    if (index < done) continue;
    const end = typeArgumentsEnd(source, index);
    if (end < 0) continue;
    const text = source.slice(index, end);
    if (!/^\s*`/.test(source.slice(end, end + 100)) && !(source[end] === "(" && /^<\s*(typeof\s+)?import\b/.test(text))) continue;
    const plain2 = plainTypeArguments(text, parser);
    if (plain2 === null) continue;
    out2 += source.slice(done, index) + plain2;
    done = end;
  }
  return out2 + source.slice(done);
}
function withParenthesizedOptionalTuples(source, parser, failed) {
  if (!failed) return source;
  const texts = failed.rootNode.descendantsOfType(["comment", "string_fragment", "regex", "regex_pattern", "jsx_text"]).map((node) => [node.startIndex, node.endIndex]).sort((left, right) => left[0] - right[0]);
  const edits = [];
  const prefix = "type _ = _";
  let textIndex = 0;
  for (const { index } of source.matchAll(/(?<=[\p{L}\p{N}_$)\]])</gu)) {
    while (textIndex < texts.length && texts[textIndex][1] <= index) textIndex++;
    if (textIndex < texts.length && texts[textIndex][0] <= index) continue;
    const end = typeArgumentsEnd(source, index);
    if (end < 0) continue;
    const call = /\s*\(/uy;
    call.lastIndex = end;
    if (!call.test(source)) continue;
    const text = source.slice(index, end);
    if (!text.includes("?") || !text.includes("[")) continue;
    const argsTree = parser.parse(`${prefix}${text}`, null, { progressCallback: ({ hasError }) => hasError });
    if (!argsTree) {
      parser.reset();
      continue;
    }
    try {
      if (argsTree.rootNode.hasError) continue;
      const args2 = argsTree.rootNode.descendantsOfType("type_arguments")[0];
      if (!args2) continue;
      for (const tuple of args2.descendantsOfType("tuple_type")) {
        const elements = named2(tuple).filter((child) => !child.type.endsWith("comment"));
        if (elements.length !== 1 || elements[0].type !== "optional_type") continue;
        const optional = elements[0];
        const type = optional.namedChildren.find((child) => child !== null && !child.type.endsWith("comment"));
        if (!type || type.type === "parenthesized_type") continue;
        const open = index + type.startIndex - prefix.length;
        const close = index + optional.endIndex - 1 - prefix.length;
        if (source[close] !== "?") continue;
        edits.push({ at: open, text: "(" }, { at: close, text: ")" });
      }
    } finally {
      argsTree.delete();
    }
  }
  if (!edits.length) return source;
  let out2 = source;
  for (const edit of edits.sort((left, right) => right.at - left.at)) {
    out2 = out2.slice(0, edit.at) + edit.text + out2.slice(edit.at);
  }
  return out2;
}
var IMPORT_TYPE_PARTS = /\/\/.*|\/\*[^]*?(?:\*\/|$)|\b(?:keyof|readonly)(?=\s+import\()|\bimport\(\s*(?:'[^'\n]*'|"[^"\n]*")\s*\)((?:\s*\.\s*[\p{L}\p{N}_$]+)+)(?:(?=\[)|(<)(?!\s*>))|'[^'\n]*'|"[^"\n]*"|`[^`]*(?:`|$)|=>|[<,]\s*>|[<>()[\]{}]/gu;
function withPlainImportTypes(source) {
  const open = [];
  let whole = true;
  const plain2 = source.replace(IMPORT_TYPE_PARTS, (part, name2, angle) => {
    if (/^(keyof|readonly)$/.test(part)) return " ".repeat(part.length);
    if (name2) {
      if (angle) open.push("import");
      return `${part.slice(0, part.lastIndexOf(name2))}${name2.replace(/[^\n]/g, " ").slice(0, -1)}|${angle ? "[" : ""}`;
    }
    if (!open.length) return part;
    if (/^[<([{]$/.test(part)) open.push(part);
    else if (/^[>)\]}]$/.test(part)) {
      const from = open.pop();
      if (from === "import" && part === ">") return "]";
      whole &&= /^(<>|\(\)|\[\]|\{\})$/.test(`${from}${part}`);
    } else if (/^[<,]\s*>$/.test(part)) whole = false;
    return part;
  });
  return whole && !open.length ? plain2 : source;
}
var TYPE_TOKENS = /(\/\/.*|\/\*[^]*?(?:\*\/|$))|'(?:[^'\\\n]+|\\.)*'?|"(?:[^"\\\n]+|\\.)*"?|`(?:[^`\\]+|\\[^])*`?|[\p{L}\p{N}_$]+|=>|\S/gu;
var BEFORE_A_TYPE = /^(?:abstract|asserts|extends|import|infer|is|keyof|new|readonly|typeof|unique)$/;
function withOverloadsApart(source) {
  let out2 = "";
  let done = 0;
  let open = null;
  let assigned = false;
  let last = "";
  let end = 0;
  for (const { 0: token, 1: comment, index } of source.matchAll(TYPE_TOKENS)) {
    if (comment) continue;
    const word = /^[\p{L}\p{N}_$]/u.test(token);
    const ended = last !== "=>" && /[\p{L}\p{N}_$'"`>)\]}]$/u.test(last) && !BEFORE_A_TYPE.test(last);
    if (!open) {
      if (word && /^(interface|type)$/.test(last)) {
        open = [];
        assigned = false;
      }
    } else if (!open.length && (assigned ? /^[;,=]$/.test(token) || ended && (word ? !/^(extends|is)$/.test(token) : /^[({]$/.test(token)) : !word && !/^[<{.,=]$/.test(token))) {
      open = null;
    } else if (/^[<([{]$/.test(token)) {
      if (token === "<" && ended && open.at(-1) === "{") {
        const gap = source.slice(end, index);
        if (gap.includes("\n")) {
          out2 += source.slice(done, end) + gap.replace(/[^\n]/g, " ").replace(" ", ";");
          done = index;
        }
      }
      open.push(token);
    } else if (/^[>)\]}]$/.test(token)) {
      const pair = `${open.pop()}${token}`;
      if (!/^(<>|\(\)|\[\]|\{\})$/.test(pair) || pair === "{}" && !assigned && !open.length) open = null;
    } else if (token === "=" && !open.length) assigned = true;
    last = token;
    end = index + token.length;
  }
  return out2 + source.slice(done);
}
var JAVA_TOKEN = /\/\/.*|\/\*[^]*?\*\/|"(?:\\.|[^"\\\n])*"|\bimport\s+module\s+[\p{L}_$][\p{L}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{N}_$]*)*\s*;|@(?:[\p{L}_$][\p{L}\p{N}_$]*\.)*[\p{L}_$][\p{L}\p{N}_$]*(?:\s*\([^()]*\))?|\{/gu;
var JAVA_ANNOTATION = /@(?:[\p{L}_$][\p{L}\p{N}_$]*\.)*[\p{L}_$][\p{L}\p{N}_$]*(?:\s*\([^()]*\))?/yu;
var JAVA_SPACE = /\s*/y;
function withoutUnsupportedJava(source) {
  let inType2 = false;
  const beforeVarargs = /* @__PURE__ */ new Map();
  const scanVarargs = (start2) => {
    let pos = start2;
    const seen = [];
    let result = false;
    for (; ; ) {
      if (beforeVarargs.has(pos)) {
        result = beforeVarargs.get(pos);
        break;
      }
      seen.push(pos);
      JAVA_SPACE.lastIndex = pos;
      pos += JAVA_SPACE.exec(source)[0].length;
      if (source.startsWith("...", pos)) {
        result = true;
        break;
      }
      JAVA_ANNOTATION.lastIndex = pos;
      if (!JAVA_ANNOTATION.test(source)) break;
      pos = JAVA_ANNOTATION.lastIndex;
    }
    for (const at of seen) beforeVarargs.set(at, result);
    return result;
  };
  return source.replace(JAVA_TOKEN, (token, offset) => {
    if (token.startsWith("@")) {
      return (beforeVarargs.has(offset) ? beforeVarargs.get(offset) : scanVarargs(offset)) ? token.replace(/./g, " ") : token;
    }
    inType2 ||= token === "{";
    return token.startsWith("import") && !inType2 ? token.replace(/./g, " ") : token;
  });
}
var RUST_TOKEN = /\/\/.*|\/\*[^]*?\*\/|\b(?:b|c)?r(#*)"[^]*?"\1|(?:\b(?:b|c))?"(?:\\[^]|[^"\\])*"|(?:\bb)?'(?:\\(?:x[\da-fA-F]{2}|u\{[\da-fA-F_]+\}|[^])|[^'\\\n])'|\bunsafe(?=\s+extern(?:\s+"[^"\n]*")?\s*\{)|\bsafe(?=\s+(?:fn|static)\b)|&+(?=raw\b(?!\s+(?:const|mut)\b))/gu;
function readableRust(source) {
  return source.replace(RUST_TOKEN, (token) => {
    if (token === "unsafe") return "      ";
    if (token === "safe") return "    ";
    return token.startsWith("&") ? " ".repeat(token.length) : token;
  });
}
var PYTHON_LAZY_IMPORT = /^([ \t]*)lazy([ \t]+)(import|from)\b/gm;
function withoutLazy(source) {
  return source.replace(PYTHON_LAZY_IMPORT, (_, indent, gap, keyword) => indent + keyword + " ".repeat(4 + gap.length));
}
function withPlainUsing(source) {
  if (!/\busing\b/.test(source)) return source;
  const brackets = [];
  let out2 = "";
  let i2 = 0;
  const scanTemplate = () => {
    const start2 = i2;
    while (i2 < source.length) {
      const ch = source[i2];
      if (ch === "\\") {
        i2 += i2 + 1 < source.length ? 2 : 1;
      } else if (ch === "`") {
        i2 += 1;
        out2 += source.slice(start2, i2);
        return;
      } else if (ch === "$" && source[i2 + 1] === "{") {
        i2 += 2;
        brackets.push("`");
        out2 += source.slice(start2, i2);
        return;
      } else {
        i2 += 1;
      }
    }
    out2 += source.slice(start2);
  };
  const token = /\/\/[^\n]*|\/\*[^]*?(?:\*\/|$)|'(?:\\[^]|[^'\\\n])*'|"(?:\\[^]|[^"\\\n])*"|`|[{}()[\]]|\bfor\s*\(\s*(?:await\s+)?using(?=\s+[\p{L}_$][\p{L}\p{N}_$]*\s+(?:of|in)\b)|\busing\b/gu;
  while (i2 < source.length) {
    token.lastIndex = i2;
    const match = token.exec(source);
    if (!match) {
      out2 += source.slice(i2);
      break;
    }
    if (match.index > i2) out2 += source.slice(i2, match.index);
    const part = match[0];
    i2 = match.index + part.length;
    if (part === "`") {
      out2 += part;
      scanTemplate();
      continue;
    }
    if (part === "{" || part === "(" || part === "[") {
      brackets.push(part);
      out2 += part;
      continue;
    }
    if (part === ")" || part === "]") {
      if (brackets.at(-1) === (part === ")" ? "(" : "[")) brackets.pop();
      out2 += part;
      continue;
    }
    if (part === "}") {
      out2 += part;
      while (brackets.length && !"{`".includes(brackets.at(-1))) brackets.pop();
      if (brackets.pop() === "`") scanTemplate();
      continue;
    }
    if (part !== "using" && !part.startsWith("for")) {
      out2 += part;
      continue;
    }
    if (part.startsWith("for")) {
      out2 += part.replace(/\bawait\b/, "     ").replace(/\busing$/, "const");
      continue;
    }
    const before = source.slice(Math.max(0, match.index - 200), match.index);
    const after = source.slice(i2, i2 + 200);
    const isUsingDecl = /(?:^|[;{}\n)]|=>)\s*(?:await\s+)?$/u.test(before) && /^\s+[\p{L}_$][\p{L}\p{N}_$]*\s*(?::[^=\n;{}()]*)?=/u.test(after);
    if (isUsingDecl) {
      const typed = /^\s+[\p{L}_$][\p{L}\p{N}_$]*\s*:/u.test(after);
      if (typed) {
        if (/\bawait\s+$/.test(before)) out2 = out2.replace(/\bawait(\s+)$/, "     $1");
        out2 += "const";
      } else {
        out2 += part;
      }
      continue;
    }
    const isPreservedName = /(?<!\.)\.\s*$/u.test(before) || /(?:^|[^\p{L}\p{N}_$.])(?:function\s*\*?|class|interface|type|enum|namespace|const|let|var|import|export|as)\s+$/u.test(before) || brackets.at(-1) === "{" && /(?:^|[,{;])\s*(?:(?:readonly|public|private|protected|static|abstract|override|async|get|set)\s+|\*\s*)?$/u.test(before) && /^\s*(?:[?!]?\s*(?::(?!=)|\((?:[^()]|\([^()]*\))*\)\s*[:{])|[,}]|\bas\b)/u.test(after);
    out2 += isPreservedName ? part : "usin_";
  }
  return out2;
}
function readable(source, grammar, parser, failed = null) {
  if (grammar === "go") return source.replace(GO_NEW_VALUE, "len(");
  if (grammar === "python") return withoutDefaults(withoutLazy(source));
  if (grammar === "java") return withoutUnsupportedJava(source);
  if (grammar === "rust") return readableRust(source);
  if (grammar !== "typescript" && grammar !== "tsx") return source;
  const tuples = withParenthesizedOptionalTuples(source, parser, failed);
  return withPlainTypeArguments(withPlainImportTypes(withPlainUsing(withOverloadsApart(tuples.replace(/(?<!&)&(?![&=])/g, "|").replace(/\bexport type \*/g, "export      *")))), parser);
}
var COMMENT = { start: /\/\*/g, end: "*/" };
var RAW_STRING = { start: /r#+(?=")/g, end: '"#' };
var FEW_OPEN = 20;
function withoutOpenComments(source, grammar) {
  if (grammar === "python") return source;
  return (grammar === "rust" ? [COMMENT, RAW_STRING] : [COMMENT]).reduce((text, { start: start2, end }) => {
    const last = text.lastIndexOf(end);
    const rest = text.slice(last < 0 ? 0 : last + end.length);
    if ((rest.match(start2)?.length ?? 0) <= FEW_OPEN) return text;
    return text.slice(0, text.length - rest.length) + rest.replace(start2, (open) => "".repeat(open.length));
  }, source);
}
var MAX_BROKEN_MS = 300;
var loading = null;
var parsers = /* @__PURE__ */ new Map();
async function loadGrammars(paths) {
  await loadExtractor();
  const packages = new Set([...paths].map(grammarOf).map((grammar) => grammar && PACKAGES[grammar]));
  const missing = Object.keys(PACKAGES).filter((grammar) => packages.has(PACKAGES[grammar]) && !parsers.has(grammar));
  for (const grammar of missing) {
    const parser = new Parser();
    const file = wasm(`tree-sitter-${grammar}.wasm.br`, PACKAGES[grammar]);
    parser.setLanguage(await Language.load(file.endsWith(".br") ? brotliDecompressSync(readFileSync(file)) : file));
    parsers.set(grammar, parser);
  }
  return missing.length > 0;
}
function loadExtractor() {
  loading ??= (async () => {
    await Parser.init({ locateFile: () => wasm("web-tree-sitter.wasm", "web-tree-sitter") });
    return (path, text, check) => {
      const component = COMPONENT.test(path) ? scriptsOf(text) : null;
      const [source, grammar] = component ? [component.code, component.grammar] : [text, grammarOf(path)];
      const parser = grammar && parsers.get(grammar);
      if (!parser) return null;
      const start2 = process.cpuUsage();
      const parse = (text2) => {
        const tree2 = parser.parse(text2, null, { progressCallback: ({ hasError }) => hasError && (check !== void 0 || process.cpuUsage(start2).user > MAX_BROKEN_MS * 1e3) });
        if (!tree2) parser.reset();
        return tree2;
      };
      const read = (text2) => {
        const tree2 = parse(text2);
        if (tree2 && !tree2.rootNode.hasError) return tree2;
        const again = readable(text2, grammar, parser, tree2);
        if (again === text2) return tree2;
        tree2?.delete();
        return parse(again);
      };
      const closed = withoutOpenComments(source, grammar);
      let tree = read(closed);
      if (closed !== source && tree && !tree.rootNode.hasError) {
        tree.delete();
        tree = read(source);
      }
      if (!tree) return null;
      try {
        if (check && tree.rootNode.hasError) return null;
        if (check === "names") return grammar === "python" ? extractPython(tree.rootNode, check) : /^(go|java|c_sharp|rust)$/.test(grammar ?? "") ? null : extract(tree.rootNode, check);
        if (grammar === "go") return extractGo(tree.rootNode, check);
        if (grammar === "java" || grammar === "c_sharp") return extractTypes(tree.rootNode, grammar, check);
        if (grammar === "rust") return extractRust(tree.rootNode, check);
        const info2 = grammar === "python" ? extractPython(tree.rootNode, check) : extract(tree.rootNode, check);
        if (component) {
          info2.scripts = component.lines;
          info2.namedExports?.set("default", null);
          info2.repeated = component.lines.length > 1 ? [] : info2.repeated?.filter((name2) => !info2.imports.some((item) => item.local === name2));
        }
        return info2;
      } finally {
        tree.delete();
      }
    };
  })();
  return loading;
}
var NOTHING = { refs: [], memberRefs: [] };
var REFERENCE_TYPES = /* @__PURE__ */ new Set(["identifier", "type_identifier", "shorthand_property_identifier"]);
var FUNCTION_VALUES = /* @__PURE__ */ new Set(["arrow_function", "function_expression", "function", "generator_function"]);
var DECLARATION_KINDS = {
  function_declaration: "function",
  generator_function_declaration: "function",
  function_signature: "function",
  class_declaration: "class",
  abstract_class_declaration: "class",
  class: "class",
  interface_declaration: "interface",
  type_alias_declaration: "type",
  enum_declaration: "enum",
  internal_module: "namespace",
  module: "namespace"
};
var MEMBER_KINDS = {
  method_definition: "method",
  method_signature: "method",
  abstract_method_signature: "method",
  public_field_definition: "field"
};
var named2 = (node) => node.namedChildren.filter((child) => child !== null);
function stringValue(node) {
  if (!node) return "";
  const fragment = named2(node).find((child) => child.type === "string_fragment");
  return fragment ? fragment.text : node.text.slice(1, -1);
}
function requested(call) {
  if (call?.type === "await_expression") call = named2(call)[0] ?? null;
  if (call?.type !== "call_expression") return null;
  const callee = call.childForFieldName("function");
  const [argument, more] = named2(call.childForFieldName("arguments") ?? call);
  if (callee?.type !== "import" && callee?.text !== "require" || argument?.type !== "string" || more) return null;
  return stringValue(argument) || null;
}
function requireInto(declarator, info2, nested = false) {
  const value = declarator.childForFieldName("value");
  if (nested) {
    const call = value?.type === "await_expression" ? named2(value)[0] : null;
    if (call?.type !== "call_expression" || call.childForFieldName("function")?.type !== "import") return false;
  }
  const from = requested(value);
  const name2 = declarator.childForFieldName("name");
  if (!from || !name2) return false;
  if (!nested && name2.type === "identifier") info2.imports.push({ local: name2.text, imported: "*", from });
  else if (name2.type !== "object_pattern") return false;
  for (const part of named2(name2)) {
    const [key, target] = [part.childForFieldName("key"), part.childForFieldName("value")];
    const [imported, local] = part.type === "shorthand_property_identifier_pattern" ? [part.text, part.text] : part.type === "pair_pattern" && key?.type === "property_identifier" && target?.type === "identifier" ? [key.text, target.text] : [];
    if (imported && local) info2.imports.push({ local: nested ? `import ${from} ${imported}` : local, imported, from });
  }
  return true;
}
function references(node, info2) {
  const refs = /* @__PURE__ */ new Set();
  const memberRefs = /* @__PURE__ */ new Set();
  const nested = [];
  const cursor = node.walk();
  let depth = 0;
  walk: for (; ; ) {
    const type = cursor.nodeType;
    if (type === "import" || type === "identifier" && cursor.nodeText === "require") {
      let from = null;
      if (cursor.currentFieldName === "function") {
        cursor.gotoParent();
        from = requested(cursor.currentNode);
        cursor.gotoFirstChild();
      }
      const local = `import ${from}`;
      if (from && refs.size < MAX_REFS) {
        if (!refs.has(local) && !info2.imports.some((item) => item.local === local)) info2.imports.push({ local, imported: "*", from });
        refs.add(local);
      }
    } else if (type === "import_from_statement" || type === "import_statement") nested.push(...pythonImports(cursor.currentNode));
    else if (REFERENCE_TYPES.has(type)) {
      if (refs.size < MAX_REFS) refs.add(cursor.nodeText);
    } else if (type === "member_expression" || type === "attribute" || type === "nested_type_identifier" || type === "nested_identifier") {
      const current = cursor.currentNode;
      const object = current.childForFieldName("object") ?? current.childForFieldName("module");
      const property = current.childForFieldName("property") ?? current.childForFieldName("name") ?? current.childForFieldName("attribute");
      if (object?.type === "identifier" && property && memberRefs.size < MAX_REFS) memberRefs.add(`${object.text}.${property.text}`);
    }
    if (cursor.gotoFirstChild()) {
      depth++;
      continue;
    }
    for (; ; ) {
      if (depth === 0) break walk;
      if (cursor.gotoNextSibling()) break;
      cursor.gotoParent();
      depth--;
    }
  }
  cursor.delete();
  const members2 = [...memberRefs];
  for (const item of new Map(nested.map((one) => [`${one.local} ${one.imported} ${one.from}`, one])).values()) {
    if (refs.size + memberRefs.size > 4 * MAX_REFS) break;
    const local = `import ${info2.imports.length} ${item.local}`;
    info2.imports.push({ ...item, local });
    refs.add(local);
    for (const member of members2) if (member.startsWith(`${item.local}.`)) memberRefs.add(local + member.slice(item.local.length));
  }
  return { refs: [...refs], memberRefs: [...memberRefs] };
}
function add(info2, name2, kind, range, exported, body2, self = name2, used = references(body2, info2)) {
  info2.symbols.push({
    name: name2,
    kind,
    startLine: range.startPosition.row + 1,
    endLine: range.endPosition.row + 1,
    exported,
    refs: used.refs.filter((ref) => ref !== self),
    memberRefs: used.memberRefs
  });
}
function members(owner, body2, info2, exported) {
  for (const member of named2(body2)) {
    const kind = MEMBER_KINDS[member.type];
    const name2 = member.childForFieldName("name");
    if (!kind || !name2 || name2.type !== "property_identifier" && name2.type !== "private_property_identifier") continue;
    add(info2, `${owner}.${name2.text}`, kind, member, exported, member, name2.text);
  }
}
function boundNames(node) {
  if (!node) return [];
  if (node.type === "identifier" || node.type === "shorthand_property_identifier_pattern") return [node.text];
  if (!node.type.endsWith("_pattern")) return [];
  const part = node.childForFieldName("left") ?? node.childForFieldName("value");
  return part ? boundNames(part) : named2(node).flatMap(boundNames);
}
function declare(node, outer, info2, exported) {
  if (node.type === "lexical_declaration" || node.type === "variable_declaration") {
    const declarators = named2(node).filter((child) => child.type === "variable_declarator");
    const names = [];
    for (const declarator of declarators) {
      if (!exported && requireInto(declarator, info2)) continue;
      const bound = boundNames(declarator.childForFieldName("name"));
      if (!bound.length) continue;
      const value = declarator.childForFieldName("value");
      const used = references(declarator, info2);
      for (const [i2, name3] of bound.entries()) add(info2, name3, value && FUNCTION_VALUES.has(value.type) ? "function" : "variable", declarators.length === 1 ? outer : declarator, exported, declarator, name3, i2 * used.refs.length > MAX_TOGETHER ? NOTHING : used);
      names.push(...bound);
    }
    return names;
  }
  if (node.type === "ambient_declaration") {
    const inner = named2(node)[0];
    return inner ? declare(inner, outer, info2, exported) : [];
  }
  const kind = DECLARATION_KINDS[node.type];
  const name2 = node.childForFieldName("name")?.text;
  if (!kind || !name2 || !/^[\w$.]+$/.test(name2)) return [];
  add(info2, name2, kind, outer, exported, node);
  if (kind === "class") {
    const body2 = node.childForFieldName("body");
    if (body2) members(name2, body2, info2, exported);
  }
  return [name2];
}
function importInto(node, info2) {
  const from = stringValue(node.childForFieldName("source"));
  const clause = named2(node).find((child) => child.type === "import_clause");
  if (!from || !clause) return;
  for (const part of named2(clause)) {
    if (part.type === "identifier") info2.imports.push({ local: part.text, imported: "default", from });
    else if (part.type === "namespace_import") {
      const local = named2(part).find((child) => child.type === "identifier");
      if (local) info2.imports.push({ local: local.text, imported: "*", from });
    } else if (part.type === "named_imports") {
      for (const specifier of named2(part)) {
        const name2 = specifier.type === "import_specifier" ? specifier.childForFieldName("name")?.text : void 0;
        if (name2) info2.imports.push({ local: specifier.childForFieldName("alias")?.text ?? name2, imported: name2, from });
      }
    }
  }
}
function exportInto(node, info2, localExports) {
  const isDefault = node.children.some((child) => child?.type === "default");
  const from = stringValue(node.childForFieldName("source"));
  const declaration = node.childForFieldName("declaration");
  if (declaration) {
    const names = declare(declaration, node, info2, true);
    if (!isDefault) {
      if (!names.length) info2.namedExports?.set("*", null).set("?", null);
      for (const name2 of names) info2.namedExports?.set(name2, null);
      return;
    }
    if (names[0]) info2.defaultExport = names[0];
    else {
      add(info2, "default", DECLARATION_KINDS[declaration.type] ?? "function", node, true, declaration);
      info2.defaultExport = "default";
    }
    return;
  }
  const value = node.childForFieldName("value");
  if (value) {
    if (value.type === "identifier") localExports.push([value.text, "default"]);
    else {
      add(info2, "default", FUNCTION_VALUES.has(value.type) ? "function" : "variable", node, true, value);
      info2.defaultExport = "default";
    }
    return;
  }
  const clause = named2(node).find((child) => child.type === "export_clause");
  if (clause) {
    for (const specifier of named2(clause)) {
      const name2 = specifier.type === "export_specifier" ? specifier.childForFieldName("name")?.text : void 0;
      if (!name2) continue;
      const exported = specifier.childForFieldName("alias")?.text ?? name2;
      if (from) info2.reexports.push({ exported, imported: name2, from });
      else localExports.push([name2, exported]);
    }
    return;
  }
  if (from) {
    const namespace = named2(node).find((child) => child.type === "namespace_export");
    const name2 = namespace ? named2(namespace).find((child) => child.type === "identifier")?.text : void 0;
    info2.reexports.push({ exported: name2 ?? "*", imported: "*", from });
  }
}
function testsInto(statement, info2, around = "test ", titles = "") {
  const call = statement.type === "expression_statement" ? named2(statement)[0] : void 0;
  const called = call?.childForFieldName("function");
  if (!called || !/^(identifier|member_expression)$/.test(called.type) || !/^(describe|it|test)(\.\w+)*$/.test(called.text)) return;
  const [title, ...rest] = named2(call.childForFieldName("arguments"));
  if (!title || !/^(string|template_string)$/.test(title.type) || title.text.includes("${")) return;
  const path = `${titles}\0${title.text.slice(1, -1)}`;
  const name2 = around + createHash("sha1").update(path).digest("hex").slice(0, 6);
  (info2.tests ??= []).push({ name: name2, title: title.text.slice(1, -1).replace(/\s+/g, " "), kind: "function", startLine: statement.startPosition.row + 1, endLine: statement.endPosition.row + 1, exported: false, refs: [], memberRefs: [] });
  if (name2.length < 100) for (const part of rest) for (const inner of named2(part.childForFieldName("body") ?? part)) testsInto(inner, info2, `${name2}.`, path);
}
function extract(root, check) {
  const info2 = { symbols: [], imports: [], reexports: [], defaultExport: null, exportAliases: {} };
  if (check === "exports") info2.namedExports = /* @__PURE__ */ new Map();
  const localExports = [];
  const topLevel = /* @__PURE__ */ new Set();
  for (const statement of named2(root)) {
    if (statement.type === "import_statement") importInto(statement, info2);
    else if (check === "imports") {
      if (statement.childForFieldName("source")) exportInto(statement, info2, localExports);
      for (const declarator of named2(statement)) {
        if (declarator.type === "variable_declarator") {
          topLevel.add(declarator.id);
          requireInto(declarator, info2);
        }
      }
    } else if (statement.type === "export_statement") exportInto(statement, info2, localExports);
    else if (statement.type === "expression_statement") {
      const inner = named2(statement)[0];
      if (inner && (inner.type === "internal_module" || inner.type === "module")) declare(inner, statement, info2, false);
      else {
        references(statement, info2);
        if (!check) testsInto(statement, info2);
      }
    } else declare(statement, statement, info2, false);
  }
  for (const [local, exported] of localExports) {
    if (exported !== "default") info2.namedExports?.set(exported, null);
    let known = false;
    for (const symbol of info2.symbols) {
      if (symbol.name !== local && !symbol.name.startsWith(`${local}.`)) continue;
      symbol.exported = true;
      known = true;
    }
    if (!known) continue;
    if (exported === "default") info2.defaultExport = local;
    else if (exported !== local) info2.exportAliases[exported] = local;
  }
  if (check === "imports") {
    const direct = importedFields(root, info2.imports);
    const seen = /* @__PURE__ */ new Set();
    for (const { imported, from } of info2.reexports) info2.imports.push({ local: "", imported, from });
    info2.modules = [];
    for (const node of root.descendantsOfType(["import_statement", "import_require_clause", "export_statement", "call_expression", "variable_declarator"])) {
      if (!node) continue;
      if (node.type === "variable_declarator") {
        if (!topLevel.has(node.id)) {
          const before = info2.imports.length;
          requireInto(node, info2, true);
          for (let i2 = info2.imports.length - 1; i2 >= before; i2--) {
            const item = info2.imports[i2];
            const key = `${item.from}\0${item.imported}`;
            if (seen.has(key)) info2.imports.splice(i2, 1);
            else seen.add(key);
          }
        }
        continue;
      }
      const from = stringValue(node.childForFieldName("source")) || requested(node);
      if (from) info2.modules.push({ from, names: [] });
      const name2 = direct.get(node.id);
      if (from && name2) info2.imports.push({ local: `import ${from} ${name2}`, imported: name2, from });
    }
  }
  if (check === "names") Object.assign(info2, freeNames(root));
  if (info2.namedExports) {
    const classes = classMembers(root);
    const kin = withParents(new Map([...declaredFields(root), ...classes]));
    const asked = signatures(root, kin);
    const enums = enumMembers(root);
    const objects = objectKeys(root);
    info2.kin = /* @__PURE__ */ new Map();
    info2.signatures = /* @__PURE__ */ new Map();
    info2.enums = /* @__PURE__ */ new Map();
    for (const name2 of info2.namedExports.keys()) {
      const local = Object.hasOwn(info2.exportAliases, name2) ? info2.exportAliases[name2] : name2;
      const own = classes.get(local);
      const members2 = enums.get(local) ?? (own?.of.length ? null : own?.statics) ?? objects.get(local);
      if (members2) info2.enums.set(name2, members2);
      const type = kin.get(local);
      info2.namedExports.set(name2, type?.of.length === 0 ? type.fields : null);
      const from = (parent) => info2.imports.find((item) => item.local === parent);
      if (type?.of.length) info2.kin.set(name2, { fields: type.fields, of: type.of.map((parent) => `${from(parent)?.imported} ${from(parent)?.from}`) });
      const signature = asked.get(local);
      if (signature) info2.signatures.set(name2, signature);
    }
    const main = info2.defaultExport && asked.get(info2.defaultExport);
    if (main) {
      for (const name2 of ["default", info2.defaultExport]) if (!info2.namedExports.has(name2)) info2.signatures.set(name2, main);
    }
    for (const item of info2.reexports) info2.namedExports.set(item.exported, null);
    const isModule = named2(root).some((node) => node.type === "export_statement");
    if (!isModule || /\bexports\b/.test(root.text)) for (const name2 of commonNames(root)) info2.namedExports.set(isModule ? "?" : name2, null).set("?", null);
    info2.repeated = repeated(root);
  }
  return info2;
}
var PYTHON_BLOCKS = /* @__PURE__ */ new Set(["if_statement", "elif_clause", "else_clause", "try_statement", "except_clause", "finally_clause", "with_statement", "for_statement", "while_statement", "block"]);
var targetNames = (target) => target?.type === "identifier" ? [target.text] : target && /_pattern$|^(pattern_list|tuple|list|as_pattern_target)$/.test(target.type) ? named2(target).flatMap(targetNames) : [];
function pythonTargets(assignment) {
  const names = [];
  for (let node = assignment; node?.type === "assignment"; node = node.childForFieldName("right")) names.push(...targetNames(node.childForFieldName("left")));
  return names;
}
var IMPORT_FAILS = /\b(ImportError|ModuleNotFoundError|(Base)?Exception)\b/;
function suppressesImport(statement) {
  return named2(statement).filter((part) => part.type === "with_clause").flatMap(named2).some((item) => {
    const value = item.childForFieldName("value");
    const call = value?.type === "as_pattern" ? named2(value)[0] : value;
    if (call?.type !== "call" || !/^((contextlib\.)?suppress|(pytest\.)?raises|self\.assertRaises)$/.test(call.childForFieldName("function")?.text ?? "")) return false;
    const given = call.childForFieldName("arguments");
    return !!given && named2(given).some((part) => !["keyword_argument", "string", "comment"].includes(part.type) && IMPORT_FAILS.test(part.text));
  });
}
function isHandled(node, known, then = false) {
  const once = (at, ask) => {
    if (!known.has(at.id)) known.set(at.id, ask());
    return known.get(at.id);
  };
  let child = node;
  for (let at = node.parent; at && at.type !== "function_definition"; child = at, at = at.parent) {
    if (then && at.type === "except_clause" && once(at, () => /^except[^:]*\b(ImportError|ModuleNotFoundError)\b/.test(at.text))) return true;
    if (at.type === "with_statement" && once(at, () => suppressesImport(at))) return true;
    if (at.type !== "try_statement" || at.childForFieldName("body")?.id !== child.id) continue;
    const goesOn = (clause) => {
      const caught = named2(clause).filter((part) => part.type !== "block" && part.type !== "comment");
      return !caught.length || caught.some((part) => IMPORT_FAILS.test(part.text));
    };
    if (once(at, () => named2(at).some((clause) => clause.type === "except_clause" && goesOn(clause)))) return true;
  }
  return false;
}
function pythonImports(node) {
  const module2 = node.childForFieldName("module_name");
  return node.childrenForFieldName("name").flatMap((item) => {
    if (!item) return [];
    const name2 = item.childForFieldName("name")?.text ?? item.text;
    const alias = item.childForFieldName("alias")?.text;
    return [module2 ? { local: alias ?? name2, imported: name2, from: pythonModule(module2.text) } : { local: alias ?? name2.split(".", 1)[0], imported: "*", from: pythonModule(name2) }];
  });
}
function isInner(node) {
  let around = node.parent;
  while (around && !/^(function|class)_definition$/.test(around.type)) around = around.parent;
  return around !== null;
}
function extractPython(root, check) {
  const info2 = { symbols: [], imports: [], reexports: [], defaultExport: null, exportAliases: {} };
  if (check === "exports") {
    info2.namedExports = /* @__PURE__ */ new Map();
    info2.signatures = /* @__PURE__ */ new Map();
    info2.enums = /* @__PURE__ */ new Map();
    info2.classes = /* @__PURE__ */ new Map();
  }
  const handled = /* @__PURE__ */ new Set();
  const known = /* @__PURE__ */ new Map();
  const standard = /* @__PURE__ */ new Map();
  const bind = (name2, fields = null, signature = null, members2 = null, all = null) => {
    if (name2 === "__getattr__") bind("?"), name2 = "*";
    const again = info2.namedExports?.has(name2);
    info2.namedExports?.set(name2, again ? null : fields);
    info2.signatures?.delete(name2);
    if (signature && !again) info2.signatures?.set(name2, signature);
    info2.enums?.delete(name2);
    if (members2 && !again) info2.enums?.set(name2, members2);
    info2.classes?.delete(name2);
    if (all && !again) info2.classes?.set(name2, all);
    standard.delete(name2);
  };
  const isEnum = (definition) => {
    const bases = (definition.childForFieldName("superclasses")?.namedChildren ?? []).map((base) => base?.text ?? "");
    const own = bases.filter((base) => !/^(str|int)$/.test(base) || info2.namedExports?.has(base));
    const [local = "", ...rest] = own[0]?.split(".") ?? [];
    return own.length === 1 && /^enum\.(\*\.)?(Enum|IntEnum|StrEnum|Flag|IntFlag)$/.test([standard.get(local), ...rest].join("."));
  };
  const isModel = (definition) => {
    const bases = (definition.childForFieldName("superclasses")?.namedChildren ?? []).map((base) => base?.text ?? "");
    const [local = "", ...rest] = bases[0]?.split(".") ?? [];
    return bases.length === 1 && /^pydantic\.(\*\.)?BaseModel$/.test([standard.get(local), ...rest].join("."));
  };
  let above = 0;
  const visit = (block, owner, top) => {
    for (const statement of named2(block)) {
      const node = statement.type === "decorated_definition" ? statement.childForFieldName("definition") : statement;
      if (!node) continue;
      if (node.type === "import_statement" || node.type === "import_from_statement") {
        if (owner) continue;
        for (const item of pythonImports(node)) {
          info2.imports.push(item);
          if (item.imported !== "*") info2.reexports.push({ exported: item.local, imported: item.imported, from: item.from });
          const qualified = `${item.from}.${item.imported}`;
          const isOnly = !info2.namedExports?.has(item.local) || standard.get(item.local) === qualified;
          bind(item.local);
          if ((item.from === "enum" || item.from === "pydantic") && isOnly) standard.set(item.local, qualified);
          if (check === "imports" && isHandled(node, known)) handled.add(item);
        }
        const from = pythonModule(node.childForFieldName("module_name")?.text ?? "");
        if (named2(node).some((child) => child.type === "wildcard_import")) {
          info2.imports.push({ local: "*", imported: "*", from });
          info2.reexports.push({ exported: "*", imported: "*", from });
          above = info2.namedExports?.size ?? 0;
          info2.namedExports?.set("*", null);
        }
      } else if (check === "imports") {
        if (!owner && PYTHON_BLOCKS.has(node.type)) visit(node, null, false);
      } else if (node.type === "function_definition" || node.type === "class_definition") {
        const name2 = node.childForFieldName("name")?.text;
        if (!name2) continue;
        const kind = node.type === "class_definition" ? "class" : owner ? "method" : "function";
        if (top) add(info2, owner ? `${owner}.${name2}` : name2, kind, statement, true, statement, name2);
        if (owner) continue;
        const decorators = named2(statement).filter((child) => child.type === "decorator");
        if (!top || !check) bind(name2);
        else if (kind === "class") bind(name2, pythonFields(node, decorators, false, !decorators.length && isModel(node)), decorators.length ? null : pythonConstructor(node), !decorators.length && isEnum(node) ? pythonEnum(node) : null, info2.classes && !decorators.length ? pythonMembers(node) : null);
        else bind(name2, null, decorators.length ? null : pythonSignature(node));
        const body2 = node.childForFieldName("body");
        if (top && kind === "class" && body2) visit(body2, name2, true);
      } else if (node.type === "type_alias_statement") {
        const name2 = node.childForFieldName("left")?.descendantsOfType("identifier")[0]?.text;
        if (!name2) continue;
        if (top) add(info2, owner ? `${owner}.${name2}` : name2, owner ? "field" : "type", statement, true, node, name2);
        if (!owner) bind(name2);
      } else if (node.type === "delete_statement") {
        if (!owner) {
          for (const id of node.descendantsOfType("identifier")) if (id && info2.namedExports?.has(id.text)) bind(id.text);
        }
      } else if (node.type === "expression_statement") {
        for (const assignment of named2(node)) {
          const names = pythonTargets(assignment);
          const used = top && names.length ? references(assignment, info2) : void 0;
          for (const [i2, name2] of names.entries()) {
            if (top) add(info2, owner ? `${owner}.${name2}` : name2, owner ? "field" : "variable", statement, true, assignment, name2, used && i2 * used.refs.length > MAX_TOGETHER ? NOTHING : used);
            if (!owner) bind(name2);
          }
          const target = assignment.childForFieldName("left");
          const object = target?.type === "attribute" ? target.childForFieldName("object")?.text : void 0;
          if (object && info2.namedExports?.has(object)) bind(object);
        }
      } else if (!owner && PYTHON_BLOCKS.has(node.type)) visit(node, null, false);
    }
  };
  visit(root, null, true);
  for (const name2 of [...info2.namedExports?.keys() ?? []].slice(0, above)) {
    info2.namedExports?.set(name2, null);
    info2.signatures?.delete(name2);
    info2.enums?.delete(name2);
    info2.classes?.delete(name2);
  }
  for (const node of check === "exports" ? root.descendantsOfType(["for_statement", "as_pattern_target", "named_expression"]) : []) {
    if (node && !isInner(node)) targetNames(node.childForFieldName("left") ?? node.childForFieldName("name") ?? node).forEach((name2) => bind(name2));
  }
  for (const name2 of info2.enums?.keys() ?? []) if (new RegExp(`\\bsetattr\\(\\s*${name2}\\b|\\b(extend_enum|_add_alias_)\\(`).test(root.text)) info2.enums?.delete(name2);
  if (check === "imports") {
    info2.modules = [];
    const inner = [];
    for (const node of root.descendantsOfType(["import_statement", "import_from_statement"])) {
      if (node && isInner(node) && !isHandled(node, known)) inner.push(...pythonImports(node));
      if (!node || isHandled(node, known, true)) continue;
      const module2 = node.childForFieldName("module_name");
      const names = node.childrenForFieldName("name").flatMap((item) => item ? [item.childForFieldName("name")?.text ?? item.text] : []);
      if (module2) info2.modules.push({ from: pythonModule(module2.text), names });
      else for (const name2 of names) info2.modules.push({ from: pythonModule(name2), names: [] });
    }
    importedPythonFields(root, info2.imports);
    for (const item of handled) item.indirect = true;
    info2.imports.push(...inner.map((item) => ({ ...item, local: `import ${item.local}` })));
  }
  if (check === "names") Object.assign(info2, freeNames(root));
  return info2;
}

// packages/graph/src/graph.ts
import { posix as posix2 } from "node:path";
import { isDeepStrictEqual } from "node:util";
var MAX_REEXPORT_DEPTH = 5;
var languageOf = (path) => path.slice(path.lastIndexOf(".")).toLowerCase();
var nearness = (a, b) => {
  const [x, y] = [a.split("/"), b.split("/")];
  const at = x.findIndex((part, i2) => part !== y[i2]);
  return at < 0 ? x.length : at;
};
var CodeGraph = class {
  universe = /* @__PURE__ */ new Set();
  entries = /* @__PURE__ */ new Map();
  aliases = { baseUrl: null, paths: [] };
  /** target file -> name -> ids of the symbols using it */
  incoming = /* @__PURE__ */ new Map();
  /** file -> files that re-export from it */
  reexporters = /* @__PURE__ */ new Map();
  /** Go: folder -> its files, and the name of the package others import from it */
  folders = /* @__PURE__ */ new Map();
  /** Java, C#: language and name of an outermost type -> the files that declare it */
  types = /* @__PURE__ */ new Map();
  /** C#: file -> the namespaces of its `global using`s */
  globalUsings = /* @__PURE__ */ new Map();
  /** What import paths resolve to has changed: every file's edges are recomputed at the next question. */
  stale = false;
  /** Whether any file in `this.universe` has a React Native platform suffix. */
  hasPlatforms = false;
  /** Every source file of the repository, parsed yet or not: what an import path can resolve to. */
  setUniverse(paths) {
    const next = new Set(paths);
    if (next.size === this.universe.size && [...next].every((path) => this.universe.has(path))) return;
    this.universe = next;
    this.hasPlatforms = [...next].some(hasPlatformSuffix);
    for (const path of [...this.entries.keys()]) if (!next.has(path)) this.forget(path);
    this.stale = true;
  }
  setAliases(aliases) {
    if (isDeepStrictEqual(aliases, this.aliases)) return;
    this.aliases = aliases;
    this.stale = true;
  }
  set(path, info2) {
    if (!this.stale && this.entries.has(path)) this.unlink(path);
    const wrapped = this.wraps(path);
    const top = /* @__PURE__ */ new Map();
    for (const symbol of info2.symbols) if (!top.has(symbol.name)) top.set(symbol.name, symbol);
    if (info2.sees) {
      this.forget(path);
      if (info2.global) this.globalUsings.set(path, info2.global);
      for (const name2 of top.keys()) {
        if (name2.includes(".")) continue;
        const key = languageOf(path) + name2;
        if (!this.types.has(key)) this.types.set(key, /* @__PURE__ */ new Set());
        this.types.get(key).add(path);
      }
    }
    this.entries.set(path, { info: info2, top, out: /* @__PURE__ */ new Map(), fileOut: [], reexportFrom: [] });
    if (this.wraps(path) !== wrapped) this.stale = true;
    if (info2.package) {
      const folder = packageFolder(path);
      let known = this.folders.get(folder);
      if (!known) this.folders.set(folder, known = { files: /* @__PURE__ */ new Set(), name: null });
      known.files.add(path);
      if (!path.endsWith("_test.go") && info2.package !== "main" && known.name !== info2.package) {
        known.name = info2.package;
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
  delete(path) {
    if (!this.entries.has(path)) return;
    if (!this.stale) this.unlink(path);
    this.forget(path);
  }
  forget(path) {
    const entry = this.entries.get(path);
    if (entry?.info.sees) for (const name2 of entry.top.keys()) this.types.get(languageOf(path) + name2)?.delete(path);
    this.entries.delete(path);
    this.globalUsings.delete(path);
    if (path.endsWith(".go")) this.folders.get(packageFolder(path))?.files.delete(path);
  }
  has(path) {
    return this.entries.has(path);
  }
  get size() {
    return this.entries.size;
  }
  file(path) {
    return this.entries.get(path)?.info ?? null;
  }
  symbol(id) {
    const { path, symbol } = splitNodeId(id);
    return symbol && this.entries.get(path)?.top.get(symbol) || null;
  }
  /** What this node uses: other symbols of the repository, or whole files when no symbol can be named. */
  uses(id) {
    this.refresh();
    const { path, symbol } = splitNodeId(id);
    const entry = this.entries.get(path);
    if (!entry) return [];
    const raw = symbol ? entry.out.get(symbol) ?? [] : [...entry.fileOut, ...[...entry.out.values()].flat()];
    const found = /* @__PURE__ */ new Set();
    for (const target of raw) {
      if (target.file.startsWith("*")) {
        for (const file of this.declarers(path, target.name)) if (symbol || file !== path) found.add(nodeId(file, target.name));
        continue;
      }
      for (const resolved of this.canonicalAll(target.file, target.name, 0)) {
        if (resolved.endsWith("/") || target.maybe && !splitNodeId(resolved).symbol) continue;
        if (resolved !== id && splitNodeId(resolved).path !== (symbol ? "" : path)) found.add(resolved);
      }
    }
    return [...found].sort();
  }
  /**
   * Who uses this node. Uses of a class member cannot be told apart by syntax
   * (`x.save()` could be anyone's `save`), so a member answers for its class.
   */
  usedBy(id) {
    this.refresh();
    const { path, symbol } = splitNodeId(id);
    const found = /* @__PURE__ */ new Set();
    if (!symbol) {
      const folder = this.incoming.get(packageFolder(path));
      const shared = folder ? [...this.entries.get(path)?.top.keys() ?? []].map((name2) => folder.get(name2) ?? []) : [];
      for (const users of [...this.incoming.get(path)?.values() ?? [], ...shared]) for (const user of users) if (splitNodeId(user).path !== path) found.add(user);
      if (this.entries.get(path)?.info.sees) {
        for (const name2 of this.entries.get(path).top.keys()) if (!name2.includes(".")) for (const user of this.usedBy(nodeId(path, name2))) found.add(user);
      }
      return this.withoutFiles(found);
    }
    const root = rootSymbol(symbol);
    for (const [file, name2] of this.knownAs(path, root)) {
      for (const user of this.incoming.get(file)?.get(name2) ?? []) {
        const from = splitNodeId(user);
        if (from.path === path && rootSymbol(from.symbol) === root) continue;
        if (file.startsWith("*") && !this.declarers(from.path, root).includes(path)) continue;
        found.add(user);
      }
    }
    return this.withoutFiles(found);
  }
  /** A file that uses it outside its declarations is named by its path, and not also when one of its declarations is named. */
  withoutFiles(found) {
    const named3 = new Set([...found].filter((id) => splitNodeId(id).symbol).map((id) => splitNodeId(id).path));
    return [...found].filter((id) => splitNodeId(id).symbol || !named3.has(id)).sort();
  }
  /** A partial path, when it names exactly one file. */
  uniqueFile(tail) {
    if (!tail) return null;
    const files = [...this.entries.keys()].filter((path) => path.endsWith(`/${tail}`));
    return files.length === 1 ? files[0] ?? null : null;
  }
  /** Node ids for a file path, a `path#Symbol`, or a bare symbol or member name. */
  find(query, limit = 20) {
    this.refresh();
    const q = query.trim().replace(/^\.\//, "");
    if (!q) return [];
    const { path, symbol } = splitNodeId(q);
    if (symbol) {
      const resolved = this.entries.has(path) ? path : this.uniqueFile(path);
      if (!resolved) return [];
      const id = nodeId(resolved, symbol);
      return this.symbol(id) ? [id] : [];
    }
    if (this.entries.has(q)) return [q];
    const found = [];
    for (const [entryPath, entry] of this.entries) {
      for (const name2 of entry.top.keys()) {
        if (name2 !== q && !name2.endsWith(`.${q}`)) continue;
        found.push(nodeId(entryPath, name2));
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
  containing(query, limit = 20) {
    const q = query.trim().replace(/^\.\//, "").toLowerCase();
    if (!q) return [];
    const first = [];
    const rest = [];
    const look = (text, separator, path, name2) => {
      const low = text.toLowerCase();
      if (!low.includes(q)) return;
      const list = low.startsWith(q) || low.includes(separator + q) ? first : rest;
      if (list.length < limit) list.push(nodeId(path, name2));
    };
    for (const [path, entry] of this.entries) {
      look(path, "/", path);
      for (const name2 of entry.top.keys()) look(name2, ".", path, name2);
    }
    return [...first, ...rest].slice(0, limit);
  }
  // ---- building ------------------------------------------------------------------------------
  refresh() {
    if (!this.stale) return;
    this.incoming.clear();
    this.reexporters.clear();
    this.stale = false;
    for (const path of this.entries.keys()) this.link(path);
  }
  use(file, name2, user) {
    let byName = this.incoming.get(file);
    if (!byName) this.incoming.set(file, byName = /* @__PURE__ */ new Map());
    let users = byName.get(name2);
    if (!users) byName.set(name2, users = /* @__PURE__ */ new Set());
    users.add(user);
  }
  link(path) {
    const entry = this.entries.get(path);
    if (!entry) return;
    const { info: info2 } = entry;
    const folder = info2.package ? packageFolder(path) : null;
    const imports = /* @__PURE__ */ new Map();
    entry.fileOut = [];
    const fileUses = [];
    const everything = [];
    const inner = /* @__PURE__ */ new Map();
    const language = `*${languageOf(path)}`;
    if (info2.sees) {
      for (const symbol of info2.symbols) if (symbol.kind !== "method" && symbol.kind !== "field" && symbol.name.includes(".")) inner.set(symbol.name.slice(symbol.name.lastIndexOf(".") + 1), symbol.name);
    }
    for (const item of info2.imports) {
      if (info2.sees) {
        const target = { file: language, name: rootSymbol(item.imported) };
        imports.set(item.local, [target]);
        entry.fileOut.push(target);
        fileUses.push(target);
        continue;
      }
      const module2 = /\.(py|rs)$/.test(path) && item.imported !== "*" ? this.resolve(path, `${item.from}${path.endsWith(".py") ? "/" : "::"}${item.imported}`) : null;
      const files = module2 ? [module2] : this.resolveImports(path, item);
      const targets = [];
      for (const file of files) {
        if (!file || file === path) continue;
        if (item.local === "*" && path.endsWith(".rs")) everything.push(file);
        const target = { file, name: module2 || item.imported === "*" ? "" : item.imported };
        targets.push(target);
        imports.set(item.local || this.packageName(item, file), targets);
        entry.fileOut.push(target);
        if (!path.endsWith(".rs") || !info2.reexports.some((re) => re.from === item.from && re.imported === item.imported && re.exported === item.local)) fileUses.push(target);
      }
    }
    for (const target of fileUses) this.use(target.file, target.name, path);
    entry.out = /* @__PURE__ */ new Map();
    for (const symbol of info2.symbols) {
      const user = nodeId(path, symbol.name);
      const root = rootSymbol(symbol.name);
      const targets = entry.out.get(symbol.name) ?? [];
      const seen = new Set(targets.map((t) => `${t.file}
${t.name}`));
      const add2 = (file, name2, maybe) => {
        const key = `${file}
${name2}`;
        if (seen.has(key)) return;
        seen.add(key);
        targets.push({ file, name: name2, ...maybe && { maybe } });
        this.use(file, name2, user);
      };
      for (const ref of symbol.refs) {
        if (ref === root && entry.top.has(root)) continue;
        if (entry.top.has(ref)) add2(path, ref);
        else {
          const importedList = imports.get(ref);
          if (importedList?.length) {
            for (const imported of importedList) {
              if (imported.name !== "" || !symbol.memberRefs.some((member) => member.startsWith(`${ref}.`))) add2(imported.file, imported.name);
            }
          } else if (folder) add2(folder, ref);
          else if (info2.sees) inner.has(ref) ? add2(path, inner.get(ref)) : add2(language, ref);
          else for (const file of everything) add2(file, ref, true);
        }
      }
      for (const member of symbol.memberRefs) {
        const dot = member.indexOf(".");
        const namespaces = imports.get(member.slice(0, dot));
        for (const namespace of namespaces ?? []) if (namespace.name === "") add2(namespace.file, member.slice(dot + 1));
      }
      entry.out.set(symbol.name, targets);
    }
    entry.reexportFrom = info2.reexports.map((item) => this.resolveImports(path, item));
    for (const files of entry.reexportFrom) {
      for (const file of files) {
        let set = this.reexporters.get(file);
        if (!set) this.reexporters.set(file, set = /* @__PURE__ */ new Set());
        set.add(path);
      }
    }
  }
  unlink(path) {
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
  resolve(from, specifier, among = this.universe, sure = false) {
    const platforms = among === this.universe ? this.hasPlatforms : true;
    const found = resolveAmong(from, specifier, among, this.aliases, this.universe, sure, platforms);
    if (!found || specifier.includes("/") || !this.wraps(found)) return found;
    return this.resolve(from, specifier, new Set([...among].filter((path) => path !== found)), sure);
  }
  /** Python: openai.py that imports `openai` itself. A bare `openai` beside it is the library too, not this file. */
  wraps(path) {
    const name2 = posix2.basename(path, ".py");
    return path.endsWith(".py") && this.entries.get(path)?.info.imports.some(({ from }) => from === name2 || from.startsWith(`${name2}/`)) === true;
  }
  /** Every file an import names (multiple for React Native platform files). */
  resolveAll(from, specifier, among = this.universe, sure = false) {
    const platforms = among === this.universe ? this.hasPlatforms : true;
    const found = resolveAllAmong(from, specifier, among, this.aliases, this.universe, sure, platforms);
    if (!found.length || specifier.includes("/") || !this.wraps(found[0])) return found;
    return this.resolveAll(from, specifier, new Set([...among].filter((path) => path !== found[0])), sure);
  }
  /** The same for an import of which the name is known too. */
  resolveImport(from, item) {
    return this.resolve(from, item.from) ?? besideScript(from, `${item.from}/${item.imported}`, (path) => this.universe.has(path), (path, name2) => this.entries.get(path)?.top.has(name2) === true);
  }
  /** Every file an import of which the name is known names (multiple for React Native platform files). */
  resolveImports(from, item) {
    const found = this.resolveAll(from, item.from);
    if (found.length) return found;
    const beside = besideScript(from, `${item.from}/${item.imported}`, (path) => this.universe.has(path), (path, name2) => this.entries.get(path)?.top.has(name2) === true);
    return beside ? [beside] : [];
  }
  /** C#: what the `global using`s of its project add to a file. shortcut: those of the files in the folders above it, read the project file when that misses some. */
  globals(path) {
    return [...this.globalUsings].flatMap(([file, spaces]) => path.startsWith(packageFolder(file).replace(/^\.\/$|Properties\/$/, "")) ? spaces : []);
  }
  /** Java, C#: the namespaces the type `name` can be in for a file, the nearest first: that of an import of its name, or those the file sees. */
  spacesOf(path, name2, info2) {
    const named3 = info2.imports.filter((item) => rootSymbol(item.imported) === name2).map((item) => item.from);
    return named3.length ? named3 : [...info2.sees ?? [], ...this.globals(path)];
  }
  /** Java, C#: every file with an outermost type of this name, in the language of `path`. */
  named(path, name2) {
    return [...this.types.get(languageOf(path) + name2) ?? []];
  }
  /**
   * Java, C#: the files that declare the type `name` means in the file `path`: an import of its name first, then the
   * namespaces the file sees, the nearest first. Several for a partial class.
   */
  declarers(path, name2, info2 = this.file(path)) {
    const files = [...this.types.get(languageOf(path) + name2) ?? []];
    if (!info2?.sees || !files.length) return [];
    for (const space of this.spacesOf(path, name2, info2)) {
      const found = files.filter((file) => (this.entries.get(file)?.top.get(name2)?.namespace ?? "") === space).sort((a, b) => nearness(b, path) - nearness(a, path));
      if (found.length) return path.endsWith(".java") ? found.slice(0, 1) : found;
    }
    return [];
  }
  /** The files of a Go package, as `packageFolder` writes it. */
  filesOf(folder) {
    return [...this.folders.get(folder)?.files ?? []];
  }
  /** The name an import has when none is written: that of the package, or by custom the end of its path. */
  packageName({ from }, folder) {
    return folder && this.folders.get(folder)?.name || from.replace(/\/v\d+$/, "").split("/").at(-1);
  }
  /** Go: the folder of the package that `qualifier` stands for in a file with these imports; null when it is not in this repository. */
  qualified(path, imports, qualifier) {
    for (const item of imports) {
      if (item.local && item.local !== qualifier) continue;
      const folder = this.resolve(path, item.from);
      if (item.local || this.packageName(item, folder) === qualifier) return folder;
    }
    return null;
  }
  /** Whether this file may use something of one of `sources`: it imports one, or is of the same package. */
  reaches(path, sources) {
    const info2 = this.file(path);
    if (!info2) return false;
    if (info2.sees) {
      const spaces = /* @__PURE__ */ new Set([...info2.sees, ...this.globals(path), ...info2.imports.map((item) => item.from)]);
      return [...sources].some((source) => languageOf(source) === languageOf(path) && (this.file(source)?.symbols.some((symbol) => spaces.has(symbol.namespace ?? "")) ?? true));
    }
    const targets = new Set([...info2.imports, ...info2.reexports].flatMap((item) => this.resolveImports(path, item)));
    if (info2.package) targets.add(packageFolder(path));
    return [...sources].some((source) => targets.has(source) || source.endsWith(".go") && targets.has(packageFolder(source)));
  }
  /** Where `name`, imported from `file`, is declared, by the files of this checkout; an empty symbol when that cannot be told. */
  origin(file, name2) {
    this.refresh();
    return splitNodeId(this.canonical(file, name2, 0));
  }
  /** Every file where `name`, imported from `file`, is declared (multiple for React Native platform re-exports). */
  origins(file, name2) {
    this.refresh();
    const out2 = this.canonicalAll(file, name2, 0).map(splitNodeId);
    const seen = /* @__PURE__ */ new Set();
    return out2.filter((item) => {
      const key = `${item.path}\0${item.symbol}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  /** The node that `name`, as exported by `file`, really is: follows default exports, aliases and re-exports. */
  canonical(file, name2, depth) {
    return this.canonicalAll(file, name2, depth)[0] ?? file;
  }
  canonicalAll(file, name2, depth) {
    const entry = this.entries.get(file);
    if (name2 && file.endsWith("/")) {
      const files = [...this.folders.get(file)?.files ?? []].filter((path) => this.entries.get(path)?.top.has(name2)).sort();
      const found2 = files.find((path) => !path.endsWith("_test.go")) ?? files[0];
      return found2 ? [nodeId(found2, name2)] : [file];
    }
    if (!name2 || !entry || depth > MAX_REEXPORT_DEPTH) return [file];
    const { info: info2 } = entry;
    if (name2 === "default" && info2.defaultExport && entry.top.has(info2.defaultExport)) return [nodeId(file, info2.defaultExport)];
    if (name2 !== "default" && entry.top.has(name2)) return [nodeId(file, name2)];
    const alias = info2.exportAliases[name2];
    if (alias && entry.top.has(alias)) return [nodeId(file, alias)];
    for (const [index, item] of info2.reexports.entries()) {
      const sources = entry.reexportFrom[index] ?? [];
      if (!sources.length || item.exported !== name2) continue;
      if (item.imported === "*") return sources;
      const all = sources.flatMap((source) => this.canonicalAll(source, item.imported, depth + 1));
      const declared = all.filter((id) => splitNodeId(id).symbol);
      return declared.length ? declared : all;
    }
    const found = [];
    for (const [index, item] of info2.reexports.entries()) {
      const sources = entry.reexportFrom[index] ?? [];
      if (!sources.length || item.exported !== "*" || name2 === "default") continue;
      for (const source of sources) {
        for (const resolved of this.canonicalAll(source, name2, depth + 1)) {
          if (splitNodeId(resolved).symbol) found.push(resolved);
        }
      }
      if (found.length) return found;
    }
    return [file];
  }
  /** Every `(file, name)` an importer can write to reach this symbol: itself, its aliases, and re-exports of it. */
  knownAs(path, symbol) {
    const found = /* @__PURE__ */ new Map();
    let frontier = [[path, symbol]];
    const entry = this.entries.get(path);
    if (entry?.info.sees) return [[path, symbol], [`*${languageOf(path)}`, symbol]];
    if (entry?.info.package) frontier.push([packageFolder(path), symbol]);
    if (entry?.info.defaultExport === symbol) frontier.push([path, "default"]);
    for (const [exported, local] of Object.entries(entry?.info.exportAliases ?? {})) if (local === symbol) frontier.push([path, exported]);
    for (let depth = 0; depth <= MAX_REEXPORT_DEPTH && frontier.length > 0; depth++) {
      const next = [];
      for (const pair of frontier) {
        const key = `${pair[0]}
${pair[1]}`;
        if (found.has(key)) continue;
        found.set(key, pair);
        const [file, name2] = pair;
        for (const barrel of this.reexporters.get(file) ?? []) {
          const via = this.entries.get(barrel);
          if (!via) continue;
          for (const [index, item] of via.info.reexports.entries()) {
            if (!via.reexportFrom[index]?.includes(file)) continue;
            if (item.exported === "*" && name2 !== "default") next.push([barrel, name2]);
            else if (item.imported === name2) next.push([barrel, item.exported]);
          }
        }
      }
      frontier = next;
    }
    return [...found.values()];
  }
};
export {
  CodeGraph,
  TOP_LEVEL,
  goType,
  isRead,
  isSupported,
  loadExtractor,
  loadGrammars,
  nodeId,
  outermost,
  rootSymbol,
  shapeOf,
  splitNodeId,
  symbolsAt,
  symbolsOverlap
};
