package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"

	"stockroom/internal/catalog"
	"stockroom/internal/orders"
	"stockroom/internal/stock"
)

var errBadRequest = errors.New("bad request")

func decode(r *http.Request, into any) error {
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(into); err != nil {
		return fmt.Errorf("%w: %v", errBadRequest, err)
	}
	return nil
}

func respond(w http.ResponseWriter, status int, body any, err error) {
	if err != nil {
		status = statusOf(err)
		body = map[string]string{"error": err.Error()}
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(body); err != nil {
		log.Printf("could not write an answer: %v", err)
	}
}

func statusOf(err error) int {
	var shortage *stock.ShortageError
	switch {
	case errors.Is(err, catalog.ErrUnknownProduct), errors.Is(err, orders.ErrUnknownOrder):
		return http.StatusNotFound
	case errors.As(err, &shortage), errors.Is(err, orders.ErrNotOpen):
		return http.StatusConflict
	case errors.Is(err, errBadRequest), errors.Is(err, stock.ErrQuantity), errors.Is(err, orders.ErrEmpty):
		return http.StatusBadRequest
	}
	return http.StatusInternalServerError
}
