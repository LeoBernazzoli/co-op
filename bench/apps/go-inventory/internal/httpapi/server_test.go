package httpapi

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"stockroom/internal/catalog"
	"stockroom/internal/snapshot"
)

var noon = time.Date(2026, 3, 20, 12, 0, 0, 0, time.UTC)

func shop(t *testing.T) (http.Handler, *int) {
	t.Helper()
	state, err := snapshot.Load(filepath.Join(t.TempDir(), "none.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := state.Catalog.Add(catalog.Product{SKU: "TEA", Name: "Green tea", PriceCents: 450, ReorderAt: 5}); err != nil {
		t.Fatal(err)
	}
	saves := 0
	return New(state, func() time.Time { return noon }, func() error { saves++; return nil }), &saves
}

func expect(t *testing.T, h http.Handler, method, path, body string, status int, contains string) {
	t.Helper()
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader(body)))
	if w.Code != status || !strings.Contains(w.Body.String(), contains) {
		t.Errorf("%s %s = %d %s, want %d with %s", method, path, w.Code, w.Body, status, contains)
	}
}

func TestStock(t *testing.T) {
	h, saves := shop(t)
	expect(t, h, "GET", "/levels/TEA", "", 200, `{"sku":"TEA","onHand":0,"reserved":0,"available":0}`)
	expect(t, h, "POST", "/levels/TEA/receive", `{"quantity":8}`, 201, `"onHand":8`)
	expect(t, h, "GET", "/levels", "", 200, `[{"sku":"TEA","onHand":8`)
	expect(t, h, "GET", "/levels/TEA/movements", "", 200, `"kind":"received"`)
	expect(t, h, "POST", "/levels/TEA/receive", `{"quantity":0}`, 400, "must be positive")
	expect(t, h, "POST", "/levels/TEA/receive", `{"qty":1}`, 400, "unknown field")
	expect(t, h, "POST", "/levels/RUM/receive", `{"quantity":1}`, 404, "unknown product")
	if *saves != 1 {
		t.Errorf("saved %d times, want once", *saves)
	}
}

func TestOrders(t *testing.T) {
	h, _ := shop(t)
	expect(t, h, "POST", "/levels/TEA/receive", `{"quantity":8}`, 201, "")
	expect(t, h, "POST", "/orders", `{"customer":"Ada","lines":[{"sku":"TEA","quantity":3}]}`, 201, `"id":"O0001"`)
	expect(t, h, "GET", "/levels/TEA", "", 200, `"available":5`)
	expect(t, h, "GET", "/reports/low-stock", "", 200, `"sku":"TEA"`)
	expect(t, h, "POST", "/orders", `{"customer":"Ada","lines":[{"sku":"TEA","quantity":6}]}`, 409, "not enough TEA")
	expect(t, h, "POST", "/orders/O0001/fulfil", "", 201, `"status":"fulfilled"`)
	expect(t, h, "POST", "/orders/O0001/cancel", "", 409, "not open")
	expect(t, h, "POST", "/orders/O0007/cancel", "", 404, "unknown order")
	expect(t, h, "GET", "/reports/value", "", 200, `{"units":5,"totalCents":2250}`)
}
