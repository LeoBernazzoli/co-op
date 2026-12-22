import type { Order, OrderStatus } from '@atlas/orders';
import { expect, it } from 'vitest';
import { bestsellers, monthlySales } from './index';

let count = 0;
function order(placedOn: string, sku: string, quantity: number, status: OrderStatus = 'paid'): Order {
  const subtotal = quantity * 1000;
  const lines = [{ sku, name: `Product ${sku}`, quantity, unitPrice: 1000, discount: 100, total: subtotal - 100 }];
  return { id: `O-${++count}`, customerId: 'C-1', placedOn, status, quote: { lines, subtotal, discount: 100, shipping: 500, tax: 200, total: subtotal + 600 } };
}

const ORDERS = [order('2026-03-02', 'A', 1), order('2026-02-10', 'B', 5), order('2026-03-31', 'A', 2), order('2026-03-31', 'B', 9, 'cancelled')];

it('adds up the sales of each month without the cancelled orders', () => {
  expect(monthlySales(ORDERS)).toEqual([
    { month: '2026-02', orders: 1, goods: 4900, discounts: 100, tax: 200 },
    { month: '2026-03', orders: 2, goods: 2800, discounts: 200, tax: 400 },
  ]);
});

it('lists the products that sold most', () => {
  expect(bestsellers(ORDERS)).toEqual([
    { sku: 'B', name: 'Product B', quantity: 5, revenue: 4900 },
    { sku: 'A', name: 'Product A', quantity: 3, revenue: 2800 },
  ]);
  expect(bestsellers(ORDERS, 1)).toHaveLength(1);
});
