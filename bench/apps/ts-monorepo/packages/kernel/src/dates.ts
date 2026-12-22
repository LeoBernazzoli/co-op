/** A day, as `2026-03-20`. Days in this form compare with `<` and `>`. */
export type Day = string;

const DAY_MS = 24 * 60 * 60 * 1000;

export function addDays(day: Day, days: number): Day {
  return new Date(Date.parse(day) + days * DAY_MS).toISOString().slice(0, 10);
}

export function isDay(text: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(Date.parse(text)) && addDays(text, 0) === text;
}

/** The month of a day, as `2026-03`. */
export const monthOf = (day: Day): string => day.slice(0, 7);
