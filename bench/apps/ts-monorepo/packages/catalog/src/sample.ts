import type { Product } from './product';

/** A few products of every category, for tests and demos. */
export const SAMPLE_PRODUCTS: readonly Product[] = [
  { sku: 'ATLAS-1', name: 'World atlas', category: 'books', price: 4000, weightGrams: 1800 },
  { sku: 'COFFEE-1', name: 'Coffee beans 1 kg', category: 'food', price: 1600, weightGrams: 1000 },
  { sku: 'LAMP-1', name: 'Desk lamp', category: 'household', price: 2500, weightGrams: 900 },
  { sku: 'RADIO-1', name: 'Pocket radio', category: 'electronics', price: 6000, weightGrams: 300 },
];
