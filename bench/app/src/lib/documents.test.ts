import { describe, expect, it } from 'vitest';
import { SEED_DOCUMENTS } from '../data/documents';
import { createDocument, nextUntitledTitle, removeDocument, toggleStar } from './documents';

describe('createDocument', () => {
  it('creates an empty note owned by the given user with the next free id', () => {
    const created = createDocument(SEED_DOCUMENTS, 'Ada', new Date('2026-04-01T00:00:00.000Z'));
    expect(created).toEqual({
      id: 'doc-11',
      title: 'Untitled document',
      kind: 'note',
      owner: 'Ada',
      updatedAt: '2026-04-01T00:00:00.000Z',
      sizeBytes: 0,
      starred: false,
    });
  });

  it('numbers untitled documents so titles stay unique', () => {
    const first = createDocument([], 'Ada');
    const second = createDocument([first], 'Ada');
    expect(nextUntitledTitle([first, second])).toBe('Untitled document 3');
    expect(second.title).toBe('Untitled document 2');
    expect(second.id).not.toBe(first.id);
  });
});

describe('toggleStar', () => {
  it('flips only the matching document', () => {
    const result = toggleStar(SEED_DOCUMENTS, 'doc-2');
    expect(result.find((doc) => doc.id === 'doc-2')?.starred).toBe(true);
    expect(result.find((doc) => doc.id === 'doc-1')?.starred).toBe(true);
  });
});

describe('removeDocument', () => {
  it('removes the matching document and keeps the rest', () => {
    const result = removeDocument(SEED_DOCUMENTS, 'doc-3');
    expect(result).toHaveLength(SEED_DOCUMENTS.length - 1);
    expect(result.some((doc) => doc.id === 'doc-3')).toBe(false);
  });
});
