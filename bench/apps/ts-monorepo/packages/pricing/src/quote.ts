import type { Product } from '@atlas/catalog';
import type { Country, Customer, Tier } from '@atlas/customers';
import { portion, sum, type Cents } from '@atlas/kernel';

/** A product and how many of it. */
export interface Item {
  product: Product;
  quantity: number;
}

export interface QuoteLine {
  sku: string;
  name: string;
  quantity: number;
  unitPrice: Cents;
  /** What the volume and tier discounts take off this line. */
  discount: Cents;
  /** Quantity times unit price, less the discount. */
  total: Cents;
}

/** What an order costs, and why. Everything but the tax is before tax. */
export interface Quote {
  lines: QuoteLine[];
  /** The lines at their full price. */
  subtotal: Cents;
  /** The discounts of all the lines. */
  discount: Cents;
  shipping: Cents;
  tax: Cents;
  total: Cents;
}

/** From this many pieces of one product, this much off, in hundredths of a percent. The largest first. */
const VOLUME_DISCOUNTS: readonly { from: number; bps: number }[] = [
  { from: 50, bps: 1000 },
  { from: 10, bps: 500 },
];

const TIER_DISCOUNTS: Record<Tier, number> = { standard: 0, silver: 300, gold: 700 };

/** Volume and tier discounts add up, but never beyond this. */
const MAX_DISCOUNT_BPS = 1500;

function lineDiscountBps(quantity: number, tier: Tier): number {
  const volume = VOLUME_DISCOUNTS.find((step) => quantity >= step.from)?.bps ?? 0;
  return Math.min(volume + TIER_DISCOUNTS[tier], MAX_DISCOUNT_BPS);
}

function quoteLine({ product, quantity }: Item, tier: Tier): QuoteLine {
  const full = product.price * quantity;
  const discount = portion(full, lineDiscountBps(quantity, tier));
  return { sku: product.sku, name: product.name, quantity, unitPrice: product.price, discount, total: full - discount };
}

/** Shipping by weight: a base for the first two kilos, then so much for every kilo that is started. */
const SHIPPING: Record<Country, { base: Cents; perKilo: Cents }> = {
  DE: { base: 590, perKilo: 100 },
  FR: { base: 790, perKilo: 140 },
  IT: { base: 690, perKilo: 120 },
  US: { base: 1990, perKilo: 450 },
};
const BASE_GRAMS = 2000;
/** Goods worth this much after discounts ship for free, except overseas. */
const FREE_SHIPPING_FROM: Cents = 15_000;

function shippingCost(items: readonly Item[], goods: Cents, country: Country): Cents {
  if (goods >= FREE_SHIPPING_FROM && country !== 'US') return 0;
  const grams = items.reduce((total, item) => total + item.product.weightGrams * item.quantity, 0);
  const { base, perKilo } = SHIPPING[country];
  return base + Math.max(0, Math.ceil((grams - BASE_GRAMS) / 1000)) * perKilo;
}

/** The tax on goods and shipping, in hundredths of a percent. Sales to the US are not taxed here. */
const TAX_BPS: Record<Country, number> = { DE: 1900, FR: 2000, IT: 2200, US: 0 };

function taxOn(amount: Cents, country: Country): Cents {
  return portion(amount, TAX_BPS[country]);
}

/** What the items cost this customer today. */
export function quote(items: readonly Item[], customer: Customer): Quote {
  const lines = items.map((item) => quoteLine(item, customer.tier));
  const subtotal = sum(lines.map((line) => line.unitPrice * line.quantity));
  const discount = sum(lines.map((line) => line.discount));
  const goods = subtotal - discount;
  const shipping = shippingCost(items, goods, customer.country);
  const tax = taxOn(goods + shipping, customer.country);
  return { lines, subtotal, discount, shipping, tax, total: goods + shipping + tax };
}
