import type { DocumentItem } from '../types';

const UNTITLED = 'Untitled document';

/** Picks "Untitled document", then "Untitled document 2", ... so new titles never collide. */
export function nextUntitledTitle(documents: readonly DocumentItem[]): string {
  const taken = new Set(documents.map((doc) => doc.title));
  if (!taken.has(UNTITLED)) return UNTITLED;
  let n = 2;
  while (taken.has(`${UNTITLED} ${n}`)) n += 1;
  return `${UNTITLED} ${n}`;
}

export function createDocument(
  documents: readonly DocumentItem[],
  owner: string,
  now: Date = new Date(),
): DocumentItem {
  const highestId = documents.reduce((max, doc) => {
    const n = Number(doc.id.replace(/^doc-/, ''));
    return Number.isFinite(n) ? Math.max(max, n) : max;
  }, 0);
  return {
    id: `doc-${highestId + 1}`,
    title: nextUntitledTitle(documents),
    kind: 'note',
    owner,
    updatedAt: now.toISOString(),
    sizeBytes: 0,
    starred: false,
  };
}

export function toggleStar(documents: readonly DocumentItem[], id: string): DocumentItem[] {
  return documents.map((doc) => (doc.id === id ? { ...doc, starred: !doc.starred } : doc));
}

export function removeDocument(documents: readonly DocumentItem[], id: string): DocumentItem[] {
  return documents.filter((doc) => doc.id !== id);
}
