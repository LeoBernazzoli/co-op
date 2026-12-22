import type { Catalog } from '@atlas/catalog';
import type { CustomerDirectory } from '@atlas/customers';
import type { Mail } from '@atlas/documents';
import type { Day } from '@atlas/kernel';
import { OrderRepository, OrderService } from '@atlas/orders';
import { orderHandlers } from './handlers/orders';
import { reportHandlers } from './handlers/reports';
import { Router } from './router';

export interface AppParts {
  catalog: Catalog;
  customers: CustomerDirectory;
  today: () => Day;
  sendMail: (mail: Mail) => void;
}

export function createApp({ catalog, customers, today, sendMail }: AppParts): Router {
  const orders = new OrderRepository();
  const service = new OrderService({ catalog, customers, orders });
  const order = orderHandlers({ service, orders, customers, today, sendMail });
  const report = reportHandlers(orders);
  return new Router()
    .add('POST', '/quotes', order.quote)
    .add('POST', '/orders', order.place)
    .add('GET', '/orders/:id', order.get)
    .add('POST', '/orders/:id/pay', order.advanceTo('paid'))
    .add('POST', '/orders/:id/ship', order.advanceTo('shipped'))
    .add('POST', '/orders/:id/cancel', order.advanceTo('cancelled'))
    .add('GET', '/orders/:id/invoice', order.invoice)
    .add('GET', '/reports/sales', report.sales)
    .add('GET', '/reports/bestsellers', report.top);
}
