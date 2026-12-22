import { Catalog, SAMPLE_PRODUCTS } from '@atlas/catalog';
import { CustomerDirectory, SAMPLE_CUSTOMERS, type Customer } from '@atlas/customers';
import { OrderRepository, OrderService, type Order } from '@atlas/orders';
import { expect, it } from 'vitest';
import { confirmationMail, renderInvoice } from './index';

const [alba, nord] = SAMPLE_CUSTOMERS as [Customer, Customer];

function order(customer: Customer, sku: string, quantity: number): Order {
  const service = new OrderService({ catalog: new Catalog(SAMPLE_PRODUCTS), customers: new CustomerDirectory(SAMPLE_CUSTOMERS), orders: new OrderRepository() });
  const placed = service.place({ customerId: customer.id, items: [{ sku, quantity }] }, '2026-03-20');
  if (!placed.ok) throw new Error(placed.error);
  return placed.value;
}

it('prints an invoice', () => {
  expect(renderInvoice(order(alba, 'LAMP-1', 1), alba).split('\n')).toEqual([
    'Invoice for order O-1',
    'Libreria Alba (IT)',
    'Date 2026-03-20, due 2026-04-19',
    '',
    '1 x Desk lamp                              25.00',
    '',
    'Subtotal                                   25.00',
    'Shipping                                    6.90',
    'Tax                                         7.02',
    'Total                                      38.92',
  ]);
});

it('prints the discount and free shipping when there are any', () => {
  const invoice = renderInvoice(order(nord, 'RADIO-1', 10), nord);
  expect(invoice).toMatch(/^Discount +-48\.00$/m);
  expect(invoice).toMatch(/^Shipping +free$/m);
});

it('confirms an order by mail, with what the customer saved', () => {
  expect(confirmationMail(order(alba, 'LAMP-1', 1), alba)).toEqual({
    subject: 'Your order O-1',
    body: 'Dear Libreria Alba,\nthank you for your order of 1 x Desk lamp.\nThe total is 38.92, tax included.',
  });
  expect(confirmationMail(order(nord, 'RADIO-1', 10), nord).body).toContain('You saved 48.00.');
});
