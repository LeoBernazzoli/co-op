package orders

import (
	"errors"
	"fmt"
	"slices"
	"time"

	"stockroom/internal/catalog"
	"stockroom/internal/stock"
)

var (
	// ErrUnknownOrder is returned for an id that no order has.
	ErrUnknownOrder = errors.New("unknown order")
	// ErrNotOpen is returned when an order was already fulfilled or cancelled.
	ErrNotOpen = errors.New("the order is not open")
	// ErrEmpty is returned for an order without a customer or without lines.
	ErrEmpty = errors.New("an order needs a customer and at least one line")
)

// Request is one product a customer asks for.
type Request struct {
	SKU      string `json:"sku"`
	Quantity int    `json:"quantity"`
}

// Service places, fulfils and cancels orders against a ledger.
type Service struct {
	catalog *catalog.Catalog
	ledger  *stock.Ledger
	orders  []*Order
}

// NewService returns a service that already knows the given orders.
func NewService(c *catalog.Catalog, l *stock.Ledger, orders ...Order) *Service {
	s := &Service{catalog: c, ledger: l}
	for _, order := range orders {
		s.orders = append(s.orders, &order)
	}
	return s
}

// Place reserves every line, or none: when one is short, what was already reserved is released.
func (s *Service) Place(customer string, requests []Request, at time.Time) (Order, error) {
	if customer == "" || len(requests) == 0 {
		return Order{}, ErrEmpty
	}
	order := Order{ID: fmt.Sprintf("O%04d", len(s.orders)+1), Customer: customer, Status: Open, PlacedAt: at}
	for _, request := range requests {
		product, err := s.catalog.Get(request.SKU)
		if err == nil {
			err = s.ledger.Reserve(request.SKU, request.Quantity, at)
		}
		if err != nil {
			return Order{}, errors.Join(err, s.release(order.Lines, at))
		}
		order.Lines = append(order.Lines, Line{SKU: request.SKU, Quantity: request.Quantity, PriceCents: product.PriceCents})
	}
	s.orders = append(s.orders, &order)
	return order, nil
}

// Fulfil ships an open order.
func (s *Service) Fulfil(id string, at time.Time) (Order, error) {
	order, err := s.open(id)
	if err != nil {
		return Order{}, err
	}
	for _, line := range order.Lines {
		if err := s.ledger.Ship(line.SKU, line.Quantity, at); err != nil {
			return Order{}, fmt.Errorf("order %s: %w", id, err)
		}
	}
	order.Status = Fulfilled
	return *order, nil
}

// Cancel gives the stock of an open order back.
func (s *Service) Cancel(id string, at time.Time) (Order, error) {
	order, err := s.open(id)
	if err != nil {
		return Order{}, err
	}
	if err := s.release(order.Lines, at); err != nil {
		return Order{}, fmt.Errorf("order %s: %w", id, err)
	}
	order.Status = Cancelled
	return *order, nil
}

// List returns every order, the oldest first.
func (s *Service) List() []Order {
	list := []Order{}
	for _, order := range s.orders {
		list = append(list, *order)
	}
	return list
}

func (s *Service) open(id string) (*Order, error) {
	i := slices.IndexFunc(s.orders, func(o *Order) bool { return o.ID == id })
	if i < 0 {
		return nil, fmt.Errorf("%w: %s", ErrUnknownOrder, id)
	}
	if s.orders[i].Status != Open {
		return nil, fmt.Errorf("%w: %s is %s", ErrNotOpen, id, s.orders[i].Status)
	}
	return s.orders[i], nil
}

func (s *Service) release(lines []Line, at time.Time) error {
	var errs []error
	for _, line := range lines {
		errs = append(errs, s.ledger.Release(line.SKU, line.Quantity, at))
	}
	return errors.Join(errs...)
}
