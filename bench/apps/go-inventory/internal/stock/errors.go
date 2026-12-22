package stock

import (
	"errors"
	"fmt"
)

// ErrQuantity is returned for a quantity that is not positive.
var ErrQuantity = errors.New("the quantity must be positive")

// ShortageError says that there is less of a product than was asked for.
type ShortageError struct {
	SKU       string
	Asked     int
	Available int
}

func (e *ShortageError) Error() string {
	return fmt.Sprintf("not enough %s: asked for %d, %d available", e.SKU, e.Asked, e.Available)
}
