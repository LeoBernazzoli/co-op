import { err, ok, type Result } from '@atlas/kernel';
import type { OrderRequest, RequestedItem } from '@atlas/orders';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const isItem = (value: unknown): value is RequestedItem => isRecord(value) && typeof value.sku === 'string' && typeof value.quantity === 'number';

/** Reads `{ customerId, items: [{ sku, quantity }] }`. What the values mean is the order service's business. */
export function parseOrderRequest(body: unknown): Result<OrderRequest> {
  if (!isRecord(body) || typeof body.customerId !== 'string') return err('customerId is missing');
  if (!Array.isArray(body.items) || !body.items.every(isItem)) return err('items must be a list of { sku, quantity }');
  return ok({ customerId: body.customerId, items: body.items.map(({ sku, quantity }) => ({ sku, quantity })) });
}
