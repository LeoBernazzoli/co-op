import { err, ok, type Result } from '@atlas/kernel';
import type { Product } from './product';

export class Catalog {
  private readonly products: Map<string, Product>;

  constructor(products: readonly Product[]) {
    this.products = new Map(products.map((product) => [product.sku, product]));
  }

  find(sku: string): Result<Product> {
    const product = this.products.get(sku);
    return product ? ok(product) : err(`unknown product ${sku}`);
  }

  list(): Product[] {
    return [...this.products.values()].sort((a, b) => a.sku.localeCompare(b.sku));
  }
}
