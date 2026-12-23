// The five tasks of this scenario as edits a script can make, for bench/five-people.mjs: ../five-people/edits.mjs says how.
import { insert, move, only, swap } from '../five-people/edits.mjs';

const [OLD, NEW] = ['internal/report', 'internal/reports'];
const [CLI, CLI_STOCK, CLI_ORDERS, CLI_TEST] = ['cli', 'stock', 'orders', 'cli_test'].map((name) => `internal/cli/${name}.go`);
const [SERVER, HTTP_STOCK, SERVER_TEST] = ['server', 'stock', 'server_test'].map((name) => `internal/httpapi/${name}.go`);
const PRODUCT = 'internal/catalog/product.go';
const isGo = (path) => path.endsWith('.go');

// What a teammate did, when it is in this checkout.
const reports = (w) => (w.has(`${NEW}/lowstock.go`) ? NEW : OLD);
const pkg = (w) => reports(w).split('/')[1];
const hasSupplier = (w) => /Supplier/.test(w.read(`${reports(w)}/lowstock.go`) ?? '');
const hasReserved = (w) => /ReservedCents/.test(w.read(`${reports(w)}/value.go`) ?? '');

/** A file of the reports, wherever they live. */
const inReports = (name, change, places = 1) => ({ files: (w) => [`${reports(w)}/${name}.go`], change, places });
const newName = (text) => text.replace(/^package report$/m, 'package reports').replace('// Package report answers', '// Package reports answers');
/** Everyone who calls the reports, by their new name. */
const callers = {
  files: (w) => (reports(w) === NEW ? w.paths().filter((path) => isGo(path) && !path.startsWith(`${NEW}/`) && !path.startsWith(`${OLD}/`)) : []),
  change: (text) => text.replace('"stockroom/internal/report"', '"stockroom/internal/reports"').replace(/\breport\.([A-Z])/g, 'reports.$1'),
};
/** What everybody does once the reports have moved in their checkout: nothing of theirs stays behind. */
const follow = [callers, { files: (w) => (reports(w) === NEW ? w.paths().filter((path) => path.startsWith(`${OLD}/`)) : []), change: () => null }];

/** Where people add a command, a line of the usage, a route and a test. */
const CASES = ['<\tcase "serve":\n', '<\tcase "low":\n', '<\tcase "levels":\n'];
const USAGE = ['  low                                      what to order again\n', '  cancel <order>                           cancel an order\n', '  levels                                   what there is of each product\n'];
const ROUTES = ['\tmux.HandleFunc("GET /reports/value", s.read(s.stockValue))\n', '<\tmux.HandleFunc("GET /reports/low-stock"'];
const CLI_TESTS = ['<func TestErrors(', '<func TestSeed(', '<func TestADayAtTheShop('];

// ---- a: the package of the reports gets another name, and a list of what is in it --------------------------------

const a = [
  move('git mv internal/report internal/reports && sed -i "s/^package report$/package reports/" internal/reports/*.go', (path) => path.startsWith(`${OLD}/`), (path) => path.replace(OLD, NEW), newName),
  { ...callers, command: "sed -i -E 's#internal/report\"#internal/reports\"#; s/\\breport\\.([A-Z])/reports.\\1/g' internal/cli/*.go internal/httpapi/*.go" },
  only('README.md', (text) => swap(text, ['internal/report/     low stock', 'internal/reports/    low stock'])),
  only(`${NEW}/names.go`, () => 'package reports\n\n// Names lists the reports the API serves, under /reports/.\nfunc Names() []string {\n\treturn []string{"low-stock", "value"}\n}\n'),
  only(HTTP_STOCK, (text) => insert(text, 'reports.Names()', '\nfunc (s *Server) listReports(*http.Request) (any, error) {\n\treturn reports.Names(), nil\n}\n', ['\treturn reports.StockValue(s.state.Catalog, s.state.Ledger)\n}\n'])),
  only(SERVER, (text, w) => insert(text, 's.listReports', '\tmux.HandleFunc("GET /reports", s.read(s.listReports))\n', ['<\tmux.HandleFunc("GET /reports/low-stock"', '<\tmux.HandleFunc("GET /orders"'], w.place), 2),
  only('internal/httpapi/reports_test.go', () => 'package httpapi\n\nimport "testing"\n\nfunc TestTheReportsAreListed(t *testing.T) {\n\th, _ := shop(t)\n\texpect(t, h, "GET", "/reports", "", 200, `"low-stock"`)\n\texpect(t, h, "GET", "/reports/low-stock", "", 200, `"sku":"TEA"`)\n}\n'),
];

// ---- b: a row of the low stock says who to call, and a product nobody orders again is not one --------------------

const SUPPLIER_TEST = `package cli

import (
	"path/filepath"
	"testing"
)

func TestLowSaysWhoToCall(t *testing.T) {
	s := shop{t, filepath.Join(t.TempDir(), "shop.json")}
	s.want("", "add", "TEA", "Green tea", "450", "5", "Leaf & Co")
	s.want("", "add", "BOOK", "Tea book", "1500", "0")
	s.want("TEA          Green tea: 0 available, reorder at 5, from Leaf & Co\\n", "low")
}
`;
const b = [
  only(PRODUCT, (text) => insert(text, 'Supplier ', '\t// Supplier is who to order it from, when it is known.\n\tSupplier string `json:"supplier,omitempty"`\n', ['\tReorderAt int `json:"reorderAt"`\n'])),
  inReports('lowstock', (text) => insert(text, 'Supplier ', '\tSupplier  string `json:"supplier"`\n', ['\tReorderAt int    `json:"reorderAt"`\n'])),
  inReports('lowstock', (text) => swap(text, ['available, product.ReorderAt}', 'available, product.ReorderAt, product.Supplier}'])),
  inReports('lowstock', (text) => swap(text, ['.Available(); available <= product.ReorderAt {', '.Available(); product.ReorderAt > 0 && available <= product.ReorderAt {'])),
  inReports('lowstock', (text) => swap(text, ['is at or below their reorder level, ordered by SKU.', 'is at or below their reorder level, ordered by SKU.\n// One without a reorder level is not ordered again.'])),
  inReports('report_test', (text) => swap(text, ['{{"POT", "Teapot", 0, 0}, {"TEA", "Green tea", 5, 5}}', '{{"TEA", "Green tea", 5, 5, ""}}'])),
  only('internal/seed/seed.go', (text) => ['TEA-GREEN:Leaf & Co', 'TEA-BLACK:Leaf & Co', 'POT-IRON:Kaji'].reduce((now, pair) => {
    const [sku, supplier] = pair.split(':');
    return now.replace(new RegExp(`(SKU: "${sku}".*ReorderAt: \\d+)\\}`), `$1, Supplier: "${supplier}"}`);
  }, text)),
  only(CLI_STOCK, (text) => insert(text, 'row.Supplier', '\t\tfrom := ""\n\t\tif row.Supplier != "" {\n\t\t\tfrom = ", from " + row.Supplier\n\t\t}\n', ['<\t\tfmt.Fprintf(out, "%-12s %s: %d available, reorder at %d'])),
  only(CLI_STOCK, (text) => swap(text, ['reorder at %d\\n", row.SKU, row.Name, row.Available, row.ReorderAt)', 'reorder at %d%s\\n", row.SKU, row.Name, row.Available, row.ReorderAt, from)'])),
  only(CLI, (text) => swap(text, ['  add <sku> <name> <cents> <reorder at>    add a product\n', '  add <sku> <name> <cents> <reorder at> [<supplier>]\n                                           add a product\n'])),
  only(CLI, (text) => swap(text, ['\tif len(args) != 4 {\n\t\treturn errUsage\n\t}\n', '\tif len(args) == 4 {\n\t\targs = append(args, "")\n\t}\n\tif len(args) != 5 {\n\t\treturn errUsage\n\t}\n'])),
  only(CLI, (text) => swap(text, ['PriceCents: price, ReorderAt: reorderAt}', 'PriceCents: price, ReorderAt: reorderAt, Supplier: args[4]}'])),
  only(CLI_TEST, (text) => swap(text, ['reorder at 2\\nTEA-BLACK    Black tea 100 g: 9 available, reorder at 10\\n', 'reorder at 2, from Kaji\\nTEA-BLACK    Black tea 100 g: 9 available, reorder at 10, from Leaf & Co\\n'])),
  only('internal/cli/supplier_test.go', () => SUPPLIER_TEST),
  ...follow,
];

// ---- c and d: a new command each, and both print an amount -------------------------------------------------------

/** The same helper in two files of one package. Whoever sees the other's uses it, and has none. */
const helper = (path, mine, anchor) => only(path, (text, w) => (w.paths().some((other) => other !== path && /^internal\/cli\/\w+\.go$/.test(other) && /^func cents\(/m.test(w.read(other))) ? text.replace(mine, '') : insert(text, 'func cents(', mine, [anchor])));

const REORDER = (w) => `package ${pkg(w)}

import "stockroom/internal/catalog"

// ReorderRow is how much of a product to order, and what that would sell for.
type ReorderRow struct {
	SKU        string \`json:"sku"\`
	Quantity   int    \`json:"quantity"\`
	ValueCents int    \`json:"valueCents"\`
}

// Reorder fills every product that is low up to twice its reorder level.
func Reorder(c *catalog.Catalog, low []LowStockRow) ([]ReorderRow, error) {
	rows := []ReorderRow{}
	for _, row := range low {
		product, err := c.Get(row.SKU)
		if err != nil {
			return nil, err
		}
		if quantity := 2*row.ReorderAt - row.Available; quantity > 0 {
			rows = append(rows, ReorderRow{row.SKU, quantity, quantity * product.PriceCents})
		}
	}
	return rows, nil
}
`;
const REORDER_TEST = (w) => `package ${pkg(w)}

import (
	"reflect"
	"testing"
)

func TestReorderFillsUpToTwiceTheLevel(t *testing.T) {
	c, _ := shop(t)
	got, err := Reorder(c, []LowStockRow{{"CUP", "Cup", 3, 1${hasSupplier(w) ? ', ""' : ''}}, {"TEA", "Green tea", 4, 5${hasSupplier(w) ? ', ""' : ''}}})
	if want := []ReorderRow{{"TEA", 6, 2700}}; err != nil || !reflect.DeepEqual(got, want) {
		t.Errorf("Reorder = %+v, %v, want %+v", got, err, want)
	}
}
`;
const c = [
  inReports('reorder', (text, w) => REORDER(w)),
  helper(CLI_STOCK, '\n// cents prints an amount of money.\nfunc cents(amount int) string {\n\treturn fmt.Sprintf("%d.%02d", amount/100, amount%100)\n}\n', '<\nfunc levels('),
  only(CLI_STOCK, (text, w) => insert(text, 'func reorder(', `\nfunc reorder(state *snapshot.State, out io.Writer) error {\n\trows, err := ${pkg(w)}.Reorder(state.Catalog, ${pkg(w)}.LowStock(state.Catalog, state.Ledger))\n\tif err != nil {\n\t\treturn err\n\t}\n\tfor _, row := range rows {\n\t\tfmt.Fprintf(out, "%-12s %4d %10s\\n", row.SKU, row.Quantity, cents(row.ValueCents))\n\t}\n\treturn nil\n}\n`, ['<\nfunc low(', '<\nfunc receive('], w.place), 2),
  only(CLI, (text, w) => insert(text, 'case "reorder":', '\tcase "reorder":\n\t\treturn reorder(state, out)\n', CASES, w.place), 3),
  only(CLI, (text, w) => insert(text, '  reorder  ', '  reorder                                  how much to order of it\n', USAGE, w.place), 3),
  only(HTTP_STOCK, (text, w) => insert(text, ') reorder(', `\nfunc (s *Server) reorder(*http.Request) (any, error) {\n\treturn ${pkg(w)}.Reorder(s.state.Catalog, ${pkg(w)}.LowStock(s.state.Catalog, s.state.Ledger))\n}\n`, ['<\nfunc (s *Server) stockValue('])),
  only(SERVER, (text, w) => insert(text, 's.reorder)', '\tmux.HandleFunc("GET /reports/reorder", s.read(s.reorder))\n', ROUTES, w.place), 2),
  only(CLI_TEST, (text, w) => insert(text, 'func TestReorder(', 'func TestReorder(t *testing.T) {\n\ts := shop{t, filepath.Join(t.TempDir(), "shop.json")}\n\ts.want("", "seed")\n\ts.want("POT-IRON        2     108.00\\nTEA-BLACK      11      46.20\\n", "reorder")\n}\n\n', CLI_TESTS, w.place), 3),
  inReports('reorder_test', (text, w) => REORDER_TEST(w)),
  ...follow,
];

const VALUE_TEST = `package cli

import (
	"path/filepath"
	"testing"
)

func TestValueAndOrders(t *testing.T) {
	s := shop{t, filepath.Join(t.TempDir(), "shop.json")}
	s.want("", "seed")
	s.want("66 units, 464.40, of which 12.60 reserved\\n", "value")
	s.want("O0001 Ada Moreau 36.00 fulfilled\\nO0002 Tomas Lind 12.60 open\\n", "orders")
}
`;
const d = [
  inReports('value', (text) => swap(text, ['\tUnits      int `json:"units"`\n\tTotalCents int `json:"totalCents"`\n', '\tUnits      int `json:"units"`\n\tTotalCents int `json:"totalCents"`\n\t// ReservedCents is the part of it that is promised to orders.\n\tReservedCents int `json:"reservedCents"`\n'])),
  inReports('value', (text) => insert(text, 'value.ReservedCents', '\t\tvalue.ReservedCents += level.Reserved * product.PriceCents\n', ['\t\tvalue.TotalCents += level.OnHand * product.PriceCents\n'])),
  helper(CLI, '\nfunc cents(n int) string {\n\treturn fmt.Sprintf("%d.%02d", n/100, n%100)\n}\n', '\t\treturn 0, fmt.Errorf("%q is not a whole number", text)\n\t}\n\treturn n, nil\n}\n'),
  only(CLI_ORDERS, (text) => swap(text, ['"%s: %d.%02d\\n", order.ID, order.TotalCents()/100, order.TotalCents()%100)', '"%s: %s\\n", order.ID, cents(order.TotalCents()))'])),
  only(CLI_ORDERS, (text) => insert(text, 'func listOrders(', '\nfunc listOrders(state *snapshot.State, out io.Writer) error {\n\tfor _, order := range state.Orders.List() {\n\t\tfmt.Fprintf(out, "%s %s %s %s\\n", order.ID, order.Customer, cents(order.TotalCents()), order.Status)\n\t}\n\treturn nil\n}\n', ['<\nfunc closeOrder('])),
  only(CLI_STOCK, (text, w) => insert(text, 'func value(', `\nfunc value(state *snapshot.State, out io.Writer) error {\n\ttotal, err := ${pkg(w)}.StockValue(state.Catalog, state.Ledger)\n\tif err != nil {\n\t\treturn err\n\t}\n\tfmt.Fprintf(out, "%d units, %s, of which %s reserved\\n", total.Units, cents(total.TotalCents), cents(total.ReservedCents))\n\treturn nil\n}\n`, ['<\nfunc low(', '<\nfunc levels('], w.place), 2),
  only(CLI, (text, w) => insert(text, 'case "value":', '\tcase "value":\n\t\treturn value(state, out)\n\tcase "orders":\n\t\treturn listOrders(state, out)\n', CASES, w.place), 3),
  only(CLI, (text, w) => insert(text, '  value  ', '  value                                    what the stock would sell for\n  orders                                   every order, the oldest first\n', USAGE, w.place), 3),
  inReports('report_test', (text) => swap(text, ['TotalCents: 6300}', 'TotalCents: 6300, ReservedCents: 2250}'])),
  only(SERVER_TEST, (text) => swap(text, ['"totalCents":2250}', '"totalCents":2250,"reservedCents":0}'])),
  only('internal/cli/value_test.go', () => VALUE_TEST),
  ...follow,
];

// ---- e: one shop for the tests of two packages, and tests for what the reports do today --------------------------

const SHOPTEST = `// Package shoptest has the shelf that tests start from.
package shoptest

import (
	"testing"
	"time"

	"stockroom/internal/catalog"
	"stockroom/internal/stock"
)

// Noon is the time in tests.
var Noon = time.Date(2026, 3, 20, 12, 0, 0, 0, time.UTC)

// Shelf returns a catalog with these products and an empty ledger.
func Shelf(t *testing.T, products ...catalog.Product) (*catalog.Catalog, *stock.Ledger) {
	t.Helper()
	c, err := catalog.New(products...)
	if err != nil {
		t.Fatal(err)
	}
	return c, stock.NewLedger()
}
`;
/** A test file that starts from the shared shelf: each step an edit of its own. */
const fromShelf = [
  (text) => insert(text, 'internal/shoptest"', '\t"stockroom/internal/shoptest"\n', ['<\t"stockroom/internal/stock"\n']),
  (text) => text.replace('\t"time"\n', ''),
  (text) => text.replace('\nvar noon = time.Date(2026, 3, 20, 12, 0, 0, 0, time.UTC)\n', ''),
  (text) => text.replace(/(?<!var )\bnoon\b/g, 'shoptest.Noon'),
  (text) => text.replace(/c, err := catalog\.New\( ?/, 'c, l := shoptest.Shelf(t, ').replace('Shelf(t, \n', 'Shelf(t,\n'),
  (text) => text.replace('\tif err != nil {\n\t\tt.Fatal(err)\n\t}\n\tl := stock.NewLedger()\n', ''),
];
const EDGE_TEST = (w) => `package ${pkg(w)}

import (
	"errors"
	"testing"

	"stockroom/internal/catalog"
	"stockroom/internal/shoptest"
)

var book = catalog.Product{SKU: "BOOK", Name: "Tea book", PriceCents: 1500}

func TestLowStockOfAProductWithoutAReorderLevel(t *testing.T) {
	if got := LowStock(shoptest.Shelf(t, book)); len(got) != ${hasSupplier(w) ? 0 : 1} {
		t.Errorf("LowStock = %+v", got)
	}
}

func TestStockValueOfWhatIsPromised(t *testing.T) {
	c, l := shoptest.Shelf(t, book)
	if err := errors.Join(l.Receive("BOOK", 3, shoptest.Noon), l.Reserve("BOOK", 2, shoptest.Noon)); err != nil {
		t.Fatal(err)
	}
	if got, err := StockValue(c, l); err != nil || got != (Value{Units: 3, TotalCents: 4500${hasReserved(w) ? ', ReservedCents: 3000' : ''}}) {
		t.Errorf("StockValue = %+v, %v", got, err)
	}
}
`;
const e = [
  only('internal/shoptest/shop.go', () => SHOPTEST),
  ...fromShelf.map((change) => inReports('report_test', change)),
  ...fromShelf.map((change) => only('internal/orders/service_test.go', change)),
  only('README.md', (text) => insert(text, 'internal/shoptest/', 'internal/shoptest/   what the tests of several packages start from\n', ['internal/seed/       sample data\n'])),
  inReports('edge_test', (text, w) => EDGE_TEST(w)),
  ...follow,
];

/** By developer: the goals, and the task's own test file, which must be on main and pass. */
export const TASKS = {
  'dev-a': { goals: a, tests: 'internal/httpapi/reports_test.go' },
  'dev-b': { goals: b, tests: 'internal/cli/supplier_test.go' },
  'dev-c': { goals: c, tests: [NEW, OLD].map((dir) => `${dir}/reorder_test.go`) },
  'dev-d': { goals: d, tests: 'internal/cli/value_test.go' },
  'dev-e': { goals: e, tests: [NEW, OLD].map((dir) => `${dir}/edge_test.go`) },
};
/** What anybody mends in a teammate's tests, with both sides in the checkout and nobody at work on them any more. */
export const REPAIR = [
  only(CLI_STOCK, (text, w) => (/^func cents\(/m.test(w.read(CLI)) ? text.replace(/\n\/\/ cents prints.*\nfunc cents\([^]*?\n\}\n/, '') : text)),
  inReports('reorder_test', (text, w) => text && REORDER_TEST(w)),
  inReports('edge_test', (text, w) => text && EDGE_TEST(w)),
];
/** The files that somebody moves or splits, and who. */
export const MOVED = { by: 'dev-a', files: (path) => path.startsWith(`${OLD}/`) };

/** The commands that test everything, or the package of one file. */
export const check = (file) => (file ? [['go', 'test', `./${file.slice(0, file.lastIndexOf('/'))}`]] : [['go', 'vet', './...'], ['go', 'test', './...']]);
