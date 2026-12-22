/** Hands out `<prefix>-1`, `<prefix>-2`, … */
export function idSequence(prefix: string, start = 1): () => string {
  let next = start;
  return () => `${prefix}-${next++}`;
}
