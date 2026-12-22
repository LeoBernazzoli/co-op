import type { Order } from '@atlas/orders';
import type { Quote } from '@atlas/pricing';

/** A quote as the API returns it: amounts in cents. The field names are part of the API. */
export function quoteJson(quote: Quote) {
  return {
    lines: quote.lines.map(({ sku, name, quantity, unitPrice, discount, total }) => ({ sku, name, quantity, unitPrice, discount, total })),
    subtotal: quote.subtotal,
    discount: quote.discount,
    shipping: quote.shipping,
    tax: quote.tax,
    total: quote.total,
  };
}

export function orderJson(order: Order) {
  return { id: order.id, customerId: order.customerId, placedOn: order.placedOn, status: order.status, ...quoteJson(order.quote) };
}
