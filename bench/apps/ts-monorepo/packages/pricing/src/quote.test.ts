import { SAMPLE_PRODUCTS, type Product } from '@atlas/catalog';
import type { Customer } from '@atlas/customers';
import { describe, expect, it } from 'vitest';
import { quote, type Item } from './index';

const [atlas, coffee, lamp, radio] = SAMPLE_PRODUCTS as [Product, Product, Product, Product];
const customer = (over: Partial<Customer> = {}): Customer => ({ id: 'C-1', name: 'Shop', country: 'IT', tier: 'standard', ...over });
const items = (...list: [Product, number][]): Item[] => list.map(([product, quantity]) => ({ product, quantity }));

describe('discounts', () => {
  it('gives none on a small order of a standard customer', () => {
    expect(quote(items([lamp, 2]), customer())).toMatchObject({ subtotal: 5000, discount: 0 });
  });

  it('goes by the quantity of each line', () => {
    const { lines } = quote(items([lamp, 10], [radio, 9], [coffee, 50]), customer());
    expect(lines.map((line) => line.discount)).toEqual([1250, 0, 8000]);
    expect(lines.map((line) => line.total)).toEqual([23_750, 54_000, 72_000]);
  });

  it('adds the tier, up to the ceiling', () => {
    expect(quote(items([radio, 1]), customer({ tier: 'silver' })).discount).toBe(180);
    expect(quote(items([radio, 50]), customer({ tier: 'gold' })).discount).toBe(45_000);
  });
});

describe('shipping', () => {
  it('goes by weight and country', () => {
    expect(quote(items([lamp, 1]), customer()).shipping).toBe(690);
    expect(quote(items([atlas, 2]), customer()).shipping).toBe(690 + 2 * 120);
    expect(quote(items([atlas, 2]), customer({ country: 'US' })).shipping).toBe(1990 + 2 * 450);
  });

  it('is free from 150.00 of goods, except overseas', () => {
    expect(quote(items([radio, 3]), customer()).shipping).toBe(0);
    expect(quote(items([radio, 3]), customer({ country: 'US' })).shipping).toBe(1990);
  });
});

it('taxes goods and shipping at the rate of the country', () => {
  expect(quote(items([lamp, 1]), customer())).toMatchObject({ shipping: 690, tax: 702, total: 3892 });
  expect(quote(items([lamp, 1]), customer({ country: 'US' }))).toMatchObject({ tax: 0, total: 4490 });
});
