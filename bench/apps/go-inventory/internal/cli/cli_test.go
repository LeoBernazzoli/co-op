package cli

import (
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type shop struct {
	t    *testing.T
	file string
}

func (s shop) run(args ...string) (string, error) {
	s.t.Helper()
	var out strings.Builder
	err := Run(append([]string{"-file", s.file}, args...), &out, func() time.Time { return time.Date(2026, 3, 20, 12, 0, 0, 0, time.UTC) })
	return out.String(), err
}

func (s shop) want(output string, args ...string) {
	s.t.Helper()
	if got, err := s.run(args...); err != nil || got != output {
		s.t.Errorf("%v = %q, %v, want %q", args, got, err, output)
	}
}

func TestADayAtTheShop(t *testing.T) {
	s := shop{t, filepath.Join(t.TempDir(), "shop.json")}
	s.want("", "add", "TEA", "Green tea", "450", "5")
	s.want("TEA: 8 on hand\n", "receive", "TEA", "8")
	s.want("O0001: 13.50\n", "order", "Ada", "TEA=3")
	s.want("TEA             8 on hand    3 reserved    5 available\n", "levels")
	s.want("TEA          Green tea: 5 available, reorder at 5\n", "low")
	s.want("O0001: fulfilled\n", "fulfil", "O0001")
	s.want("TEA             5 on hand    0 reserved    5 available\n", "levels")
}

func TestSeed(t *testing.T) {
	s := shop{t, filepath.Join(t.TempDir(), "shop.json")}
	s.want("", "seed")
	s.want("POT-IRON     Iron teapot: 2 available, reorder at 2\nTEA-BLACK    Black tea 100 g: 9 available, reorder at 10\n", "low")
}

func TestErrors(t *testing.T) {
	s := shop{t, filepath.Join(t.TempDir(), "shop.json")}
	for _, args := range [][]string{{}, {"dance"}, {"receive", "TEA"}, {"receive", "TEA", "1"}, {"order", "Ada", "TEA"}, {"add", "TEA", "Tea", "x", "1"}} {
		if _, err := s.run(args...); err == nil {
			t.Errorf("%v: no error", args)
		}
	}
}
