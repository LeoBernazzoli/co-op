/**
 * What the local web page shows: the part of the code graph where something
 * is happening (someone's change, someone's plan, a recorded decision), with
 * what sits one step away from it.
 */
import { TOP_LEVEL, nodeId, splitNodeId } from '@coop/graph/model';
import type { Decision, Light, PlanTask } from '@coop/protocol';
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

export interface ViewNode {
  id: string;
  path: string;
  /** Empty for a whole file. */
  symbol: string;
  kind: string;
  lines: [number, number] | null;
  /** Named by someone's light or by a decision, but not declared in this checkout. */
  missing: boolean;
  /** At most one per person: an edit wins over an intent. `person` indexes the people list. */
  lights: { person: number; kind: Light['kind']; touchedAt: number; active: boolean }[];
  decisions: number;
  /** In the picture only because it is one step away from a node that has lights or decisions. */
  context: boolean;
}

export interface ViewGraph {
  nodes: ViewNode[];
  /** `[from, to]` indexes into `nodes`: from uses to. */
  edges: [number, number][];
  /** Nodes left out because the picture was full. */
  hidden: number;
}

export const MAX_VIEW_NODES = 140;
const MAX_NEIGHBOURS = 6;

export function buildViewGraph(input: { now: number; people: ViewPerson[]; decisions: Decision[]; focus: string[]; graph: GraphLookup | null }): ViewGraph {
  const { now, people, graph } = input;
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
        missing: Boolean(symbol) && symbol !== TOP_LEVEL && graph !== null && !info,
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
      const active = light.kind === 'edit' && person.online && light.touchedAt > 0 && now - light.touchedAt < ACTIVE_WINDOW_MS;
      for (const id of light.symbols?.length ? light.symbols.map((symbol) => nodeId(light.path, symbol)) : [light.path]) {
        const lights = node(id, false).lights;
        const mine = lights.find((l) => l.person === index);
        if (!mine) lights.push({ person: index, kind: light.kind, touchedAt: light.touchedAt, active });
        else if (mine.kind === 'intent' && light.kind === 'edit') Object.assign(mine, { kind: light.kind, touchedAt: light.touchedAt, active });
      }
    }
  });
  for (const decision of input.decisions) node(decision.node, false).decisions++;
  for (const id of input.focus) node(id, false);

  // What is being edited right now first, then other changes, then plans and decisions.
  const weight = (n: ViewNode) => (n.lights.some((l) => l.active) ? 0 : n.lights.some((l) => l.kind === 'edit') ? 1 : n.lights.length ? 2 : 3);
  const focused = new Set(input.focus);
  const seeds = [...nodes.values()].sort((a, b) => Number(focused.has(b.id)) - Number(focused.has(a.id)) || weight(a) - weight(b) || a.id.localeCompare(b.id));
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
  return { nodes: list, edges: [...edges.values()], hidden };
}
