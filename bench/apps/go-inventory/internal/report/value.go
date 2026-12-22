package report

import (
	"stockroom/internal/catalog"
	"stockroom/internal/stock"
)

// Value is what the stock would sell for.
type Value struct {
	Units      int `json:"units"`
	TotalCents int `json:"totalCents"`
}

// StockValue adds up everything on the shelf at today's prices, reserved or not.
func StockValue(c *catalog.Catalog, l *stock.Ledger) (Value, error) {
	var value Value
	for _, level := range l.Levels() {
		product, err := c.Get(level.SKU)
		if err != nil {
			return Value{}, err
		}
		value.Units += level.OnHand
		value.TotalCents += level.OnHand * product.PriceCents
	}
	return value, nil
}
