package catalog

import (
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
)

// ErrUnknownProduct is returned for a SKU that is not in the catalog.
var ErrUnknownProduct = errors.New("unknown product")

// Catalog is the set of products.
type Catalog struct {
	products map[string]Product
}

// New returns a catalog with the given products, or the first problem found in them.
func New(products ...Product) (*Catalog, error) {
	c := &Catalog{products: map[string]Product{}}
	for _, p := range products {
		if err := c.Add(p); err != nil {
			return nil, err
		}
	}
	return c, nil
}

// Add puts a new product in the catalog.
func (c *Catalog) Add(p Product) error {
	if err := p.validate(); err != nil {
		return err
	}
	if _, taken := c.products[p.SKU]; taken {
		return fmt.Errorf("SKU %s is already in the catalog", p.SKU)
	}
	c.products[p.SKU] = p
	return nil
}

// Get returns the product with this SKU.
func (c *Catalog) Get(sku string) (Product, error) {
	p, ok := c.products[sku]
	if !ok {
		return Product{}, fmt.Errorf("%w: %s", ErrUnknownProduct, sku)
	}
	return p, nil
}

// List returns every product, ordered by SKU.
func (c *Catalog) List() []Product {
	return slices.SortedFunc(maps.Values(c.products), func(a, b Product) int { return strings.Compare(a.SKU, b.SKU) })
}
