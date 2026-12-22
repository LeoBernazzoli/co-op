// Package seed fills an empty shop with sample data.
package seed

import (
	"time"

	"stockroom/internal/catalog"
	"stockroom/internal/orders"
	"stockroom/internal/stock"
)

var products = []struct {
	catalog.Product
	quantity int
}{
	{catalog.Product{SKU: "TEA-GREEN", Name: "Green tea 100 g", PriceCents: 450, ReorderAt: 10}, 40},
	{catalog.Product{SKU: "TEA-BLACK", Name: "Black tea 100 g", PriceCents: 420, ReorderAt: 10}, 12},
	{catalog.Product{SKU: "CUP-BLUE", Name: "Blue cup", PriceCents: 900, ReorderAt: 6}, 18},
	{catalog.Product{SKU: "POT-IRON", Name: "Iron teapot", PriceCents: 5400, ReorderAt: 2}, 2},
}

// Fill adds the sample products, a delivery of each a week ago, and two orders.
func Fill(c *catalog.Catalog, l *stock.Ledger, o *orders.Service, now time.Time) error {
	for _, p := range products {
		if err := c.Add(p.Product); err != nil {
			return err
		}
		if err := l.Receive(p.SKU, p.quantity, now.AddDate(0, 0, -7)); err != nil {
			return err
		}
	}
	first, err := o.Place("Ada Moreau", []orders.Request{{SKU: "TEA-GREEN", Quantity: 4}, {SKU: "CUP-BLUE", Quantity: 2}}, now.AddDate(0, 0, -2))
	if err != nil {
		return err
	}
	if _, err := o.Fulfil(first.ID, now.AddDate(0, 0, -1)); err != nil {
		return err
	}
	_, err = o.Place("Tomas Lind", []orders.Request{{SKU: "TEA-BLACK", Quantity: 3}}, now)
	return err
}
