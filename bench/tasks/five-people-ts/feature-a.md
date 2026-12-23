Say where every product is made.

From next month customs wants the value of the goods in a parcel by the country they were made in, and today no product knows its own.

What I want:

- A product has an `origin`, two letters such as `CN`. It is required: a product without one should not compile. The sample atlas is made in Italy (`IT`), the coffee comes from Brazil (`BR`), the lamp from China (`CN`), the radio from Vietnam (`VN`).
- Every line of a quote carries the origin of its product, required too, and the API returns it after the name.
- The invoice prints it after the name of the product: `1 x Desk lamp (CN)`.
- A new `customsRows(order)` in `packages/documents` gives one row per country, in alphabetical order, with what the goods from there cost after discounts, aligned like the rows of the invoice.
- Update the tests that make products or lines by hand, and add a test for the new rows.

Do not add dependencies. `npm run build` and `npm test` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
