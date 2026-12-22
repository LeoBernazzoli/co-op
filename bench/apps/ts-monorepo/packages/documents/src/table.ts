/** Rows of a label and an amount, the amounts aligned on the right. */
export function amountRows(rows: readonly (readonly [label: string, amount: string])[], width = 48): string[] {
  return rows.map(([label, amount]) => `${label.padEnd(width - amount.length - 1)} ${amount}`);
}
