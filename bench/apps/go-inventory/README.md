# Stockroom

Stock keeping for a small shop: products, what is on the shelf and what is promised to orders, a log of every movement, a few reports. A command line and a JSON API over the same code, with the state in one JSON file.

Go 1.24, standard library only.

```bash
go build ./...
go test ./...
go run ./cmd/stockroom -file shop.json seed
go run ./cmd/stockroom -file shop.json levels
go run ./cmd/stockroom -file shop.json serve -addr 127.0.0.1:8080
```

## Layout

```
cmd/stockroom/       main: flags and exit code
internal/catalog/    products
internal/stock/      the ledger: levels per product, and the movements that made them
internal/orders/     orders, which reserve stock when placed and ship it when fulfilled
internal/report/     low stock, stock value
internal/snapshot/   the whole state to and from a JSON file
internal/httpapi/    the JSON API
internal/cli/        the commands
internal/seed/       sample data
```

Money is an integer number of cents. Nothing below `cli` and `httpapi` reads the clock: the time is an argument. The ledger is the only code that changes a level.
