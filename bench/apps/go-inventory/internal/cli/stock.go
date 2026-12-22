package cli

import (
	"fmt"
	"io"
	"time"

	"stockroom/internal/report"
	"stockroom/internal/snapshot"
)

func receive(state *snapshot.State, args []string, out io.Writer, now time.Time) error {
	if len(args) != 2 {
		return errUsage
	}
	product, err := state.Catalog.Get(args[0])
	if err != nil {
		return err
	}
	quantity, err := number(args[1])
	if err != nil {
		return err
	}
	if err := state.Ledger.Receive(product.SKU, quantity, now); err != nil {
		return err
	}
	fmt.Fprintf(out, "%s: %d on hand\n", product.SKU, state.Ledger.Level(product.SKU).OnHand)
	return nil
}

func levels(state *snapshot.State, out io.Writer) error {
	for _, level := range state.Ledger.Levels() {
		fmt.Fprintf(out, "%-12s %4d on hand %4d reserved %4d available\n", level.SKU, level.OnHand, level.Reserved, level.Available())
	}
	return nil
}

func low(state *snapshot.State, out io.Writer) error {
	for _, row := range report.LowStock(state.Catalog, state.Ledger) {
		fmt.Fprintf(out, "%-12s %s: %d available, reorder at %d\n", row.SKU, row.Name, row.Available, row.ReorderAt)
	}
	return nil
}
