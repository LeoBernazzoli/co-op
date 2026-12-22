/** What an operation gives back when it can be refused: the value, or the reason. Exceptions are for bugs. */
export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const err = (error: string): { ok: false; error: string } => ({ ok: false, error });
