// Package stock knows how much of each product there is, and why.
package stock

// Level is how much of a product there is.
type Level struct {
	SKU string `json:"sku"`
	// OnHand is what is on the shelf, reserved or not.
	OnHand int `json:"onHand"`
	// Reserved is the part of OnHand that is promised to orders.
	Reserved int `json:"reserved"`
}

// Available is what can still be promised.
func (l Level) Available() int {
	return l.OnHand - l.Reserved
}
