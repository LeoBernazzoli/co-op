// Package cli is the command line of the shop.
package cli

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"time"

	"stockroom/internal/catalog"
	"stockroom/internal/httpapi"
	"stockroom/internal/seed"
	"stockroom/internal/snapshot"
)

const usage = `usage: stockroom [-file shop.json] <command>

  seed                                     add sample data
  add <sku> <name> <cents> <reorder at>    add a product
  receive <sku> <quantity>                 put a delivery on the shelf
  levels                                   what there is of each product
  order <customer> <sku>=<quantity>...     place an order
  fulfil <order>                           ship an order
  cancel <order>                           cancel an order
  low                                      what to order again
  serve [-addr 127.0.0.1:8080]             run the JSON API`

var errUsage = errors.New(usage)

// Run executes one command and saves what it changed.
func Run(args []string, out io.Writer, now func() time.Time) error {
	flags := flag.NewFlagSet("stockroom", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	path := flags.String("file", "stockroom.json", "")
	if err := flags.Parse(args); err != nil || flags.NArg() == 0 {
		return errUsage
	}
	state, err := snapshot.Load(*path)
	if err != nil {
		return err
	}
	save := func() error { return snapshot.Save(*path, state) }
	command, rest := flags.Arg(0), flags.Args()[1:]
	switch command {
	case "seed":
		err = seed.Fill(state.Catalog, state.Ledger, state.Orders, now())
	case "add":
		err = add(state, rest)
	case "receive":
		err = receive(state, rest, out, now())
	case "levels":
		return levels(state, out)
	case "order":
		err = place(state, rest, out, now())
	case "fulfil", "cancel":
		err = closeOrder(state, command, rest, out, now())
	case "low":
		return low(state, out)
	case "serve":
		addr := "127.0.0.1:8080"
		if len(rest) == 2 && rest[0] == "-addr" {
			addr = rest[1]
		}
		return http.ListenAndServe(addr, httpapi.New(state, now, save))
	default:
		return errUsage
	}
	if err != nil {
		return err
	}
	return save()
}

func add(state *snapshot.State, args []string) error {
	if len(args) != 4 {
		return errUsage
	}
	price, err := number(args[2])
	if err != nil {
		return err
	}
	reorderAt, err := number(args[3])
	if err != nil {
		return err
	}
	return state.Catalog.Add(catalog.Product{SKU: args[0], Name: args[1], PriceCents: price, ReorderAt: reorderAt})
}

func number(text string) (int, error) {
	n, err := strconv.Atoi(text)
	if err != nil {
		return 0, fmt.Errorf("%q is not a whole number", text)
	}
	return n, nil
}
