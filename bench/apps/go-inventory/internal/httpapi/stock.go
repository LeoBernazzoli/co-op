package httpapi

import (
	"net/http"

	"stockroom/internal/report"
	"stockroom/internal/stock"
)

type levelJSON struct {
	SKU       string `json:"sku"`
	OnHand    int    `json:"onHand"`
	Reserved  int    `json:"reserved"`
	Available int    `json:"available"`
}

func toLevelJSON(l stock.Level) levelJSON {
	return levelJSON{SKU: l.SKU, OnHand: l.OnHand, Reserved: l.Reserved, Available: l.Available()}
}

func (s *Server) listLevels(*http.Request) (any, error) {
	levels := []levelJSON{}
	for _, level := range s.state.Ledger.Levels() {
		levels = append(levels, toLevelJSON(level))
	}
	return levels, nil
}

func (s *Server) getLevel(r *http.Request) (any, error) {
	product, err := s.state.Catalog.Get(r.PathValue("sku"))
	if err != nil {
		return nil, err
	}
	return toLevelJSON(s.state.Ledger.Level(product.SKU)), nil
}

func (s *Server) listMovements(r *http.Request) (any, error) {
	product, err := s.state.Catalog.Get(r.PathValue("sku"))
	if err != nil {
		return nil, err
	}
	return s.state.Ledger.Movements(product.SKU), nil
}

func (s *Server) receive(r *http.Request) (any, error) {
	product, err := s.state.Catalog.Get(r.PathValue("sku"))
	if err != nil {
		return nil, err
	}
	var body struct {
		Quantity int `json:"quantity"`
	}
	if err := decode(r, &body); err != nil {
		return nil, err
	}
	if err := s.state.Ledger.Receive(product.SKU, body.Quantity, s.now()); err != nil {
		return nil, err
	}
	return toLevelJSON(s.state.Ledger.Level(product.SKU)), nil
}

func (s *Server) lowStock(*http.Request) (any, error) {
	return report.LowStock(s.state.Catalog, s.state.Ledger), nil
}

func (s *Server) stockValue(*http.Request) (any, error) {
	return report.StockValue(s.state.Catalog, s.state.Ledger)
}
