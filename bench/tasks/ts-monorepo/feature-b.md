Let customers use a coupon code on an order.

Marketing wants to send codes like `SPRING10` to our customers, for a discount on one order.

What I want:

- A coupon has a code, the last day it is valid, the goods it takes at least (in cents, zero for no minimum), and what it gives: a percentage off, a fixed amount off, or free shipping.
- `quote` in `packages/pricing` takes an optional coupon. A percentage or an amount comes off the goods after the volume and tier discounts and before tax, never more than the goods are worth. Whether shipping is free by order value is decided on the goods before the coupon. Free shipping sets the shipping cost to zero in every country. The quote says which coupon was used and how much came off the goods, or that there was none.
- Requests for a quote or an order can carry a `couponCode`, written in any case. The order service refuses, with a clear reason, a code it does not know, one that has expired, goods below the coupon's minimum (counted after the other discounts), and a code the customer has already used on an order that was not cancelled. A quote is refused for the same reasons as an order.
- The invoice shows the coupon as a row of its own under the discount, for example "Coupon SPRING10", with what it took off; a free-shipping coupon shows "free shipping". The confirmation mail counts the coupon in what the customer saved.
- The API accepts `couponCode` in `POST /quotes` and `POST /orders`, and returns the coupon with its amount, or null, for quotes and orders. The coupons that exist are passed to `createApp`; managing them comes later.
- The monthly sales count the coupon among the discounts, and `goods` is what is left after it. A new report in `packages/reports` lists for every coupon how many orders used it and how much it took off in all, the most used first, and the API serves it at `GET /reports/coupons`; cancelled orders do not count.
- Add tests for all of this, in every package it touches, and keep the existing tests passing.

Do not add dependencies. `npm run build` and `npm test` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
