package report

import (
	"errors"
	"reflect"
	"testing"
	"time"

	"stockroom/internal/catalog"
	"stockroom/internal/stock"
)

var noon = time.Date(2026, 3, 20, 12, 0, 0, 0, time.UTC)

func shop(t *testing.T) (*catalog.Catalog, *stock.Ledger) {
	t.Helper()
	c, err := catalog.New(
		catalog.Product{SKU: "TEA", Name: "Green tea", PriceCents: 450, ReorderAt: 5},
		catalog.Product{SKU: "CUP", Name: "Cup", PriceCents: 900, ReorderAt: 1},
		catalog.Product{SKU: "POT", Name: "Teapot", PriceCents: 3000},
	)
	if err != nil {
		t.Fatal(err)
	}
	l := stock.NewLedger()
	if err := errors.Join(l.Receive("TEA", 10, noon), l.Receive("CUP", 2, noon), l.Reserve("TEA", 5, noon)); err != nil {
		t.Fatal(err)
	}
	return c, l
}

func TestLowStockGoesByWhatIsAvailable(t *testing.T) {
	want := []LowStockRow{{"POT", "Teapot", 0, 0}, {"TEA", "Green tea", 5, 5}}
	if got := LowStock(shop(t)); !reflect.DeepEqual(got, want) {
		t.Errorf("LowStock = %+v, want %+v", got, want)
	}
}

func TestStockValueCountsReservedStockToo(t *testing.T) {
	got, err := StockValue(shop(t))
	if want := (Value{Units: 12, TotalCents: 6300}); err != nil || got != want {
		t.Errorf("StockValue = %+v, %v, want %+v", got, err, want)
	}
}
