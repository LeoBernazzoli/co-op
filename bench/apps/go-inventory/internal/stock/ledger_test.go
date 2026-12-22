package stock

import (
	"errors"
	"reflect"
	"testing"
	"time"
)

var noon = time.Date(2026, 3, 20, 12, 0, 0, 0, time.UTC)

func filled(t *testing.T) *Ledger {
	t.Helper()
	l := NewLedger()
	if err := l.Receive("TEA", 10, noon); err != nil {
		t.Fatal(err)
	}
	return l
}

func TestReceiveAddsToTheShelf(t *testing.T) {
	l := filled(t)
	if err := l.Receive("TEA", 5, noon); err != nil {
		t.Fatal(err)
	}
	if got := l.Level("TEA"); got.OnHand != 15 || got.Available() != 15 {
		t.Errorf("level = %+v", got)
	}
}

func TestReserveKeepsTheStockOnTheShelf(t *testing.T) {
	l := filled(t)
	if err := l.Reserve("TEA", 4, noon); err != nil {
		t.Fatal(err)
	}
	if got := l.Level("TEA"); got.OnHand != 10 || got.Reserved != 4 || got.Available() != 6 {
		t.Errorf("level = %+v", got)
	}
}

func TestReserveRefusesMoreThanIsAvailable(t *testing.T) {
	l := filled(t)
	if err := l.Reserve("TEA", 7, noon); err != nil {
		t.Fatal(err)
	}
	var shortage *ShortageError
	if err := l.Reserve("TEA", 4, noon); !errors.As(err, &shortage) || shortage.Available != 3 {
		t.Errorf("error = %v, want a shortage with 3 available", err)
	}
	if err := l.Reserve("RUM", 1, noon); !errors.As(err, &shortage) || shortage.Available != 0 {
		t.Errorf("error = %v, want a shortage with 0 available", err)
	}
}

func TestReleaseAndShip(t *testing.T) {
	l := filled(t)
	if err := errors.Join(l.Reserve("TEA", 6, noon), l.Release("TEA", 2, noon), l.Ship("TEA", 4, noon)); err != nil {
		t.Fatal(err)
	}
	if got := l.Level("TEA"); got.OnHand != 6 || got.Reserved != 0 {
		t.Errorf("level = %+v", got)
	}
	if err := l.Ship("TEA", 1, noon); err == nil {
		t.Error("shipped stock that was not reserved")
	}
}

func TestQuantitiesArePositive(t *testing.T) {
	l := filled(t)
	for _, move := range []func(string, int, time.Time) error{l.Reserve, l.Release, l.Ship} {
		if err := move("TEA", 0, noon); !errors.Is(err, ErrQuantity) {
			t.Errorf("error = %v, want ErrQuantity", err)
		}
	}
	if err := l.Receive("TEA", -1, noon); !errors.Is(err, ErrQuantity) {
		t.Errorf("error = %v, want ErrQuantity", err)
	}
}

func TestMovementsTellTheStory(t *testing.T) {
	l := filled(t)
	if err := errors.Join(l.Receive("CUP", 3, noon), l.Reserve("TEA", 2, noon), l.Ship("TEA", 2, noon)); err != nil {
		t.Fatal(err)
	}
	var kinds []Kind
	for _, m := range l.Movements("TEA") {
		kinds = append(kinds, m.Kind)
	}
	if want := []Kind{Received, Reserved, Shipped}; !reflect.DeepEqual(kinds, want) {
		t.Errorf("kinds = %v, want %v", kinds, want)
	}
	if n := len(l.Movements("")); n != 4 {
		t.Errorf("%d movements in all, want 4", n)
	}
}

func TestRestoreGivesTheSameLedger(t *testing.T) {
	l := filled(t)
	if err := l.Reserve("TEA", 2, noon); err != nil {
		t.Fatal(err)
	}
	again := Restore(l.Levels(), l.Movements(""))
	if !reflect.DeepEqual(again, l) {
		t.Errorf("restored %+v, want %+v", again, l)
	}
}
