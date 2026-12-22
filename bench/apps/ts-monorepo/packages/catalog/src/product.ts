import type { Cents } from '@atlas/kernel';

export const CATEGORIES = ['books', 'food', 'household', 'electronics'] as const;
export type Category = (typeof CATEGORIES)[number];

export interface Product {
  sku: string;
  name: string;
  category: Category;
  price: Cents;
  weightGrams: number;
}
