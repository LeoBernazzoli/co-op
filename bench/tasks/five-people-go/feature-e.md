One shop for our tests, and tests for the corners of the reports.

The tests of the orders and of the reports build the same catalog and ledger with the same ten lines, and the reports have no test for the odd cases.

What I want:

- A package `internal/shoptest` with `Noon`, the time in our tests, and `Shelf(t, products...)`, which returns a catalog with those products and an empty ledger.
- The tests of `internal/orders` and `internal/report` use both instead of their own copies.
- New tests next to the reports, for what they do today: the low stock of a product without a reorder level that is not there, and the value of a stock that is partly promised to an order.
- The README lists the package.
- The code outside of the tests does not change.

Do not add dependencies. `go build ./...` and `go test ./...` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
