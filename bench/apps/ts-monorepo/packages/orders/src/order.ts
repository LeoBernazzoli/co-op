import type { Day } from '@atlas/kernel';
import type { Quote } from '@atlas/pricing';

export type OrderStatus = 'placed' | 'paid' | 'shipped' | 'cancelled';

export interface Order {
  id: string;
  customerId: string;
  placedOn: Day;
  status: OrderStatus;
  /** What the order cost on the day it was placed: later price changes do not touch it. */
  quote: Quote;
}

/** What each status can turn into. */
export const NEXT_STATUS: Record<OrderStatus, readonly OrderStatus[]> = {
  placed: ['paid', 'cancelled'],
  paid: ['shipped', 'cancelled'],
  shipped: [],
  cancelled: [],
};
