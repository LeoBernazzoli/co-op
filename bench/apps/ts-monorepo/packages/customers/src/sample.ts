import type { Customer } from './customer';

/** One customer of every tier, for tests and demos. */
export const SAMPLE_CUSTOMERS: readonly Customer[] = [
  { id: 'C-1', name: 'Libreria Alba', country: 'IT', tier: 'standard' },
  { id: 'C-2', name: 'Kontor Nord', country: 'DE', tier: 'silver' },
  { id: 'C-3', name: 'Harbor Supply', country: 'US', tier: 'gold' },
];
