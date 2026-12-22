import { expect, it } from 'vitest';
import { Catalog, SAMPLE_PRODUCTS } from './index';

it('finds a product by its SKU, and says when there is none', () => {
  const catalog = new Catalog(SAMPLE_PRODUCTS);
  expect(catalog.find('LAMP-1')).toMatchObject({ ok: true, value: { name: 'Desk lamp' } });
  expect(catalog.find('SOFA-1')).toEqual({ ok: false, error: 'unknown product SOFA-1' });
  expect(catalog.list().map((product) => product.sku)).toEqual(['ATLAS-1', 'COFFEE-1', 'LAMP-1', 'RADIO-1']);
});
