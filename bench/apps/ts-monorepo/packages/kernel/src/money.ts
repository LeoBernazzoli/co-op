/** An amount of money, as an integer number of cents. */
export type Cents = number;

/** `bps` hundredths of a percent of an amount, rounded to the cent: `portion(1999, 1000)` is 10% of 19.99. */
export function portion(amount: Cents, bps: number): Cents {
  return Math.round((amount * bps) / 10_000);
}

export function sum(amounts: readonly Cents[]): Cents {
  return amounts.reduce((total, amount) => total + amount, 0);
}

/** `1234.50`, `-0.05`: the currency sign is up to the caller. */
export function formatCents(amount: Cents): string {
  const digits = String(Math.abs(amount)).padStart(3, '0');
  return `${amount < 0 ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}
