import type { Customer } from '@atlas/customers';
import { formatCents } from '@atlas/kernel';
import type { Order } from '@atlas/orders';

export interface Mail {
  subject: string;
  body: string;
}

/** The mail a customer gets when an order is placed. */
export function confirmationMail(order: Order, customer: Customer): Mail {
  const { quote } = order;
  const saved = quote.discount > 0 ? ` You saved ${formatCents(quote.discount)}.` : '';
  return {
    subject: `Your order ${order.id}`,
    body: [
      `Dear ${customer.name},`,
      `thank you for your order of ${quote.lines.map((line) => `${line.quantity} x ${line.name}`).join(', ')}.`,
      `The total is ${formatCents(quote.total)}, tax included.${saved}`,
    ].join('\n'),
  };
}
