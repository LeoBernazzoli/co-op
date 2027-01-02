/**
 * What the local web page shows: the part of the code graph where something
 * is happening (someone's change, someone's plan, a recorded decision), with
 * what sits one step away from it.
 */
import { TOP_LEVEL, nodeId, splitNodeId, symbolsOverlap } from '@coop/graph/model';
import { changedAt, type Decision, type Light, type PlanTask } from '@coop/protocol';
import { ACTIVE_WINDOW_MS } from './policy.ts';

/** The lookups the picture needs from the code graph. */
export interface GraphLookup {
  file(path: string): unknown;
  symbol(id: string): { kind: string; startLine: number; endLine: number } | null;
  uses(id: string): string[];
  usedBy(id: string): string[];
}

export interface ViewPerson {
  /** The checkout's client id, or `me`. */
  id: string;
  user: string;
  own: boolean;
  online: boolean;
  branch: string;
  /** What the developer asked their agent to do. */
  what: string;
  updatedAt: number;
  plan: { title: string; text: string; tasks: PlanTask[]; nodes: string[] } | null;
  lights: Light[];
}

/** `person` indexes the people list. */
export interface ViewLight {
  person: number;
  kind: Light['kind'];
  touchedAt: number;
  active: boolean;
  commit: string | undefined;
}

export interface ViewNode {
  id: string;
  path: string;
  /** Empty for a whole file. */
  symbol: string;
  kind: string;
  lines: [number, number] | null;
  /** Named by someone's light or by a decision, but not declared in this checkout. */
  missing: boolean;
  /** At most one per person: an edit wins over an intent. */
  lights: ViewLight[];
  decisions: number;
  /** In the picture only because it is one step away from a node that has lights or decisions. */
  context: boolean;
}

/** Two people or more on the same code, or on code that uses each other's; at least one of them changes it. */
export interface ViewOverlap {
  /** True: `ids` is `[from, to]`, from uses to. False: a whole file or a declaration, then what others have inside it. */
  uses: boolean;
  /** Node ids, not indexes: the picture may have no room for them. */
  ids: string[];
  /** One per person. */
  lights: ViewLight[];
}

export interface ViewGraph {
  nodes: ViewNode[];
  /** `[from, to]` indexes into `nodes`: from uses to. */
  edges: [number, number][];
  /** Found among all lights, whatever the picture leaves out: what is being edited right now first, `MAX_OVERLAPS` at most. */
  overlaps: ViewOverlap[];
  moreOverlaps: number;
  /** Nodes left out because the picture was full. */
  hidden: number;
}

export const MAX_VIEW_NODES = 140;
const MAX_OVERLAPS = 100;
const MAX_NEIGHBOURS = 6;

/** By the rule of the stop: a whole file overlaps all that is in it, a class its members. And over a link, when both ends are lit. A commit both have is no overlap. */
function findOverlaps(nodes: Iterable<ViewNode>, graph: GraphLookup | null, sameCommit: (a: ViewLight, b: ViewLight) => boolean): ViewOverlap[] {
  const found: ViewOverlap[] = [];
  const add = (first: ViewNode, others: Iterable<ViewNode>, uses: boolean) => {
    const ids = new Set([first.id]);
    const lights = new Map<number, ViewLight>();
    for (const other of others) {
      for (const a of first.lights) {
        for (const b of other.lights) {
          if (a.person === b.person || (a.kind !== 'edit' && b.kind !== 'edit') || sameCommit(a, b)) continue;
          ids.add(other.id);
          for (const light of [a, b]) {
            const had = lights.get(light.person);
            if (!had || (had.kind === light.kind ? light.touchedAt > had.touchedAt : light.kind === 'edit')) lights.set(light.person, light);
          }
        }
      }
    }
    if (lights.size) found.push({ uses, ids: [...ids], lights: [...lights.values()] });
  };

  const files = new Map<string, Map<string, ViewNode>>();
  for (const n of nodes) {
    if (!n.lights.length) continue;
    const file = files.get(n.path) ?? new Map<string, ViewNode>();
    files.set(n.path, file.set(n.symbol, n));
  }
  for (const file of files.values()) {
    for (const outer of file.values()) {
      add(outer, [...file.values()].filter((n) => n === outer || (n.symbol.length > outer.symbol.length && (!outer.symbol || symbolsOverlap(outer.symbol, n.symbol)))), false);
    }
  }
  if (graph) for (const [path, file] of files) {
    for (const from of file.values()) {
      const targets = new Set<ViewNode>();
      for (const id of graph.uses(from.id)) {
        const at = splitNodeId(id);
        const to = files.get(at.path)?.get(at.symbol) ?? files.get(at.path)?.get('');
        if (to && at.path !== path) targets.add(to);
      }
      for (const to of targets) add(from, [to], true);
    }
  }
  const active = (o: ViewOverlap) => Number(o.lights.some((l) => l.active));
  return found.sort((a, b) => active(b) - active(a));
}

export function buildViewGraph(input: { now: number; people: ViewPerson[]; decisions: Decision[]; focus: string[]; graph: GraphLookup | null; /** This branch's own. */ commits?: string[] }): ViewGraph {
  const { now, people, graph, commits = [] } = input;
  const nodes = new Map<string, ViewNode>();

  const node = (id: string, context: boolean): ViewNode => {
    let found = nodes.get(id);
    if (!found) {
      const { path, symbol } = splitNodeId(id);
      const info = symbol && graph ? graph.symbol(id) : null;
      found = {
        id,
        path,
        symbol,
        kind: info?.kind ?? (!symbol ? 'file' : symbol === TOP_LEVEL ? 'top' : 'unknown'),
        lines: info ? [info.startLine, info.endLine] : null,
        missing: Boolean(symbol) && symbol !== TOP_LEVEL && !symbol.startsWith('test ') && graph !== null && !info,
        lights: [],
        decisions: 0,
        context,
      };
      nodes.set(id, found);
    } else if (!context) found.context = false;
    return found;
  };

  people.forEach((person, index) => {
    for (const light of person.lights) {
      const active = light.kind === 'edit' && person.online && light.touchedAt > 0 && now - changedAt(light) < ACTIVE_WINDOW_MS;
      // The title of a test can have a `/`, and an id is split at the `#` after the last one.
      for (const id of light.symbols?.length ? light.symbols.map((symbol) => nodeId(light.path, symbol.replace(/\//g, '∕'))) : [light.path]) {
        const lights = node(id, false).lights;
        const mine = lights.find((l) => l.person === index);
        if (!mine) lights.push({ person: index, kind: light.kind, touchedAt: changedAt(light), active, commit: light.commit });
        else if (mine.kind === 'intent' && light.kind === 'edit') Object.assign(mine, { kind: light.kind, touchedAt: changedAt(light), active, commit: light.commit });
      }
    }
  });
  for (const decision of input.decisions) node(decision.node, false).decisions++;
  for (const id of input.focus) node(id, false);

  /** Whether `mine` is this checkout's, and the teammate's change a commit this branch has too. */
  const isHere = (mine: ViewLight, theirs: ViewLight) => people[mine.person]?.own === true && theirs.commit !== undefined && commits.includes(theirs.commit);
  const overlaps = findOverlaps(nodes.values(), graph, (a, b) => (a.commit !== undefined && a.commit === b.commit) || isHere(a, b) || isHere(b, a));
  const overlapping = new Set(overlaps.flatMap((o) => o.ids));

  // Where people overlap first, then what is being edited right now, then other changes, then plans and decisions.
  const weight = (n: ViewNode) => (n.lights.some((l) => l.active) ? 0 : n.lights.some((l) => l.kind === 'edit') ? 1 : n.lights.length ? 2 : 3);
  const focused = new Set(input.focus);
  const seeds = [...nodes.values()].sort((a, b) => Number(focused.has(b.id)) - Number(focused.has(a.id)) || Number(overlapping.has(b.id)) - Number(overlapping.has(a.id)) || weight(a) - weight(b) || a.id.localeCompare(b.id));
  let hidden = Math.max(0, seeds.length - MAX_VIEW_NODES);
  for (const dropped of seeds.slice(MAX_VIEW_NODES)) nodes.delete(dropped.id);

  if (graph) {
    for (const seed of seeds.slice(0, MAX_VIEW_NODES)) {
      for (const other of [...graph.uses(seed.id).slice(0, MAX_NEIGHBOURS), ...graph.usedBy(seed.id).slice(0, MAX_NEIGHBOURS)]) {
        if (nodes.has(other)) continue;
        if (nodes.size >= MAX_VIEW_NODES) hidden++;
        else node(other, true);
      }
    }
  }

  const list = [...nodes.values()];
  const index = new Map(list.map((n, i) => [n.id, i]));
  const edges = new Map<string, [number, number]>();
  if (graph) {
    list.forEach((from, i) => {
      for (const other of graph.uses(from.id)) {
        // A use of something inside a file that is in the picture only as a whole file still points at it.
        const j = index.get(other) ?? index.get(splitNodeId(other).path);
        if (j !== undefined && j !== i && list[j]?.path !== from.path) edges.set(`${i}>${j}`, [i, j]);
      }
    });
  }
  return { nodes: list, edges: [...edges.values()], overlaps: overlaps.slice(0, MAX_OVERLAPS), moreOverlaps: Math.max(0, overlaps.length - MAX_OVERLAPS), hidden };
}
