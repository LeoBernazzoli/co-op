// Package orders turns what customers ask for into reservations and shipments.
package orders

import "time"

// Status is where an order is in its life.
type Status string

const (
	Open      Status = "open"
	Fulfilled Status = "fulfilled"
	Cancelled Status = "cancelled"
)

// Line is one product of an order. The price is the one of the day the order was placed.
type Line struct {
	SKU        string `json:"sku"`
	Quantity   int    `json:"quantity"`
	PriceCents int    `json:"priceCents"`
}

// Order is what a customer asked for.
type Order struct {
	ID       string    `json:"id"`
	Customer string    `json:"customer"`
	Lines    []Line    `json:"lines"`
	Status   Status    `json:"status"`
	PlacedAt time.Time `json:"placedAt"`
}

// TotalCents is what the customer pays.
func (o Order) TotalCents() int {
	total := 0
	for _, line := range o.Lines {
		total += line.Quantity * line.PriceCents
	}
	return total
}
