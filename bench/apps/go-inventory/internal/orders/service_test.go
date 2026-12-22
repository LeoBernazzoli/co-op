package orders

import (
	"errors"
	"testing"
	"time"

	"stockroom/internal/catalog"
	"stockroom/internal/stock"
)

var noon = time.Date(2026, 3, 20, 12, 0, 0, 0, time.UTC)

func shop(t *testing.T) (*Service, *stock.Ledger) {
	t.Helper()
	c, err := catalog.New(catalog.Product{SKU: "TEA", Name: "Green tea", PriceCents: 450}, catalog.Product{SKU: "CUP", Name: "Cup", PriceCents: 900})
	if err != nil {
		t.Fatal(err)
	}
	l := stock.NewLedger()
	if err := errors.Join(l.Receive("TEA", 10, noon), l.Receive("CUP", 2, noon)); err != nil {
		t.Fatal(err)
	}
	return NewService(c, l), l
}

func TestPlaceReservesTheLines(t *testing.T) {
	s, l := shop(t)
	order, err := s.Place("Ada", []Request{{"TEA", 3}, {"CUP", 1}}, noon)
	if err != nil {
		t.Fatal(err)
	}
	if order.ID != "O0001" || order.TotalCents() != 2250 || order.Status != Open {
		t.Errorf("order = %+v", order)
	}
	if got := l.Level("TEA"); got.Available() != 7 {
		t.Errorf("tea = %+v", got)
	}
}

func TestPlaceReservesAllOrNothing(t *testing.T) {
	s, l := shop(t)
	var shortage *stock.ShortageError
	if _, err := s.Place("Ada", []Request{{"TEA", 3}, {"CUP", 5}}, noon); !errors.As(err, &shortage) {
		t.Errorf("error = %v, want a shortage", err)
	}
	if got := l.Level("TEA"); got.Reserved != 0 {
		t.Errorf("tea still reserved: %+v", got)
	}
	if _, err := s.Place("Ada", []Request{{"RUM", 1}}, noon); !errors.Is(err, catalog.ErrUnknownProduct) {
		t.Errorf("error = %v, want ErrUnknownProduct", err)
	}
	if _, err := s.Place("Ada", nil, noon); !errors.Is(err, ErrEmpty) {
		t.Errorf("error = %v, want ErrEmpty", err)
	}
	if n := len(s.List()); n != 0 {
		t.Errorf("%d orders were kept", n)
	}
}

func TestFulfilShipsOnce(t *testing.T) {
	s, l := shop(t)
	order, err := s.Place("Ada", []Request{{"TEA", 3}}, noon)
	if err != nil {
		t.Fatal(err)
	}
	if order, err = s.Fulfil(order.ID, noon); err != nil || order.Status != Fulfilled {
		t.Fatalf("Fulfil = %+v, %v", order, err)
	}
	if got := l.Level("TEA"); got.OnHand != 7 || got.Reserved != 0 {
		t.Errorf("tea = %+v", got)
	}
	if _, err := s.Fulfil(order.ID, noon); !errors.Is(err, ErrNotOpen) {
		t.Errorf("error = %v, want ErrNotOpen", err)
	}
}

func TestCancelGivesTheStockBack(t *testing.T) {
	s, l := shop(t)
	order, err := s.Place("Ada", []Request{{"TEA", 3}}, noon)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Cancel(order.ID, noon); err != nil {
		t.Fatal(err)
	}
	if got := l.Level("TEA"); got.Available() != 10 {
		t.Errorf("tea = %+v", got)
	}
	if _, err := s.Cancel("O9999", noon); !errors.Is(err, ErrUnknownOrder) {
		t.Errorf("error = %v, want ErrUnknownOrder", err)
	}
}
