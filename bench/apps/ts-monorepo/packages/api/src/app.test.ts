import { Catalog, SAMPLE_PRODUCTS } from '@atlas/catalog';
import { CustomerDirectory, SAMPLE_CUSTOMERS } from '@atlas/customers';
import type { Mail } from '@atlas/documents';
import { beforeEach, expect, it } from 'vitest';
import { createApp } from './index';

let mails: Mail[];
let call: (method: string, path: string, body?: unknown) => { status: number; body: unknown };

beforeEach(() => {
  mails = [];
  const app = createApp({
    catalog: new Catalog(SAMPLE_PRODUCTS),
    customers: new CustomerDirectory(SAMPLE_CUSTOMERS),
    today: () => '2026-03-20',
    sendMail: (mail) => mails.push(mail),
  });
  call = (method, path, body) => app.handle({ method, path, body });
});

const LAMP = { customerId: 'C-1', items: [{ sku: 'LAMP-1', quantity: 1 }] };

it('quotes without placing anything', () => {
  expect(call('POST', '/quotes', LAMP)).toEqual({
    status: 200,
    body: { lines: [{ sku: 'LAMP-1', name: 'Desk lamp', quantity: 1, unitPrice: 2500, discount: 0, total: 2500 }], subtotal: 2500, discount: 0, shipping: 690, tax: 702, total: 3892 },
  });
  expect(call('GET', '/orders/O-1').status).toBe(404);
  expect(mails).toEqual([]);
});

it('takes an order from placing to shipping', () => {
  expect(call('POST', '/orders', LAMP)).toMatchObject({ status: 201, body: { id: 'O-1', status: 'placed', total: 3892 } });
  expect(mails.map((mail) => mail.subject)).toEqual(['Your order O-1']);
  expect(call('POST', '/orders/O-1/ship').status).toBe(422);
  expect(call('POST', '/orders/O-1/pay')).toMatchObject({ status: 200, body: { status: 'paid' } });
  expect(call('POST', '/orders/O-1/ship')).toMatchObject({ status: 200, body: { status: 'shipped' } });
  expect(call('GET', '/orders/O-1/invoice').body).toMatchObject({ text: expect.stringContaining('Invoice for order O-1') });
});

it('reports on the orders placed', () => {
  call('POST', '/orders', LAMP);
  expect(call('GET', '/reports/sales').body).toEqual([{ month: '2026-03', orders: 1, goods: 2500, discounts: 0, tax: 702 }]);
  expect(call('GET', '/reports/bestsellers').body).toMatchObject([{ sku: 'LAMP-1', quantity: 1 }]);
});

it('tells a malformed request from one that is refused', () => {
  expect(call('POST', '/orders', { items: [] }).status).toBe(400);
  expect(call('POST', '/orders', { ...LAMP, items: [{ sku: 'LAMP-1' }] }).status).toBe(400);
  expect(call('POST', '/orders', { ...LAMP, items: [] }).status).toBe(422);
  expect(call('POST', '/orders', { ...LAMP, customerId: 'C-9' }).status).toBe(404);
  expect(call('DELETE', '/orders').status).toBe(404);
});
