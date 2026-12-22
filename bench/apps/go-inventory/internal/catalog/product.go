// Package catalog holds the products the shop sells.
package catalog

import (
	"errors"
	"strings"
)

// Product is something the shop sells, identified by its SKU.
type Product struct {
	SKU        string `json:"sku"`
	Name       string `json:"name"`
	PriceCents int    `json:"priceCents"`
	// ReorderAt is the available quantity at which it is time to order more.
	ReorderAt int `json:"reorderAt"`
}

func (p Product) validate() error {
	switch {
	case p.SKU == "" || strings.ContainsAny(p.SKU, " \t/"):
		return errors.New("a product needs a SKU without spaces or slashes")
	case strings.TrimSpace(p.Name) == "":
		return errors.New("a product needs a name")
	case p.PriceCents < 0 || p.ReorderAt < 0:
		return errors.New("price and reorder level cannot be negative")
	}
	return nil
}
