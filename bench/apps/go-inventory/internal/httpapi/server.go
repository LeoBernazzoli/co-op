// Package httpapi serves the shop as JSON.
package httpapi

import (
	"net/http"
	"sync"
	"time"

	"stockroom/internal/snapshot"
)

// Server answers requests on one state. A lock around each request keeps the ledger to one user at a time.
type Server struct {
	mu    sync.Mutex
	state *snapshot.State
	now   func() time.Time
	// save is called after every change.
	save func() error
}

// New returns the API as a handler.
func New(state *snapshot.State, now func() time.Time, save func() error) http.Handler {
	s := &Server{state: state, now: now, save: save}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /levels", s.read(s.listLevels))
	mux.HandleFunc("GET /levels/{sku}", s.read(s.getLevel))
	mux.HandleFunc("GET /levels/{sku}/movements", s.read(s.listMovements))
	mux.HandleFunc("POST /levels/{sku}/receive", s.write(s.receive))
	mux.HandleFunc("GET /orders", s.read(s.listOrders))
	mux.HandleFunc("POST /orders", s.write(s.placeOrder))
	mux.HandleFunc("POST /orders/{id}/fulfil", s.write(s.fulfilOrder))
	mux.HandleFunc("POST /orders/{id}/cancel", s.write(s.cancelOrder))
	mux.HandleFunc("GET /reports/low-stock", s.read(s.lowStock))
	mux.HandleFunc("GET /reports/value", s.read(s.stockValue))
	return mux
}

// endpoint returns what to answer with; the status of an error comes from its type.
type endpoint func(r *http.Request) (any, error)

func (s *Server) read(answer endpoint) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		defer s.mu.Unlock()
		body, err := answer(r)
		respond(w, http.StatusOK, body, err)
	}
}

func (s *Server) write(answer endpoint) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		defer s.mu.Unlock()
		body, err := answer(r)
		if err == nil {
			err = s.save()
		}
		respond(w, http.StatusCreated, body, err)
	}
}
