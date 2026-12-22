// Package report answers questions about the stock without changing it.
package report

import (
	"stockroom/internal/catalog"
	"stockroom/internal/stock"
)

// LowStockRow is a product that should be ordered again.
type LowStockRow struct {
	SKU       string `json:"sku"`
	Name      string `json:"name"`
	Available int    `json:"available"`
	ReorderAt int    `json:"reorderAt"`
}

// LowStock lists the products whose available quantity is at or below their reorder level, ordered by SKU.
func LowStock(c *catalog.Catalog, l *stock.Ledger) []LowStockRow {
	rows := []LowStockRow{}
	for _, product := range c.List() {
		if available := l.Level(product.SKU).Available(); available <= product.ReorderAt {
			rows = append(rows, LowStockRow{product.SKU, product.Name, available, product.ReorderAt})
		}
	}
	return rows
}
