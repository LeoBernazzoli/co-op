import { Catalog, SAMPLE_PRODUCTS } from '@atlas/catalog';
import { CustomerDirectory, SAMPLE_CUSTOMERS } from '@atlas/customers';
import { beforeEach, describe, expect, it } from 'vitest';
import { OrderRepository, OrderService } from './index';

let orders: OrderRepository;
let service: OrderService;

beforeEach(() => {
  orders = new OrderRepository();
  service = new OrderService({ catalog: new Catalog(SAMPLE_PRODUCTS), customers: new CustomerDirectory(SAMPLE_CUSTOMERS), orders });
});

describe('placing an order', () => {
  it('keeps the quote of the day', () => {
    const request = { customerId: 'C-1', items: [{ sku: 'LAMP-1', quantity: 1 }] };
    const quoted = service.quote(request);
    const placed = service.place(request, '2026-03-20');
    expect(placed).toMatchObject({ ok: true, value: { id: 'O-1', status: 'placed', placedOn: '2026-03-20', quote: { total: 3892 } } });
    expect(quoted.ok && placed.ok && quoted.value).toEqual(placed.ok && placed.value.quote);
    expect(orders.ofCustomer('C-1')).toHaveLength(1);
    expect(orders.ofCustomer('C-2')).toHaveLength(0);
  });

  it('says what is wrong with a request, and keeps nothing', () => {
    const place = (customerId: string, ...items: [string, number][]) => service.place({ customerId, items: items.map(([sku, quantity]) => ({ sku, quantity })) }, '2026-03-20');
    expect(place('C-9', ['LAMP-1', 1])).toEqual({ ok: false, error: 'unknown customer C-9' });
    expect(place('C-1', ['SOFA-1', 1])).toEqual({ ok: false, error: 'unknown product SOFA-1' });
    expect(place('C-1', ['LAMP-1', 0])).toEqual({ ok: false, error: 'the quantity of LAMP-1 must be a positive whole number' });
    expect(place('C-1')).toEqual({ ok: false, error: 'an order needs at least one item' });
    expect(orders.list()).toEqual([]);
  });
});

it('moves an order on only where its status allows', () => {
  service.place({ customerId: 'C-1', items: [{ sku: 'LAMP-1', quantity: 1 }] }, '2026-03-20');
  expect(service.advance('O-1', 'shipped')).toEqual({ ok: false, error: 'order O-1 is placed: it cannot become shipped' });
  expect(service.advance('O-1', 'paid')).toMatchObject({ ok: true, value: { status: 'paid' } });
  expect(service.advance('O-1', 'shipped')).toMatchObject({ ok: true });
  expect(service.advance('O-1', 'cancelled').ok).toBe(false);
  expect(service.advance('O-7', 'paid')).toEqual({ ok: false, error: 'unknown order O-7' });
});
