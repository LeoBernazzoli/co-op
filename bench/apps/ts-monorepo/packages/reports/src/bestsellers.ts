import type { Cents } from '@atlas/kernel';
import type { Order } from '@atlas/orders';

export interface Bestseller {
  sku: string;
  name: string;
  quantity: number;
  revenue: Cents;
}

/** The products that sold most pieces, in orders that were not cancelled. */
export function bestsellers(orders: readonly Order[], limit = 10): Bestseller[] {
  const bySku = new Map<string, Bestseller>();
  for (const line of orders.filter((order) => order.status !== 'cancelled').flatMap((order) => order.quote.lines)) {
    const seller = bySku.get(line.sku) ?? { sku: line.sku, name: line.name, quantity: 0, revenue: 0 };
    bySku.set(line.sku, { ...seller, quantity: seller.quantity + line.quantity, revenue: seller.revenue + line.total });
  }
  return [...bySku.values()].sort((a, b) => b.quantity - a.quantity || a.sku.localeCompare(b.sku)).slice(0, limit);
}
