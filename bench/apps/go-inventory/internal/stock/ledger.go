package stock

import (
	"maps"
	"slices"
	"strings"
	"time"
)

// Ledger keeps the level of every product and the movements that led to it.
// It is not safe for concurrent use.
type Ledger struct {
	levels    map[string]*Level
	movements []Movement
}

// NewLedger returns an empty ledger.
func NewLedger() *Ledger {
	return &Ledger{levels: map[string]*Level{}}
}

// Restore returns a ledger with the levels and movements of an earlier one.
func Restore(levels []Level, movements []Movement) *Ledger {
	l := NewLedger()
	for _, level := range levels {
		l.levels[level.SKU] = &level
	}
	l.movements = slices.Clone(movements)
	return l
}

// Receive puts a delivery on the shelf.
func (l *Ledger) Receive(sku string, quantity int, at time.Time) error {
	if quantity <= 0 {
		return ErrQuantity
	}
	level, ok := l.levels[sku]
	if !ok {
		level = &Level{SKU: sku}
		l.levels[sku] = level
	}
	level.OnHand += quantity
	l.record(Received, sku, quantity, at)
	return nil
}

// Reserve promises stock to an order. It stays on the shelf until it is shipped.
func (l *Ledger) Reserve(sku string, quantity int, at time.Time) error {
	if quantity <= 0 {
		return ErrQuantity
	}
	level := l.levels[sku]
	if level == nil || level.Available() < quantity {
		return &ShortageError{SKU: sku, Asked: quantity, Available: l.Level(sku).Available()}
	}
	level.Reserved += quantity
	l.record(Reserved, sku, quantity, at)
	return nil
}

// Release takes back a promise: the order was cancelled.
func (l *Ledger) Release(sku string, quantity int, at time.Time) error {
	if quantity <= 0 {
		return ErrQuantity
	}
	level := l.levels[sku]
	if level == nil || level.Reserved < quantity {
		return &ShortageError{SKU: sku, Asked: quantity, Available: l.Level(sku).Reserved}
	}
	level.Reserved -= quantity
	l.record(Released, sku, quantity, at)
	return nil
}

// Ship takes reserved stock off the shelf.
func (l *Ledger) Ship(sku string, quantity int, at time.Time) error {
	if quantity <= 0 {
		return ErrQuantity
	}
	level := l.levels[sku]
	if level == nil || level.Reserved < quantity {
		return &ShortageError{SKU: sku, Asked: quantity, Available: l.Level(sku).Reserved}
	}
	level.OnHand -= quantity
	level.Reserved -= quantity
	l.record(Shipped, sku, quantity, at)
	return nil
}

// Level returns how much of a product there is: nothing, for one that was never received.
func (l *Ledger) Level(sku string) Level {
	if level := l.levels[sku]; level != nil {
		return *level
	}
	return Level{SKU: sku}
}

// Levels returns every level, ordered by SKU.
func (l *Ledger) Levels() []Level {
	levels := []Level{}
	for _, sku := range slices.SortedFunc(maps.Keys(l.levels), strings.Compare) {
		levels = append(levels, *l.levels[sku])
	}
	return levels
}

// Movements returns the movements of a product, or all of them for an empty SKU, the oldest first.
func (l *Ledger) Movements(sku string) []Movement {
	found := []Movement{}
	for _, m := range l.movements {
		if sku == "" || m.SKU == sku {
			found = append(found, m)
		}
	}
	return found
}

func (l *Ledger) record(kind Kind, sku string, quantity int, at time.Time) {
	l.movements = append(l.movements, Movement{At: at, Kind: kind, SKU: sku, Quantity: quantity})
}
