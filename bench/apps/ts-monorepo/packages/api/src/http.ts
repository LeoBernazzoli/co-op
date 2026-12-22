import type { Result } from '@atlas/kernel';

export interface Request {
  method: string;
  path: string;
  body?: unknown;
}

export interface Response {
  status: number;
  body: unknown;
}

/** A route's parameters, `{ id: 'O-1' }` for `/orders/:id`, and the request's body. */
export type Handler = (params: Record<string, string>, body: unknown) => Response;

export const badRequest = (error: string): Response => ({ status: 400, body: { error } });

/** 200, or the status given, with the value; an unknown id is a 404 and any other refusal a 422. */
export function respond<T>(result: Result<T>, toJson: (value: T) => unknown, status = 200): Response {
  if (result.ok) return { status, body: toJson(result.value) };
  return { status: result.error.startsWith('unknown ') ? 404 : 422, body: { error: result.error } };
}
