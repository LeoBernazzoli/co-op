package cli

import (
	"fmt"
	"io"
	"strings"
	"time"

	"stockroom/internal/orders"
	"stockroom/internal/snapshot"
)

func place(state *snapshot.State, args []string, out io.Writer, now time.Time) error {
	if len(args) < 2 {
		return errUsage
	}
	var requests []orders.Request
	for _, arg := range args[1:] {
		sku, quantity, ok := strings.Cut(arg, "=")
		if !ok {
			return errUsage
		}
		n, err := number(quantity)
		if err != nil {
			return err
		}
		requests = append(requests, orders.Request{SKU: sku, Quantity: n})
	}
	order, err := state.Orders.Place(args[0], requests, now)
	if err != nil {
		return err
	}
	fmt.Fprintf(out, "%s: %d.%02d\n", order.ID, order.TotalCents()/100, order.TotalCents()%100)
	return nil
}

func closeOrder(state *snapshot.State, command string, args []string, out io.Writer, now time.Time) error {
	if len(args) != 1 {
		return errUsage
	}
	finish := state.Orders.Fulfil
	if command == "cancel" {
		finish = state.Orders.Cancel
	}
	order, err := finish(args[0], now)
	if err != nil {
		return err
	}
	fmt.Fprintf(out, "%s: %s\n", order.ID, order.Status)
	return nil
}
