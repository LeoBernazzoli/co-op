import type { DocumentItem, SortDirection, SortKey, SortOrder } from '../types';

export const SORT_LABELS: Record<SortKey, string> = {
  title: 'Title',
  updatedAt: 'Last updated',
  sizeBytes: 'Size',
};

export const SORT_KEYS = Object.keys(SORT_LABELS) as SortKey[];

/** The direction people expect first for each key: A-Z for titles, newest and largest first otherwise. */
export function defaultDirection(key: SortKey): SortDirection {
  return key === 'title' ? 'asc' : 'desc';
}

function compare(a: DocumentItem, b: DocumentItem, key: SortKey): number {
  switch (key) {
    case 'title':
      return a.title.localeCompare(b.title, 'en', { sensitivity: 'base' });
    case 'updatedAt':
      return a.updatedAt.localeCompare(b.updatedAt);
    case 'sizeBytes':
      return a.sizeBytes - b.sizeBytes;
  }
}

/** Returns a sorted copy. Ties are broken by title so the order is stable across renders. */
export function sortDocuments(documents: readonly DocumentItem[], order: SortOrder): DocumentItem[] {
  const sign = order.direction === 'asc' ? 1 : -1;
  return [...documents].sort((a, b) => {
    const primary = compare(a, b, order.key) * sign;
    return primary !== 0 ? primary : compare(a, b, 'title');
  });
}
