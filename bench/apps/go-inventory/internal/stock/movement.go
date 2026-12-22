package stock

import "time"

// Kind says what a movement did.
type Kind string

const (
	Received Kind = "received"
	Reserved Kind = "reserved"
	Released Kind = "released"
	Shipped  Kind = "shipped"
)

// Movement is one change of a level. The ledger keeps them all, the oldest first.
type Movement struct {
	At       time.Time `json:"at"`
	Kind     Kind      `json:"kind"`
	SKU      string    `json:"sku"`
	Quantity int       `json:"quantity"`
}
