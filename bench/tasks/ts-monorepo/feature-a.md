Tax every product at the rate of its category, and split the pricing module while you are there.

Books and food are taxed at a reduced rate in most countries we sell to, and we have been charging the full one. `packages/pricing/src/quote.ts` also does everything at once, and the tax rules will not be the last ones to grow.

What I want:

- Split `packages/pricing/src/quote.ts` into `model.ts` (the types), `discounts.ts` (volume and tier discounts, and the quote lines), `shipping.ts`, `tax.ts`, and `calculate.ts` with the `quote` function, which only puts the others together. Delete `quote.ts`, and split its tests the same way. What other packages import from `@atlas/pricing` keeps its name.
- The reduced rates: in Germany 7% on books and food; in France 5.5% on books and food; in Italy 4% on books and 10% on food. Everything else, and shipping, stays at the standard rate of the country. The US is still not taxed.
- A quote gets a `taxes` list: one entry per rate that applies, the highest first, with the rate, the amount it is charged on (goods after discounts, and shipping) and the tax. Each rate is rounded once, on its own total. `tax` stays, as the sum of the list; with nothing to tax the list is empty.
- The invoice prints one row per rate instead of the single "Tax" row, for example "Tax 22% on 31.90", and "Tax 5.5% on 40.00". An order without tax has no tax row.
- The API returns `taxes` next to `tax`, for quotes and orders.
- For the tax office, a new report in `packages/reports`: for a month, what was charged on and the tax for each country and rate, countries in alphabetical order and the highest rate first; cancelled orders do not count. The API serves it at `GET /reports/tax/:month`, and refuses with a 400 a month that is not like `2026-03`. An order does not know its customer's country today: add it to what an order keeps.
- Update the tests whose amounts change, add tests for the rates, the rounding, the invoice, the report and the endpoint, and keep the rest passing.

Do not add dependencies. `npm run build` and `npm test` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
