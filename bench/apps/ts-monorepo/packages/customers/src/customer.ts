export const TIERS = ['standard', 'silver', 'gold'] as const;
export type Tier = (typeof TIERS)[number];

export const COUNTRIES = ['DE', 'FR', 'IT', 'US'] as const;
export type Country = (typeof COUNTRIES)[number];

export interface Customer {
  id: string;
  name: string;
  country: Country;
  tier: Tier;
}
