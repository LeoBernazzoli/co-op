package catalog

import (
	"errors"
	"testing"
)

func TestAddAndGet(t *testing.T) {
	c, err := New(Product{SKU: "TEA", Name: "Green tea", PriceCents: 450})
	if err != nil {
		t.Fatal(err)
	}
	if p, err := c.Get("TEA"); err != nil || p.Name != "Green tea" {
		t.Errorf("Get(TEA) = %+v, %v", p, err)
	}
	if _, err := c.Get("RUM"); !errors.Is(err, ErrUnknownProduct) {
		t.Errorf("Get(RUM) error = %v, want ErrUnknownProduct", err)
	}
	if err := c.Add(Product{SKU: "TEA", Name: "Again"}); err == nil {
		t.Error("a second product with the same SKU was accepted")
	}
}

func TestAddRefusesWhatMakesNoSense(t *testing.T) {
	for _, p := range []Product{{Name: "No SKU"}, {SKU: "A B", Name: "Space"}, {SKU: "A"}, {SKU: "A", Name: "Cheap", PriceCents: -1}} {
		if _, err := New(p); err == nil {
			t.Errorf("New(%+v) accepted it", p)
		}
	}
}

func TestListIsOrdered(t *testing.T) {
	c, err := New(Product{SKU: "B", Name: "b"}, Product{SKU: "A", Name: "a"})
	if err != nil {
		t.Fatal(err)
	}
	if list := c.List(); len(list) != 2 || list[0].SKU != "A" {
		t.Errorf("List() = %+v", list)
	}
}
