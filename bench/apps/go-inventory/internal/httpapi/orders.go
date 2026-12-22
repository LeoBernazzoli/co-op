package httpapi

import (
	"net/http"

	"stockroom/internal/orders"
)

func (s *Server) listOrders(*http.Request) (any, error) {
	return s.state.Orders.List(), nil
}

func (s *Server) placeOrder(r *http.Request) (any, error) {
	var body struct {
		Customer string           `json:"customer"`
		Lines    []orders.Request `json:"lines"`
	}
	if err := decode(r, &body); err != nil {
		return nil, err
	}
	return s.state.Orders.Place(body.Customer, body.Lines, s.now())
}

func (s *Server) fulfilOrder(r *http.Request) (any, error) {
	return s.state.Orders.Fulfil(r.PathValue("id"), s.now())
}

func (s *Server) cancelOrder(r *http.Request) (any, error) {
	return s.state.Orders.Cancel(r.PathValue("id"), s.now())
}
