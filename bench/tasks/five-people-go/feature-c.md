Say how much to order.

The low stock report says what runs low, and then somebody works out the quantities by hand.

What I want:

- A new `Reorder` next to the other reports: it takes the catalog and the rows of the low stock report, and for each says how much to order so that there is twice the reorder level, and what that quantity would sell for. A product that needs nothing is left out.
- The command `reorder` prints it, one product a line, with the amount as `46.20`.
- `GET /reports/reorder` returns it.
- Add tests for the report and for the command.

Do not add dependencies. `go build ./...` and `go test ./...` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
