import { monthOf, sum, type Cents } from '@atlas/kernel';
import type { Order } from '@atlas/orders';

export interface MonthlySales {
  month: string;
  orders: number;
  /** Goods after discounts, without shipping and tax. */
  goods: Cents;
  discounts: Cents;
  tax: Cents;
}

/** Sales by month, the earliest first. Cancelled orders do not count. */
export function monthlySales(orders: readonly Order[]): MonthlySales[] {
  const months = new Map<string, Order[]>();
  for (const order of orders) {
    if (order.status === 'cancelled') continue;
    const month = monthOf(order.placedOn);
    months.set(month, [...(months.get(month) ?? []), order]);
  }
  return [...months]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, list]) => ({
      month,
      orders: list.length,
      goods: sum(list.map(({ quote }) => quote.subtotal - quote.discount)),
      discounts: sum(list.map(({ quote }) => quote.discount)),
      tax: sum(list.map(({ quote }) => quote.tax)),
    }));
}
