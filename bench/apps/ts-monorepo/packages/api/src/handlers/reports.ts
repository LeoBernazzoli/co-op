import type { OrderRepository } from '@atlas/orders';
import { bestsellers, monthlySales } from '@atlas/reports';
import type { Handler } from '../http';

export function reportHandlers(orders: OrderRepository) {
  const sales: Handler = () => ({ status: 200, body: monthlySales(orders.list()) });
  const top: Handler = () => ({ status: 200, body: bestsellers(orders.list()) });
  return { sales, top };
}
