package snapshot

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"stockroom/internal/seed"
)

func TestSaveAndLoad(t *testing.T) {
	path := filepath.Join(t.TempDir(), "shop.json")
	state, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := seed.Fill(state.Catalog, state.Ledger, state.Orders, time.Date(2026, 3, 20, 12, 0, 0, 0, time.UTC)); err != nil {
		t.Fatal(err)
	}
	if err := Save(path, state); err != nil {
		t.Fatal(err)
	}
	again, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(again.Ledger, state.Ledger) || !reflect.DeepEqual(again.Orders.List(), state.Orders.List()) {
		t.Error("the state changed on its way through the file")
	}
}

func TestLoadRefusesABrokenFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "shop.json")
	if err := os.WriteFile(path, []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(path); err == nil {
		t.Error("a broken file was accepted")
	}
}
