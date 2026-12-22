import { confirmationMail, renderInvoice, type Mail } from '@atlas/documents';
import type { CustomerDirectory } from '@atlas/customers';
import { ok, type Day } from '@atlas/kernel';
import type { OrderRepository, OrderService, OrderStatus } from '@atlas/orders';
import { badRequest, respond, type Handler } from '../http';
import { parseOrderRequest } from '../parse';
import { orderJson, quoteJson } from '../serialize';

export interface OrderHandlerParts {
  service: OrderService;
  orders: OrderRepository;
  customers: CustomerDirectory;
  today: () => Day;
  sendMail: (mail: Mail) => void;
}

export function orderHandlers({ service, orders, customers, today, sendMail }: OrderHandlerParts) {
  const quote: Handler = (_params, body) => {
    const request = parseOrderRequest(body);
    return request.ok ? respond(service.quote(request.value), quoteJson) : badRequest(request.error);
  };

  const place: Handler = (_params, body) => {
    const request = parseOrderRequest(body);
    if (!request.ok) return badRequest(request.error);
    const placed = service.place(request.value, today());
    const customer = customers.find(request.value.customerId);
    if (placed.ok && customer.ok) sendMail(confirmationMail(placed.value, customer.value));
    return respond(placed, orderJson, 201);
  };

  const get: Handler = ({ id = '' }) => respond(orders.find(id), orderJson);

  const advanceTo =
    (status: OrderStatus): Handler =>
    ({ id = '' }) =>
      respond(service.advance(id, status), orderJson);

  const invoice: Handler = ({ id = '' }) => {
    const order = orders.find(id);
    if (!order.ok) return respond(order, orderJson);
    const customer = customers.find(order.value.customerId);
    return respond(customer.ok ? ok(renderInvoice(order.value, customer.value)) : customer, (text) => ({ text }));
  };

  return { quote, place, get, advanceTo, invoice };
}
