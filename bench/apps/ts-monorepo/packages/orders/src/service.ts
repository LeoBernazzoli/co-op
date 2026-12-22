import type { Catalog } from '@atlas/catalog';
import type { CustomerDirectory } from '@atlas/customers';
import { err, idSequence, ok, type Day, type Result } from '@atlas/kernel';
import { quote, type Item, type Quote } from '@atlas/pricing';
import { NEXT_STATUS, type Order, type OrderStatus } from './order';
import type { OrderRepository } from './repository';

export interface RequestedItem {
  sku: string;
  quantity: number;
}

/** What a customer asks for: a quote first, then perhaps an order. */
export interface OrderRequest {
  customerId: string;
  items: readonly RequestedItem[];
}

export interface OrderServiceParts {
  catalog: Catalog;
  customers: CustomerDirectory;
  orders: OrderRepository;
}

export class OrderService {
  private readonly nextId = idSequence('O');
  private readonly parts: OrderServiceParts;

  constructor(parts: OrderServiceParts) {
    this.parts = parts;
  }

  /** What the order would cost, without placing it. */
  quote(request: OrderRequest): Result<Quote> {
    const customer = this.parts.customers.find(request.customerId);
    if (!customer.ok) return customer;
    const items = this.resolve(request.items);
    if (!items.ok) return items;
    return ok(quote(items.value, customer.value));
  }

  place(request: OrderRequest, today: Day): Result<Order> {
    const priced = this.quote(request);
    if (!priced.ok) return priced;
    const order: Order = { id: this.nextId(), customerId: request.customerId, placedOn: today, status: 'placed', quote: priced.value };
    this.parts.orders.save(order);
    return ok(order);
  }

  /** Moves an order on, when its status allows it. */
  advance(id: string, status: OrderStatus): Result<Order> {
    const found = this.parts.orders.find(id);
    if (!found.ok) return found;
    if (!NEXT_STATUS[found.value.status].includes(status)) return err(`order ${id} is ${found.value.status}: it cannot become ${status}`);
    const order = { ...found.value, status };
    this.parts.orders.save(order);
    return ok(order);
  }

  private resolve(requested: readonly RequestedItem[]): Result<Item[]> {
    if (requested.length === 0) return err('an order needs at least one item');
    const items: Item[] = [];
    for (const { sku, quantity } of requested) {
      if (!Number.isInteger(quantity) || quantity <= 0) return err(`the quantity of ${sku} must be a positive whole number`);
      const product = this.parts.catalog.find(sku);
      if (!product.ok) return product;
      items.push({ product: product.value, quantity });
    }
    return ok(items);
  }
}
