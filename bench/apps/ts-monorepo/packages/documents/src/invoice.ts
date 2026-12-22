import type { Customer } from '@atlas/customers';
import { addDays, formatCents } from '@atlas/kernel';
import type { Order } from '@atlas/orders';
import { amountRows } from './table';

const PAYMENT_DAYS = 30;

/** The invoice of an order, as plain text. */
export function renderInvoice(order: Order, customer: Customer): string {
  const { quote } = order;
  const lines = quote.lines.map((line) => [`${line.quantity} x ${line.name}`, formatCents(line.unitPrice * line.quantity)] as const);
  const totals: [string, string][] = [['Subtotal', formatCents(quote.subtotal)]];
  if (quote.discount > 0) totals.push(['Discount', formatCents(-quote.discount)]);
  totals.push(['Shipping', quote.shipping === 0 ? 'free' : formatCents(quote.shipping)]);
  totals.push(['Tax', formatCents(quote.tax)]);
  totals.push(['Total', formatCents(quote.total)]);
  return [
    `Invoice for order ${order.id}`,
    `${customer.name} (${customer.country})`,
    `Date ${order.placedOn}, due ${addDays(order.placedOn, PAYMENT_DAYS)}`,
    '',
    ...amountRows(lines),
    '',
    ...amountRows(totals),
  ].join('\n');
}
