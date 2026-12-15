import { describe, expect, it } from 'vitest';
import type { DocumentItem } from '../types';
import { defaultDirection, sortDocuments } from './sort';

function doc(overrides: Partial<DocumentItem> & Pick<DocumentItem, 'id' | 'title'>): DocumentItem {
  return {
    kind: 'note',
    owner: 'Ada',
    updatedAt: '2026-01-01T00:00:00.000Z',
    sizeBytes: 0,
    starred: false,
    ...overrides,
  };
}

const documents: DocumentItem[] = [
  doc({ id: 'a', title: 'beta', updatedAt: '2026-02-01T00:00:00.000Z', sizeBytes: 30 }),
  doc({ id: 'b', title: 'Alpha', updatedAt: '2026-03-01T00:00:00.000Z', sizeBytes: 10 }),
  doc({ id: 'c', title: 'gamma', updatedAt: '2026-01-01T00:00:00.000Z', sizeBytes: 20 }),
];

const ids = (list: DocumentItem[]) => list.map((item) => item.id);

describe('sortDocuments', () => {
  it('sorts titles without regard to case', () => {
    expect(ids(sortDocuments(documents, { key: 'title', direction: 'asc' }))).toEqual(['b', 'a', 'c']);
  });

  it('sorts by date, newest first when descending', () => {
    expect(ids(sortDocuments(documents, { key: 'updatedAt', direction: 'desc' }))).toEqual(['b', 'a', 'c']);
  });

  it('sorts by size', () => {
    expect(ids(sortDocuments(documents, { key: 'sizeBytes', direction: 'asc' }))).toEqual(['b', 'c', 'a']);
  });

  it('breaks ties by title', () => {
    const tied = [doc({ id: 'x', title: 'Zed' }), doc({ id: 'y', title: 'Able' })];
    expect(ids(sortDocuments(tied, { key: 'sizeBytes', direction: 'desc' }))).toEqual(['y', 'x']);
  });

  it('does not mutate its input', () => {
    const before = ids(documents);
    sortDocuments(documents, { key: 'title', direction: 'desc' });
    expect(ids(documents)).toEqual(before);
  });
});

describe('defaultDirection', () => {
  it('is ascending for titles and descending for dates and sizes', () => {
    expect(defaultDirection('title')).toBe('asc');
    expect(defaultDirection('updatedAt')).toBe('desc');
    expect(defaultDirection('sizeBytes')).toBe('desc');
  });
});
