import { describe, expect, it } from 'vitest';
import { addDays, formatCents, idSequence, isDay, monthOf, portion, sum } from './index';

describe('money', () => {
  it('takes a portion rounded to the cent', () => {
    expect(portion(1999, 1000)).toBe(200);
    expect(portion(1000, 0)).toBe(0);
  });

  it('adds up and prints', () => {
    expect(sum([])).toBe(0);
    expect(['0', '5', '-5', '123450'].map((n) => formatCents(Number(n)))).toEqual(['0.00', '0.05', '-0.05', '1234.50']);
  });
});

describe('days', () => {
  it('adds days over the end of a month and of a year', () => {
    expect(addDays('2026-02-27', 2)).toBe('2026-03-01');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('knows a day from another text', () => {
    expect(['2026-03-20', '2026-02-30', '20-03-2026', ''].map(isDay)).toEqual([true, false, false, false]);
    expect(monthOf('2026-03-20')).toBe('2026-03');
  });
});

it('hands out ids in order', () => {
  const next = idSequence('O', 7);
  expect([next(), next()]).toEqual(['O-7', 'O-8']);
});
