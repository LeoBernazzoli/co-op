Say who to call when something runs low.

When the list of what to order is long, half of the time goes into looking up who sells it to us. The list also shows things we never order again.

What I want:

- A product has an optional `Supplier`, saved with the rest as `supplier`. On the command line it is an optional last argument of `add`.
- A row of the low stock report has the supplier too, after the reorder level, and `low` prints it at the end of the line: `reorder at 5, from Leaf & Co`. A product without one prints as today.
- A product whose reorder level is zero is never in that report: we do not order it again.
- In the sample data the teas come from `Leaf & Co` and the iron teapot from `Kaji`.
- Update the tests whose output changes, and add one for the supplier on the command line.

Do not add dependencies. `go build ./...` and `go test ./...` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
