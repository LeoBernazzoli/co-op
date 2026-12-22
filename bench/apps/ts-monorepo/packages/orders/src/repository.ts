import { err, ok, type Result } from '@atlas/kernel';
import type { Order } from './order';

/** Orders in memory, in the order they were placed. */
export class OrderRepository {
  private readonly orders = new Map<string, Order>();

  save(order: Order): void {
    this.orders.set(order.id, order);
  }

  find(id: string): Result<Order> {
    const order = this.orders.get(id);
    return order ? ok(order) : err(`unknown order ${id}`);
  }

  list(): Order[] {
    return [...this.orders.values()];
  }

  ofCustomer(customerId: string): Order[] {
    return this.list().filter((order) => order.customerId === customerId);
  }
}
