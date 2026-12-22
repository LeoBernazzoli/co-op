// Package snapshot keeps the whole state in one JSON file.
package snapshot

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"

	"stockroom/internal/catalog"
	"stockroom/internal/orders"
	"stockroom/internal/stock"
)

// State is everything the shop knows, wired together.
type State struct {
	Catalog *catalog.Catalog
	Ledger  *stock.Ledger
	Orders  *orders.Service
}

type file struct {
	Products  []catalog.Product `json:"products"`
	Levels    []stock.Level     `json:"levels"`
	Movements []stock.Movement  `json:"movements"`
	Orders    []orders.Order    `json:"orders"`
}

// Load reads the state from a file. A file that does not exist is an empty shop.
func Load(path string) (*State, error) {
	var saved file
	content, err := os.ReadFile(path)
	switch {
	case errors.Is(err, fs.ErrNotExist):
	case err != nil:
		return nil, err
	default:
		if err := json.Unmarshal(content, &saved); err != nil {
			return nil, fmt.Errorf("%s: %w", path, err)
		}
	}
	products, err := catalog.New(saved.Products...)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	ledger := stock.Restore(saved.Levels, saved.Movements)
	return &State{Catalog: products, Ledger: ledger, Orders: orders.NewService(products, ledger, saved.Orders...)}, nil
}

// Save writes the state next to the file and then moves it over it, so that a crash leaves the old one whole.
func Save(path string, s *State) error {
	content, err := json.MarshalIndent(file{
		Products:  s.Catalog.List(),
		Levels:    s.Ledger.Levels(),
		Movements: s.Ledger.Movements(""),
		Orders:    s.Orders.List(),
	}, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(path+".tmp", content, 0o600); err != nil {
		return err
	}
	return os.Rename(path+".tmp", path)
}
