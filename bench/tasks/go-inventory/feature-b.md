Track lots and their expiry dates.

Tea does not keep forever. We want to sell what expires first, and never promise a customer something that has already expired.

What I want:

- The ledger keeps the on-hand and reserved quantities of a product for each lot: a lot number from the supplier and an expiry date, which can be missing for things that do not expire, like cups. `Level` still gives the totals of the product, and also its lots, the one that expires first at the top and those without a date last.
- `Receive` takes the lot number and the expiry date. A second delivery of the same lot adds to it; the same lot number with another expiry date is refused.
- `Reserve` takes stock from the lot that expires first and goes on to the next one when that is not enough. A lot that has expired at the time of the reservation is skipped: what is left in it cannot be promised, and a shortage reports only what can.
- `Release` and `Ship` give back or take away what was reserved in each lot, the one that expires first at the top, until the quantity is reached.
- A new `WriteOff` takes what is not reserved of a product's expired lots off the shelf and returns how much that was. It is recorded as a movement of its own kind.
- Every movement says which lot it was about. A reservation split over two lots is two movements.
- In the API, `POST /levels/{sku}/receive` takes a `lot` and an optional `expires` (a date, `2026-09-30`), a new `POST /levels/{sku}/write-off` writes the expired lots off, and the level's JSON has a `lots` list. On the command line it is `receive <sku> <quantity> <lot> [<expires>]` and `write-off <sku>`, and `levels` prints one indented line per lot under each product.
- The lots are saved in the state file and come back from it. The reports stay as they are, over the totals. The sample teas have expiry dates.
- Add tests for all of this, and keep the existing ones passing, updated where a signature changed.

Do not add dependencies. `go build ./...` and `go test ./...` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
