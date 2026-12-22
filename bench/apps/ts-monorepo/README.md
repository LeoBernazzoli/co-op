# Atlas

The back office of a wholesale shop, as one repository of TypeScript packages. A few packages take an order from its price to its invoice; the many others keep the records of the rest of the company, from suppliers to payroll.

```bash
npm install
npm run build      # type-check and emit every package, with project references
npm test           # run the unit tests once
npx vitest run packages/pricing    # the tests of one package
```

## Layout

Every package is `packages/<name>/`, with its sources in `src/`, its public names in `src/index.ts`, and a `tsconfig.json` that lists the packages it uses under `references`. Packages import each other as `@atlas/<name>`, never by a path into another package. A package that starts using another one adds it to its `references`.

The order flow:

```
kernel       money, results, ids, dates: used by everything
catalog      products
customers    customers and their tiers
pricing      what an order costs: discounts, shipping, tax
orders       placing, paying, shipping and cancelling orders
documents    invoices and order confirmations, as text
reports      sales figures
api          the JSON API over all of the above
```

Money is an integer number of cents. Dates are ISO strings (`2026-03-20`), and functions are given today's date instead of reading the clock.
