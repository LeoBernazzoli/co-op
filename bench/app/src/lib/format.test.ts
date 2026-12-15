import { describe, expect, it } from 'vitest';
import { formatBytes, formatDate, kindLabel, pluralize } from './format';

describe('formatBytes', () => {
  it('keeps small values in bytes', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
  });

  it('switches unit at each power of 1024', () => {
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(7_340_032)).toBe('7.0 MB');
    expect(formatBytes(482_114)).toBe('471 KB');
  });

  it('returns a dash for values that are not sizes', () => {
    expect(formatBytes(-1)).toBe('—');
    expect(formatBytes(Number.NaN)).toBe('—');
  });
});

describe('formatDate', () => {
  it('formats in UTC so the result does not depend on the machine time zone', () => {
    expect(formatDate('2026-03-02T23:59:00.000Z')).toBe('Mar 2, 2026');
  });

  it('returns a dash for an invalid timestamp', () => {
    expect(formatDate('not a date')).toBe('—');
  });
});

describe('pluralize', () => {
  it('uses the singular only for exactly one', () => {
    expect(pluralize(0, 'document')).toBe('0 documents');
    expect(pluralize(1, 'document')).toBe('1 document');
    expect(pluralize(2, 'document')).toBe('2 documents');
  });
});

describe('kindLabel', () => {
  it('has a label for every kind', () => {
    expect(kindLabel('pdf')).toBe('PDF');
    expect(kindLabel('spreadsheet')).toBe('Spreadsheet');
  });
});
