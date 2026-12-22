import { err, ok, type Result } from '@atlas/kernel';
import type { Customer } from './customer';

export class CustomerDirectory {
  private readonly customers = new Map<string, Customer>();

  constructor(customers: readonly Customer[] = []) {
    for (const customer of customers) this.customers.set(customer.id, customer);
  }

  find(id: string): Result<Customer> {
    const customer = this.customers.get(id);
    return customer ? ok(customer) : err(`unknown customer ${id}`);
  }
}
