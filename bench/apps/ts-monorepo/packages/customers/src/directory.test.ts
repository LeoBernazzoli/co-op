import { expect, it } from 'vitest';
import { CustomerDirectory, SAMPLE_CUSTOMERS } from './index';

it('finds a customer by id, and says when there is none', () => {
  const directory = new CustomerDirectory(SAMPLE_CUSTOMERS);
  expect(directory.find('C-2')).toMatchObject({ ok: true, value: { name: 'Kontor Nord' } });
  expect(directory.find('C-9')).toEqual({ ok: false, error: 'unknown customer C-9' });
});
