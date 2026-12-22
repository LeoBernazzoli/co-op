Keep stock per location.

We are renting a warehouse next to the shop. From next month a product can be on the shop's shelf, in the warehouse, or in both, and we have to know which.

What I want:

- The ledger keeps the on-hand and reserved quantities of a product for each location, a short name such as `shop` or `warehouse`. `Level` still gives the totals of the product, and also what there is at each location, ordered by name.
- `Receive` takes the location the delivery goes to. An empty location is refused.
- `Reserve` takes stock from the location that has the most available first, and goes on to the next one when that is not enough; two locations with the same quantity go by name. An order can therefore be split over locations. It is refused only when all of them together are short.
- `Release` and `Ship` give back or take away what was reserved at each location, in the order of their names, until the quantity is reached.
- A new `Transfer` moves available stock of a product from one location to another. Reserved stock cannot be moved. It is recorded as a movement of its own kind.
- Every movement says at which location it happened, and a transfer also says where it went. A reservation split over two locations is two movements.
- In the API, `POST /levels/{sku}/receive` takes a `location`, a new `POST /levels/{sku}/transfer` takes `from`, `to` and `quantity`, and the level's JSON has a `locations` list. On the command line it is `receive <sku> <location> <quantity>` and `transfer <sku> <from> <to> <quantity>`, and `levels` prints one indented line per location under each product.
- The locations are saved in the state file and come back from it. The reports stay as they are, over the totals. The sample data uses both locations.
- Add tests for all of this, and keep the existing ones passing, updated where a signature changed.

Do not add dependencies. `go build ./...` and `go test ./...` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
