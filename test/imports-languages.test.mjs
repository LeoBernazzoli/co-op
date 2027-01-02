// Go, Java, C# and Rust: what one side uses, and the other removed or asks for, is named (#114, #140, #169).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitFor } from './helpers.mjs';
import { goSetup, shed } from './imports.mjs';

test('Go: names a teammate removed are named, those moved to another file of the package are not (#114)', async (t) => {
  const { bob, alice, put, sees, propose } = await goSetup(t);
  const his = {
    // `clean` and `Level.Free` move to another file, `Reserved` and `Ledger.Find` get a new name, `New` asks for more.
    'stock/ledger.go': shed['stock/ledger.go'].replace(/\nfunc clean.*\n/, '').replace('New(name string)', 'New(size int, name string)'),
    'stock/level.go': 'package stock\n\ntype Level struct {\n\tOnHand int\n\tHeld   int\n}\n',
    'stock/text.go': 'package stock\n\nfunc clean(s string) string { return s }\n\nfunc (l *Level) Free() int { return l.OnHand - l.Held }\n',
    'stock/find.go': null,
    'stock/lookup.go': shed['stock/find.go'].replace('Find', 'Lookup'),
    'stock/os_linux.go': 'package stock\n',
  };
  await put(bob, his);
  await sees(alice, his);
  // The names come once his graph is read, which can be after the files.
  const light = await waitFor(async () => (await alice.who()).peers.find((p) => p.user === 'bob').lights.find((l) => l.path === 'stock/level.go' && l.symbols));
  for (const name of ['Level.Held', 'Level.Reserved', 'Level.Free']) assert(light.symbols.includes(name), `the declarations that changed are named: ${light.symbols}`);

  assert.equal(await propose('stock/ok.go', 'package stock\n\nfunc ok(l *Level) (string, int, string) { return clean(root()), l.Free() + l.OnHand, (&Ledger{}).Name() }\n'), '', 'moved to another file, or there for one platform');
  assert.equal(await propose('ok.go', 'package main\n\nimport "example.com/shed/other/stock"\n\nfunc ok(l *stock.Level) int { return l.Reserved }\n'), '', 'a package of the same name');
  const inside = await propose('stock/sum.go', 'package stock\n\nfunc sum(l *Ledger) int { return l.Find("a").Reserved + l.Find("b").Free() }\n');
  assert.match(inside, /stock\/sum\.go/);
  assert.match(inside, /`Ledger\.Find`/, 'no import is needed to use it');
  assert.doesNotMatch(inside, /Free|OnHand/);
  const outside = await propose('report.go', 'package main\n\nimport "example.com/shed/stock"\n\nfunc report(l stock.Level) int {\n\tstock.New("a")\n\treturn l.Reserved + l.OnHand\n}\n');
  assert.match(outside, /`Level\.Reserved`/);
  assert.match(outside, /`New` without `size`/);
  assert.doesNotMatch(outside, /OnHand/);
});

test('Go: a parameter an interface method now asks for is named, also beside a file with new(3) (#217)', async (t) => {
  const files = {
    'go.mod': shed['go.mod'],
    'stock/store.go': 'package stock\n\ntype Store interface {\n\tFind(sku string) int\n\tDrop(string)\n\tAll(skus ...string) int\n}\n',
    'stock/level.go': 'package stock\n\ntype Level struct {\n\tOnHand   int\n\tReserved int\n}\n',
    'stock/limit.go': 'package stock\n\nvar Limit = new(3)\n',
  };
  const { bob, alice, put, sees, propose } = await goSetup(t, {}, files);
  const his = {
    'stock/store.go': files['stock/store.go'].replace('Find(sku', 'Find(limit int, sku').replace('Drop(string)', 'Drop(sku string)'),
    'stock/level.go': files['stock/level.go'].replace('Reserved', 'Held    '),
  };
  await put(bob, his);
  await sees(alice, his);
  assert.equal(await propose('stock/ok.go', 'package stock\n\nfunc ok(s Store, l *Level) int {\n\ts.Drop("a")\n\treturn s.Find(1, "a") + s.All() + l.OnHand + *Limit\n}\n'), '');
  const said = await propose('stock/use.go', 'package stock\n\nfunc use(s Store, l *Level) int { return s.Find("a") + l.Reserved }\n');
  assert.match(said, /`Store\.Find` without `limit`/);
  assert.match(said, /`Level\.Reserved`/);
});

test('Go: whoever finishes last is held while the two sides do not fit (#114)', async (t) => {
  const { alice, bob, put, sees } = await goSetup(t);
  const his = { 'report.go': 'package main\n\nimport "example.com/shed/stock"\n\nfunc report() int { return stock.New("a").Find("b").Reserved }\n', 'stock/new.go': 'package stock\n\nfunc shout(s string) string { return clean(s) }\n' };
  const hers = {
    'stock/level.go': shed['stock/level.go'].replaceAll('Reserved', 'Held'),
    'stock/ledger.go': shed['stock/ledger.go'].replace('clean', 'tidy'),
    'stock/find.go': shed['stock/find.go'].replace('clean', 'tidy'),
  };
  await put(bob, his, 90);
  await sees(alice, his, 80);
  await put(alice, hers);
  const held = (await alice.hook('Stop')).json;
  assert.equal(held?.decision, 'block');
  assert.match(held.reason, /bob's unmerged report\.go uses `Level\.Reserved`, which your stock\/level\.go no longer has/);
  assert.match(held.reason, /stock\/new\.go uses `clean`, which your stock\/ledger\.go no longer has/);
  await sees(bob, hers);
  const stopped = (await bob.hook('Stop')).json;
  assert.equal(stopped?.decision, 'block');
  assert.match(stopped.reason, /report\.go uses `Level\.Reserved`, which alice's unmerged stock\/level\.go no longer has/);
});

test('adopting one Go file brings what it needs of its own package and of those it imports (#114)', async (t) => {
  for (const graph of ['true', 'false']) {
    const { alice, bob, put, sees } = await goSetup(t, { COOP_GRAPH: graph });
    const theirs = {
      'report.go': 'package main\n\nimport "example.com/shed/stock"\n\nfunc report() string { return title(stock.Total()) }\n',
      'title.go': 'package main\n\nfunc title(n int) string { return "" }\n',
      'title_test.go': 'package main\n\nfunc report2() { title(1) }\n',
      'stock/total.go': 'package stock\n\nfunc Total() int { return limit }\n',
      'stock/limit.go': 'package stock\n\nconst limit = 3\n',
      'stock/unrelated.go': 'package stock\n\nfunc other() {}\n',
      'far/total.go': 'package far\n\nfunc Total() int { return 1 }\n',
    };
    await put(bob, theirs);
    await sees(alice, theirs);
    const taken = JSON.parse((await alice.coop('adopt', 'report.go', '--from', 'bob', '--json')).stdout);
    // Which declarations a file changed is told by bob's graph: without it, all he changed in those packages.
    const all = graph === 'false' ? [['stock/unrelated.go', 'report.go']] : [];
    const because = Object.fromEntries(taken.files.map((f) => [f.path, f.because]));
    assert.deepEqual(Object.keys(because).sort(), ['report.go', 'stock/limit.go', 'stock/total.go', 'title.go', ...all.map(([path]) => path)].sort(), `graph ${graph}`);
    assert.equal(because['stock/total.go'], 'report.go');
  }
});

/** Per language: a repository, what bob made of it, code of alice's that fits both, and code that does not with what is said of it. */
const LANGUAGES = {
  Java: {
    files: {
      'src/shed/stock/Ledger.java': 'package shed.stock;\n\npublic class Ledger extends Book {\n  public Ledger(String name) { }\n  public Level find(String sku) { return null; }\n  public String title() { return ""; }\n}\n',
      'src/shed/stock/Book.java': 'package shed.stock;\n\npublic class Book { }\n',
      'src/shed/stock/Level.java': 'package shed.stock;\n\npublic class Level {\n  public String toString() { return ""; }\n  public int onHand;\n  public int reserved;\n  public int free() { return onHand; }\n  public int free(int less) { return onHand - less; }\n}\n',
      'src/shed/stock/Sizes.java': 'package shed.stock;\n\npublic class Sizes { public static int max() { return 1; } }\n',
    },
    his: {
      // `find` gets a new name, `title` goes up to the class it extends, one `free` of two is gone, `Sizes` moves to another package.
      'src/shed/stock/Ledger.java': 'package shed.stock;\n\npublic class Ledger extends Book {\n  public Ledger(int size, String name) { }\n  public Level lookup(String sku) { return null; }\n}\n',
      'src/shed/stock/Book.java': 'package shed.stock;\n\npublic class Book {\n  public String title() { return ""; }\n}\n',
      'src/shed/stock/Level.java': 'package shed.stock;\n\npublic class Level {\n  public int onHand;\n  public int held;\n  public int free(int less) { return onHand - less; }\n}\n',
      'src/shed/stock/Sizes.java': null,
      'src/shed/kit/Sizes.java': 'package shed.kit;\n\npublic class Sizes { public static int max() { return 1; } }\n',
    },
    fits: ['src/shed/desk/Ok.java', 'package shed.desk;\n\nimport shed.stock.*;\n\nclass Ok { int f(Ledger l, Level v) { l.title(); v.toString(); return v.onHand + v.free(1); } }\n'],
    breaks: ['src/shed/desk/Desk.java', 'package shed.desk;\n\nimport shed.stock.Ledger;\nimport shed.stock.Level;\nimport shed.stock.Sizes;\n\nclass Desk { int f(Level v) { new Ledger("a").find("b"); return v.reserved + v.onHand + Sizes.max(); } }\n'],
    said: [/`Level\.reserved`/, /`Ledger\.Ledger` without `size`/, /`Sizes`/],
    needs: { 'src/shed/desk/Till.java': 'package shed.desk;\n\nimport shed.kit.Coin;\n\nclass Till { Coin coin; }\n', 'src/shed/kit/Coin.java': 'package shed.kit;\n\npublic class Coin { Mint mint; }\n', 'src/shed/kit/Mint.java': 'package shed.kit;\n\nclass Mint { }\n', 'src/shed/kit/Spare.java': 'package shed.kit;\n\nclass Spare { }\n' },
  },
  'C#': {
    files: {
      'Stock/Ledger.cs': 'namespace Shed.Stock;\n\npublic class Ledger\n{\n    public Ledger(string name) { }\n    public string Title() => "";\n    public string Name { get; set; }\n    public int Pages;\n    public int Count() => 1;\n}\n',
      'Stock/Plus.cs': 'namespace Shed.Stock;\n\npublic static class Plus { public static int Count(this object any) => 1; }\n',
      'Stock/Level.cs': 'namespace Shed.Stock;\n\npublic class Level\n{\n    public override string ToString() => "";\n    public int OnHand;\n    public int Reserved { get; set; }\n    public int Free(int less) => OnHand - less;\n}\n\npublic class Size { public int Max; }\n',
    },
    his: {
      // `Title` becomes an extension method, `Count` leaves the one there was, `Pages` is there in one build, `Size` moves to a file of its own, `Free` asks for more and may be given more.
      'Stock/Ledger.cs': 'namespace Shed.Stock;\n\npublic class Ledger\n{\n    public Ledger(string name) { }\n    public string Label { get; set; }\n#if OLD\n#else\n    public int Pages;\n#endif\n}\n',
      'Stock/Text.cs': 'namespace Shed.Stock;\n\npublic static class Text { public static string Title(this Ledger ledger) => ""; }\n',
      'Stock/Level.cs': 'namespace Shed.Stock;\n\npublic class Level\n{\n    public int OnHand;\n    public int Held { get; set; }\n    public int Free(int less, int more, int far = 1) => OnHand - less;\n}\n',
      'Stock/Size.cs': 'namespace Shed.Stock;\n\npublic class Size { public int Max; }\n',
    },
    fits: ['Desk/Ok.cs', 'using Shed.Stock;\nnamespace Shed.Desk;\n\nclass Ok { int F(Ledger l, Level v, Size s) { l.Title(); l.Count(); v.ToString(); return l.Pages + v.OnHand + s.Max; } }\n'],
    breaks: ['Desk/Desk.cs', 'using Shed.Stock;\nnamespace Shed.Desk;\n\nclass Desk { int F(Level v, Size s) { new Ledger("a") { Name = "b" }; return v.Reserved + v.Free(1) + s.Max; } }\n'],
    said: [/`Level\.Reserved`/, /`Level\.Free` without `more`/, /`Ledger\.Name`/],
    needs: { 'Desk/Till.cs': 'namespace Shed.Desk;\n\nclass Till { Coin coin; }\n', 'Kit/Coin.cs': 'namespace Shed;\n\nclass Coin { Mint mint; }\n', 'Kit/Mint.cs': 'namespace Shed;\n\nclass Mint { }\n', 'Kit/Spare.cs': 'namespace Shed;\n\nclass Spare { }\n' },
  },
  Rust: {
    files: {
      'Cargo.toml': '[package]\nname = "shed"\n',
      'src/lib.rs': 'pub mod desk;\npub mod store;\npub use store::ledger::Ledger;\npub use store::ledger::Page;\n',
      'src/desk.rs': '\n',
      'src/store.rs': 'pub mod ledger;\npub mod level;\n',
      'src/store/ledger.rs': 'pub struct Ledger { pub name: String }\n\npub struct Page;\n\nimpl Ledger {\n    pub fn new(name: String) -> Self { Ledger { name } }\n    pub fn title(&self) -> u32 { 1 }\n    pub fn pages(&self) -> u32 { 1 }\n}\n',
      'src/store/level.rs': 'pub struct Level {\n    pub on_hand: u32,\n    pub reserved: u32,\n}\n\npub fn clean(level: &Level) {}\n',
      // Another crate has types of these names: what they keep is theirs.
      'till/Cargo.toml': '[package]\nname = "till"\n',
      'till/src/lib.rs': 'pub struct Level { pub reserved: u32 }\n\npub struct Ledger;\n\nimpl Ledger {\n    pub fn pages(&self) -> u32 { 1 }\n}\n',
    },
    his: {
      // `title` moves to an `impl` in another file, `Page` to another module that lib.rs names, `pages` gets a new name.
      'src/lib.rs': 'pub mod desk;\npub mod store;\npub mod text;\npub use store::ledger::Ledger;\npub use text::Page;\n',
      'src/store/ledger.rs': 'pub struct Ledger { pub name: String }\n\nimpl Ledger {\n    pub fn new(size: u32, name: String) -> Self { Ledger { name } }\n    pub fn leaves(&self) -> u32 { 1 }\n}\n',
      'src/text.rs': 'use crate::store::ledger::Ledger;\n\npub struct Page;\n\nimpl Ledger {\n    pub fn title(&self) -> u32 { 1 }\n}\n',
      'src/store/level.rs': 'pub struct Level {\n    pub on_hand: u32,\n    pub held: u32,\n}\n\npub fn tidy(level: &Level) {}\n',
      'till/src/lib.rs': 'pub struct Level { pub reserved: u32 }\n\npub struct Ledger;\n\nimpl Ledger {\n    pub fn pages(&self) -> u32 { 1 }\n}\n\npub fn shut() {}\n',
    },
    fits: ['src/desk.rs', 'use crate::{Ledger, Page, store::level::Level};\n\nfn ok(ledger: &Ledger, page: Page, level: Level) -> u32 { ledger.title() + level.on_hand }\n'],
    breaks: ['src/desk.rs', 'use crate::{Ledger, store::level::{self, Level}};\n\nfn desk(ledger: &Ledger, level: Level) -> u32 { level::clean(&level); Ledger::new(name).pages(); ledger.pages() + level.reserved }\n'],
    said: [/`Level\.reserved`/, /`Ledger\.pages`/, /`Ledger\.new` without `size`/, /`clean`/],
    needs: { 'src/desk/till.rs': 'use crate::kit::Coin;\n', 'src/desk.rs': 'mod till;\n', 'src/kit.rs': 'mod mint;\npub struct Coin;\n', 'src/kit/mint.rs': 'pub struct Mint;\n', 'src/spare.rs': 'pub struct Spare;\n' },
  },
};

for (const [language, { files, his, fits, breaks, said, needs }] of Object.entries(LANGUAGES)) {
  test(`${language}: what a teammate removed or asks for is named, not what is still there another way; adopt brings what a file needs (#140)`, async (t) => {
    const { alice, bob, put, sees, propose } = await goSetup(t, {}, files);
    await put(bob, his);
    await sees(alice, his);
    const changed = (await alice.who()).peers.find((p) => p.user === 'bob').lights.flatMap((l) => l.symbols ?? []);
    for (const name of [/^Level\.held$/i, /^Level\.reserved$/i]) assert(changed.some((symbol) => name.test(symbol)), `the declarations that changed are named: ${changed}`);
    assert.equal(await propose(...fits), '', 'all of it is still there');
    const context = await propose(...breaks);
    for (const name of said) assert.match(context, name);
    assert.doesNotMatch(context, /title|onHand|OnHand|on_hand|`Size[`.]|`Page`/);
    // The other side: hers is done, and does not fit what he changed.
    await put(alice, { [breaks[0]]: breaks[1] });
    const held = (await alice.hook('Stop')).json;
    assert.equal(held?.decision, 'block');
    assert.match(held.reason, said[0]);
    await put(alice, { [breaks[0]]: files[breaks[0]] ?? null });

    await put(bob, needs);
    await sees(alice, needs);
    const first = Object.keys(needs)[0];
    const taken = JSON.parse((await alice.coop('adopt', first, '--from', 'bob', '--json')).stdout);
    const paths = taken.files.map((f) => f.path);
    for (const path of Object.keys(needs)) assert.equal(paths.includes(path), !/spare/i.test(path), `${path}: ${paths}`);
  });
}

/** Per language: members a type wrote for itself and has all the same without them, a file that uses them, and one use of a member that is really gone. */
const GIVEN = {
  Java: {
    files: {
      'src/shed/Level.java': 'package shed;\n\npublic class Level {\n  public String toString() { return ""; }\n  public int hashCode() { return 1; }\n  public boolean equals(Level other) { return true; }\n  public int size() { return 1; }\n}\n',
      'src/shed/Kind.java': 'package shed;\n\npublic enum Kind {\n  IN;\n  public String name(int width) { return ""; }\n  public String toString() { return ""; }\n}\n',
      'src/shed/Rank.java': 'package shed;\n\npublic abstract class Rank implements Comparable<Rank> {\n  public int compareTo(Rank other) { return 1; }\n}\n',
      'src/shed/Count.java': 'package shed;\n\npublic interface Count {\n  String toString();\n}\n',
    },
    his: {
      'src/shed/Level.java': 'package shed;\n\npublic class Level {\n  public boolean equals(Level other, int within) { return true; }\n}\n',
      'src/shed/Kind.java': 'package shed;\n\npublic enum Kind {\n  IN;\n}\n',
      'src/shed/Rank.java': 'package shed;\n\npublic abstract class Rank implements Comparable<Rank> {\n}\n',
      'src/shed/Count.java': 'package shed;\n\npublic interface Count {\n}\n',
    },
    fits: ['src/shed/Desk.java', 'package shed;\n\nclass Desk {\n  void f(Level level, Kind kind, Rank rank, Count count) { level.toString(); level.hashCode(); level.equals(level); kind.name(); kind.toString(); rank.compareTo(rank); count.toString(); }\n}\n'],
    gone: ['level.toString()', 'level.size()', /`Level\.size`/],
  },
  'C#': {
    files: {
      'Level.cs': 'public class Level\n{\n    public override string ToString() => "";\n    public bool Equals(Level other) => true;\n    public int Size() => 1;\n}\n',
      'Span.cs': 'public struct Span\n{\n    public int From;\n    public Span() { From = 1; }\n    public int Value => 1;\n    public override int GetHashCode() => 1;\n}\n',
      'Shelf.cs': 'using System.Collections.Generic;\n\npublic interface IShelf : IEnumerable<int> { }\n\npublic abstract class Shelf : IShelf\n{\n    public int Count() => 1;\n}\n',
      'Loan.cs': 'public record Loan(int Due)\n{\n    public void Deconstruct(out int due) { due = Due; }\n}\n',
    },
    his: {
      'Level.cs': 'public class Level\n{\n    public bool Equals(Level other, int within) => true;\n}\n',
      'Span.cs': 'public struct Span\n{\n    public int From;\n    public Span(int from) { From = from; }\n}\n',
      'Shelf.cs': 'using System.Collections.Generic;\n\npublic interface IShelf : IEnumerable<int> { }\n\npublic abstract class Shelf : IShelf\n{\n}\n',
      'Loan.cs': 'public record Loan(int Due)\n{\n}\n',
    },
    fits: ['Desk.cs', 'using System.Linq;\n\nclass Desk\n{\n    void F(Level level, Span? span, Shelf shelf, Loan loan) { level.ToString(); level.Equals(level); new Span(); span.Value.GetHashCode(); var one = span.Value; shelf.Count(); loan.Deconstruct(out var due); }\n}\n'],
    gone: ['level.ToString()', 'level.Size()', /`Level\.Size`/],
  },
  Rust: {
    files: {
      'src/lib.rs': 'pub mod desk;\npub mod level;\n',
      'src/desk.rs': '\n',
      'src/level.rs': '#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]\npub struct Level {\n    pub on_hand: u32,\n}\n\nimpl Level {\n    pub fn max(self, other: Level) -> Level { other }\n    pub fn size(&self) -> u32 { 1 }\n}\n\npub struct Pages;\n\nimpl Pages {\n    pub fn count(self) -> usize { 1 }\n}\n\nimpl Iterator for Pages {\n    type Item = u32;\n    fn next(&mut self) -> Option<u32> { None }\n}\n',
    },
    his: {
      'src/level.rs': '#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]\npub struct Level {\n    pub on_hand: u32,\n}\n\npub struct Pages;\n\nimpl Iterator for Pages {\n    type Item = u32;\n    fn next(&mut self) -> Option<u32> { None }\n}\n',
    },
    fits: ['src/desk.rs', 'use crate::level::{Level, Pages};\n\npub fn desk(level: Level, other: Level, pages: Pages) {\n    level.max(other);\n    pages.count();\n}\n'],
    gone: ['level.max(other)', 'level.size()', /`Level\.size`/],
  },
};

for (const [language, { files, his, fits: [path, text], gone: [still, lost, said] }] of Object.entries(GIVEN)) {
  test(`${language}: a member every type of its kind has is not gone with the one that was written (#140)`, async (t) => {
    const { alice, bob, put, sees, propose } = await goSetup(t, {}, files);
    await put(bob, his);
    await sees(alice, his);
    assert.equal(await propose(path, text), '');
    assert.match(await propose(path, text.replace(still, lost)), said);
  });
}

/** Per language: a type, the same one in another language of its platform, in the folder that language has, one of that name elsewhere, and a file that uses the first. */
const CONVERTED = {
  Java: {
    was: { 'src/main/java/shed/stock/Level.java': 'package shed.stock;\n\npublic class Level {\n  public int free() { return 1; }\n}\n' },
    now: { 'src/main/kotlin/shed/stock/Level.kt': '@file:JvmName("Levels")\npackage shed.stock\n\nclass Level {\n  fun free() = 1\n}\n' },
    other: { 'far/src/main/kotlin/shed/far/Level.kt': 'package shed.far\n\nclass Level\n' },
    uses: { 'src/main/java/shed/desk/Desk.java': 'package shed.desk;\n\nimport shed.stock.Level;\n\nclass Desk { int f(Level level) { return level.free(); } }\n' },
  },
  'C#': {
    was: { 'Stock/Level.cs': 'namespace Shed.Stock;\n\npublic class Level\n{\n    public int Free() => 1;\n}\n' },
    now: { 'Pages/Level.razor': '@namespace Shed.Stock\n\n<p>1</p>\n\n@code {\n    public int Free() => 1;\n}\n' },
    other: { 'Far/Level.razor': '@namespace Shed.Far\n\n<p>1</p>\n' },
    uses: { 'Desk/Desk.cs': 'using Shed.Stock;\nnamespace Shed.Desk;\n\nclass Desk { int F(Level level) => level.Free(); }\n' },
  },
};

for (const [language, { was, now, other, uses }] of Object.entries(CONVERTED)) {
  const gone = Object.fromEntries(Object.keys(was).map((path) => [path, null]));
  const [[path, text]] = Object.entries(uses);

  test(`${language}: a type a teammate wrote again in another language of the platform is not gone, one only deleted is (#169)`, async (t) => {
    const { alice, bob, put, sees, propose } = await goSetup(t, {}, { ...was, ...other });
    await put(bob, { ...gone, ...now });
    await sees(alice, { ...gone, ...now });
    assert.equal(await propose(path, text), '');
    await put(alice, uses);
    assert.equal((await alice.hook('Stop')).json, null);
    await put(bob, Object.fromEntries(Object.keys(now).map((path) => [path, null])));
    await waitFor(async () => (await alice.who()).peers.every((p) => p.lights.length === 1));
    assert.match(await propose(path, `${text}\n`), /`Level`/);
  });

  test(`${language}: a type written again here in another language of the platform is not gone for a teammate (#169)`, async (t) => {
    const { alice, bob, put, sees } = await goSetup(t, {}, { ...was, ...other });
    await put(bob, uses, 90);
    await sees(alice, uses, 80);
    await put(alice, { ...gone, ...now });
    assert.equal((await alice.hook('Stop')).json, null);
    await put(alice, Object.fromEntries(Object.keys(now).map((path) => [path, null])));
    assert.match((await alice.hook('Stop')).json?.reason ?? '', /uses `Level`/);
  });
}

/** Per language: what a type asks of those made on it, and what it asks for in his version; a file that gives it, by itself or by another type, and one that does not. */
const HEIRS = {
  Java: {
    files: {
      'src/shed/Watch.java': 'package shed;\n\npublic interface Watch {\n  void onOpen(String id);\n  void onClose();\n}\n',
      'src/shed/Base.java': 'package shed;\n\npublic abstract class Base implements Watch {\n  public void onOpen(String id) { }\n  public void onClose() { }\n}\n',
    },
    his: {
      'src/shed/Watch.java': 'package shed;\n\npublic interface Watch {\n  void onOpen(String id, int at);\n  void onFree(String... ids);\n  default void onIdle() { }\n  static void none() { }\n  String toString();\n}\n',
      'src/shed/Base.java': 'package shed;\n\npublic abstract class Base implements Watch {\n  public void onOpen(String id, int at) { }\n  public void onFree(String... ids) { }\n}\n',
    },
    fits: ['src/shed/Desk.java', 'package shed;\n\nclass Desk extends Base implements Watch { }\n\nabstract class Half implements Watch { }\n\ninterface Wide extends Watch { }\n\nrecord Whole(int size) implements Watch {\n  @Override public void onOpen(String id, int at) { }\n  @Override public void onFree(String... ids) { }\n}\n'],
    breaks: ['src/shed/Desk.java', 'package shed;\n\nclass Desk implements Watch {\n  @Override public void onOpen(String id) { }\n  @Override public void onClose() { }\n  Object bell = new Watch() {\n    public void onOpen(String id) { }\n    public void onClose() { }\n  };\n}\n'],
    said: [/`Watch\.onClose`/, /`Watch` without `onOpen\(id, at\)`, `onFree\(ids\)`, which/],
  },
  'C#': {
    files: {
      'IWatch.cs': 'namespace Shed;\n\npublic interface IWatch\n{\n    int Size { get; }\n    void OnOpen(string id);\n}\n\npublic abstract class Bell\n{\n    public virtual void Ring() { }\n    public virtual void Stop() { }\n}\n',
      'Base.cs': 'namespace Shed;\n\npublic class Base : IWatch\n{\n    public int Size => 1;\n    public void OnOpen(string id) { }\n}\n',
    },
    his: {
      'IWatch.cs': 'namespace Shed;\n\npublic interface IWatch\n{\n    int Size { get; }\n    int Width { get; }\n    int Height => 1;\n    void OnOpen(string id, params int[] at);\n}\n\npublic abstract class Bell\n{\n    public virtual void Stop() { }\n    protected abstract void Hang();\n}\n',
      'Base.cs': 'namespace Shed;\n\npublic class Base : IWatch\n{\n    public int Size => 1;\n    public int Width => 1;\n    public void OnOpen(string id, params int[] at) { }\n}\n',
    },
    fits: ['Desk.cs', 'namespace Shed;\n\nclass Desk : Base, IWatch { }\n\npartial class Half : IWatch { }\n\nclass Tower : Bell\n{\n    public override void Stop() { }\n    protected override void Hang() { }\n}\n\nrecord Whole(int Size, int Width) : IWatch\n{\n    void IWatch.OnOpen(string id, params int[] at) { }\n}\n'],
    breaks: ['Desk.cs', 'namespace Shed;\n\nclass Desk : IWatch\n{\n    public int Size => 1;\n    public void OnOpen(string id) { }\n}\n\nclass Tower : Bell\n{\n    public override void Ring() { }\n}\n'],
    said: [/`Bell\.Ring`/, /`IWatch` without `Width`, `OnOpen\(id, at\)`, which/, /`Bell` without `Hang\(\)`/],
  },
  Rust: {
    files: {
      'src/lib.rs': 'pub mod desk;\npub mod watch;\n',
      'src/desk.rs': '\n',
      'src/watch.rs': 'pub trait Watch {\n    fn on_open(&self, id: &str);\n    fn on_close(&self);\n}\n',
    },
    his: {
      'src/watch.rs': 'pub trait Watch {\n    type Id;\n    const SIZE: u32 = 1;\n    fn on_open(&self, id: &str, at: u32);\n    fn on_idle(&self) {}\n    #[cfg(windows)]\n    fn on_key(&self);\n}\n',
    },
    fits: ['src/desk.rs', 'use crate::watch::Watch;\n\npub struct Desk;\n\nimpl Watch for Desk {\n    type Id = u32;\n    fn on_open(&self, id: &str, at: u32) {}\n}\n\npub struct Made;\n\nimpl Watch for Made {\n    watch!(Made);\n}\n'],
    breaks: ['src/desk.rs', 'use crate::watch::Watch;\n\npub struct Desk;\n\nimpl Watch for Desk {\n    fn on_open(&self, id: &str) {}\n    fn on_close(&self) {}\n}\n'],
    said: [/`Watch\.on_close`/, /`Watch` without `Id`, `on_open\(self, id, at\)`, which/],
  },
};

for (const [language, { files, his, fits, breaks, said }] of Object.entries(HEIRS)) {
  test(`${language}: what a type now asks of those made on it is named, not what they have (#140)`, async (t) => {
    const { alice, bob, put, sees, propose } = await goSetup(t, {}, files);
    await put(bob, his);
    await sees(alice, his);
    assert.equal(await propose(...fits), '');
    const context = await propose(...breaks);
    for (const name of said) assert.match(context, name);
  });
}

test('Rust: a module that is gone takes its names with it, one that only moved or is passed on does not (#140)', async (t) => {
  const files = {
    'Cargo.toml': '[package]\nname = "shed"\n',
    'src/lib.rs': 'pub mod desk;\npub mod store;\npub mod till;\npub mod kit;\n',
    'src/desk.rs': '\n',
    'src/store.rs': 'mod level;\nmod page;\npub use level::Level;\npub use page::Page;\n',
    'src/store/level.rs': 'pub struct Level;\n',
    'src/store/page.rs': 'pub struct Page;\n',
    'src/till.rs': 'pub fn open() {}\n',
    'src/kit.rs': 'pub fn tidy() {}\n',
  };
  // `kit.rs` becomes `kit/mod.rs`, `Page` comes from another module, `till.rs` and `Level` are gone.
  const his = { 'src/lib.rs': 'pub mod desk;\npub mod store;\npub mod kit;\n', 'src/store.rs': 'mod sheet;\npub use sheet::Page;\n', 'src/store/sheet.rs': 'pub struct Page;\n', 'src/store/level.rs': null, 'src/store/page.rs': null, 'src/till.rs': null, 'src/kit.rs': null, 'src/kit/mod.rs': 'pub fn tidy() {}\n' };
  const { alice, bob, put, sees, propose } = await goSetup(t, {}, files);
  await put(bob, his);
  await sees(alice, his);
  assert.equal(await propose('src/desk.rs', 'use crate::{kit, store::Page};\n\npub fn desk(page: Page) { kit::tidy(); }\n'), '');
  const uses = 'use crate::store::Level;\nuse crate::till::open;\n\npub fn desk(level: Level) { open(); }\n';
  const context = await propose('src/desk.rs', uses);
  for (const name of [/`Level`, which bob's unmerged src\/store\/level\.rs no longer has/, /`open`, which bob's unmerged src\/till\.rs no longer has/]) assert.match(context, name);
  // The other side: his file is here, and uses a module that goes.
  await put(alice, { 'src/kit.rs': null, 'src/lib.rs': files['src/lib.rs'].replace('pub mod kit;\n', '') });
  await put(bob, { ...Object.fromEntries(Object.entries(files).filter(([path]) => path !== 'src/desk.rs')), 'src/kit/mod.rs': null, 'src/store/sheet.rs': null, 'src/desk.rs': 'pub fn desk() { crate::kit::tidy(); }\n' }, 90);
  await waitFor(async () => (await alice.who()).peers.some((p) => p.lights.length === 1));
  assert.match((await alice.hook('Stop')).json?.reason ?? '', /src\/desk\.rs uses `tidy`, which your src\/kit\.rs no longer has/);
});

/** Per language: functions that take fewer arguments in his version, or lose one of their forms; calls that still fit one, and calls that do not. */
const FORMS = {
  Java: {
    files: { 'src/shed/Till.java': 'package shed;\n\npublic class Till {\n  public Till(String name, int size) { }\n  public int open(String id, int at) { return 1; }\n  public int open(String id) { return 1; }\n  public int close(int at, String... ids) { return 1; }\n  protected int count(int from) { return 1; }\n}\n\nclass Drawer {\n  Drawer(int size) { }\n}\n' },
    his: { 'src/shed/Till.java': 'package shed;\n\npublic class Till {\n  public Till(String name) { }\n  public int open(String id) { return 1; }\n  public int open(String... ids) { return 1; }\n  public int close(int at) { return 1; }\n  protected int count() { return 1; }\n}\n\nclass Drawer {\n}\n' },
    fits: ['src/shed/Desk.java', 'package shed;\n\nclass Desk extends Till {\n  Desk() { super("a"); }\n  Desk(int size) { this(); }\n  int f(Till till) { new Drawer(); return till.open("a") + till.open("a", "b") + till.close(1); }\n}\n'],
    breaks: ['src/shed/Desk.java', 'package shed;\n\nclass Desk extends Till {\n  Desk() { super("a", 1); }\n  @Override protected int count(int from) { return 1; }\n  int f(Till till) { new Drawer(1); return till.close(1, "a"); }\n}\n'],
    said: [/`Till\.Till\(name, size\)`/, /`Till\.count\(from\)`/, /`Drawer\.Drawer\(size\)`/, /`Till\.close\(at, \.\.\.\)`/],
  },
  'C#': {
    files: { 'Till.cs': 'namespace Shed;\n\npublic class Till\n{\n    public Till(string name, int size) { }\n    public int Open(string id, int at = 1) => 1;\n    public int Open(int at) => 1;\n    public int Close(int at, params string[] ids) => 1;\n}\n\npublic class Drawer(int size) { }\n' },
    his: { 'Till.cs': 'namespace Shed;\n\npublic class Till\n{\n    static Till() { }\n    public Till(string name) { }\n    public int Open(string id) => 1;\n    public int Close(int at, string id = "") => 1;\n}\n\npublic class Drawer { }\n' },
    fits: ['Desk.cs', 'namespace Shed;\n\nclass Desk(string name) : Till(name)\n{\n    int F(Till till) { new Drawer(); return till.Open("a") + till.Close(1) + till.Close(1, "a"); }\n}\n'],
    breaks: ['Desk.cs', 'namespace Shed;\n\nclass Desk : Till\n{\n    Desk() : base("a", 1) { }\n    int F(Till till) { new Drawer(1); return till.Open("a", 2) + till.Close(1, "a", "b"); }\n}\n'],
    said: [/`Till\.Till\(name, size\)`/, /`Drawer\.Drawer\(size\)`/, /`Till\.Open\(id, at\)`/, /`Till\.Close\(at, \.\.\.\)`/],
  },
  Rust: {
    files: { 'src/lib.rs': 'pub mod desk;\npub mod till;\n', 'src/desk.rs': '\n', 'src/till.rs': 'pub struct Till;\n\nimpl Till {\n    pub fn open(&self, id: &str, at: u32) {}\n    pub fn close(&self, at: u32) {}\n}\n\npub fn count(from: u32) {}\n' },
    his: { 'src/till.rs': 'pub struct Till;\n\nimpl Till {\n    pub fn open(&self, id: &str) {}\n    pub fn close(&self, at: u32) {}\n}\n\npub fn count() {}\n' },
    fits: ['src/desk.rs', 'use crate::till::{count, Till};\n\npub fn desk(till: &Till) { till.open("a"); till.close(1); Till::close(till, 1); count(); }\n'],
    breaks: ['src/desk.rs', 'use crate::till::{count, Till};\n\npub fn desk(till: &Till) { till.open("a", 1); count(1); }\n'],
    said: [/`Till\.open\(self, id, at\)`/, /`count\(from\)`/],
  },
};

for (const [language, { files, his, fits, breaks, said }] of Object.entries(FORMS)) {
  test(`${language}: a call that fits no form of a function any more is named (#140)`, async (t) => {
    const { alice, bob, put, sees, propose } = await goSetup(t, {}, files);
    await put(bob, his);
    await sees(alice, his);
    assert.equal(await propose(...fits), '');
    const context = await propose(...breaks);
    for (const name of said) assert.match(context, name);
  });
}

/** Per language: a member reached through what other declarations say, and in one of them that says another thing in his version; one a type has from the type it extends, which in his version it has itself. */
const REACHED = {
  Java: {
    files: {
      'src/shed/Shelf.java': 'package shed;\n\npublic class Shelf {\n  public Ledger ledger;\n  public Ledger find(String id) { return ledger; }\n  public Ledger last() { return ledger; }\n}\n',
      'src/shed/Book.java': 'package shed;\n\npublic class Book {\n  public int pages;\n  public int size() { return 1; }\n  public int width() { return 1; }\n}\n',
      'src/shed/Ledger.java': 'package shed;\n\npublic class Ledger extends Book {\n  public int reserved;\n}\n',
    },
    his: {
      'src/shed/Shelf.java': 'package shed;\n\npublic class Shelf {\n  public Ledger ledger;\n  public Ledger find(String id) { return ledger; }\n  public Sheet last() { return null; }\n}\n',
      'src/shed/Book.java': 'package shed;\n\npublic class Book {\n}\n',
      'src/shed/Ledger.java': 'package shed;\n\npublic class Ledger extends Book {\n  public int size() { return 1; }\n}\n',
      'src/shed/Sheet.java': 'package shed;\n\npublic class Sheet {\n  public int reserved;\n}\n',
    },
    fits: ['src/shed/Desk.java', 'package shed;\n\nclass Desk { int f(Shelf shelf, Ledger ledger) { return shelf.last().reserved + ledger.size() + shelf.find("a").size(); } }\n'],
    breaks: ['src/shed/Desk.java', 'package shed;\n\nclass Desk { Shelf shelf() { return null; } int f() { var ledger = shelf().ledger; return ledger.reserved + shelf().find("a").pages + new Ledger().width(); } }\n'],
    said: [/`Ledger\.reserved`/, /`Book\.pages`/, /`Book\.width`/],
  },
  'C#': {
    files: {
      'Shelf.cs': 'using System.Threading.Tasks;\nnamespace Shed;\n\npublic class Shelf\n{\n    public Ledger Ledger { get; }\n    public Task<Ledger> Find(string id) => null;\n    public Ledger Last() => null;\n}\n',
      'Book.cs': 'namespace Shed;\n\npublic class Book\n{\n    public int Pages { get; set; }\n    public int Size => 1;\n}\n',
      'Ledger.cs': 'namespace Shed;\n\npublic class Ledger : Book\n{\n    public int Reserved;\n    public int Held;\n}\n',
    },
    his: {
      'Shelf.cs': 'using System.Threading.Tasks;\nnamespace Shed;\n\npublic class Shelf\n{\n    public Ledger Ledger { get; }\n    public Task<Ledger> Find(string id) => null;\n    public Sheet Last() => null;\n}\n\npublic class Sheet { public int Reserved; }\n',
      'Book.cs': 'namespace Shed;\n\npublic class Book { }\n',
      'Ledger.cs': 'namespace Shed;\n\npublic class Ledger : Book\n{\n    public int Size => 1;\n}\n',
    },
    fits: ['Desk.cs', 'namespace Shed;\n\nclass Desk { int F(Shelf shelf, Ledger ledger) => shelf.Last().Reserved + ledger.Size + shelf.Ledger.Size; }\n'],
    breaks: ['Desk.cs', 'namespace Shed;\n\nclass Desk { async void F(Shelf shelf) { var ledger = await shelf.Find("a"); G(ledger.Reserved, shelf.Ledger.Pages, (await shelf.Find("b")).Held); } }\n'],
    said: [/`Ledger\.Reserved`/, /`Book\.Pages`/, /`Ledger\.Held`/],
  },
  Rust: {
    files: {
      'src/lib.rs': 'pub mod desk;\npub mod ledger;\npub mod shelf;\n',
      'src/desk.rs': '\n',
      'src/ledger.rs': 'pub struct Ledger { pub reserved: u32, pub held: u32, pub pages: u32 }\n',
      'src/shelf.rs': 'use crate::ledger::Ledger;\n\npub struct Shelf { pub ledger: Ledger }\n\nimpl Shelf {\n    pub fn new() -> Self { todo!() }\n    pub fn find(&self, id: &str) -> Option<&Ledger> { None }\n    pub fn last(&self) -> &Ledger { &self.ledger }\n}\n\npub fn open() -> std::io::Result<Shelf> { todo!() }\n',
    },
    his: {
      'src/ledger.rs': 'pub struct Ledger { }\n\npub struct Sheet { pub reserved: u32 }\n',
      'src/shelf.rs': 'use crate::ledger::{Ledger, Sheet};\n\npub struct Shelf { pub ledger: Ledger }\n\nimpl Shelf {\n    pub fn new() -> Self { todo!() }\n    pub fn find(&self, id: &str) -> Option<&Ledger> { None }\n    pub fn last(&self) -> &Sheet { todo!() }\n}\n\npub fn open() -> std::io::Result<Shelf> { todo!() }\n',
    },
    fits: ['src/desk.rs', 'use crate::shelf::Shelf;\n\npub fn desk(shelf: &Shelf) -> u32 { shelf.last().reserved }\n'],
    breaks: ['src/desk.rs', 'use crate::shelf::{self, open, Shelf};\n\npub fn desk() -> std::io::Result<u32> {\n    let shelf = Shelf::new();\n    let ledger = shelf.find("a").unwrap();\n    Ok(ledger.reserved + open()?.ledger.held + shelf::open()?.ledger.pages)\n}\n'],
    said: [/`Ledger\.reserved`/, /`Ledger\.held`/, /`Ledger\.pages`/],
  },
};

test('Java, C#: what a type of the platform gives is known, so a member that is gone from one made on it is told (#140)', async (t) => {
  const { alice, bob, put, sees, propose } = await goSetup(t, {}, {
    'shed/Shelf.java': 'package shed;\n\npublic class Shelf implements AutoCloseable, Iterable<String> {\n  public int size() { return 1; }\n  public void close() { }\n}\n',
    'Fault.cs': 'namespace Shed;\n\npublic class Fault : Exception\n{\n    public int Size => 1;\n    public override string Message => "";\n}\n',
  });
  const his = {
    'shed/Shelf.java': 'package shed;\n\npublic abstract class Shelf implements AutoCloseable, Iterable<String> {\n}\n',
    'Fault.cs': 'namespace Shed;\n\npublic class Fault : Exception\n{\n}\n',
  };
  await put(bob, his);
  await sees(alice, his);
  assert.equal(await propose('shed/Desk.java', 'package shed;\n\nclass Desk { void f(Shelf shelf) { shelf.close(); } }\n'), '');
  assert.equal(await propose('Desk.cs', 'namespace Shed;\n\nclass Desk { string F(Fault fault) => fault.Message; }\n'), '');
  assert.match(await propose('shed/Desk.java', 'package shed;\n\nclass Desk { int f(Shelf shelf) { return shelf.size(); } }\n'), /`Shelf\.size`/);
  assert.match(await propose('Desk.cs', 'namespace Shed;\n\nclass Desk { int F(Fault fault) => fault.Size; }\n'), /`Fault\.Size`/);
});

for (const [language, { files, his, fits, breaks, said }] of Object.entries(REACHED)) {
  test(`${language}: a member is followed through the types that declarations say, as long as they say the same (#140)`, async (t) => {
    const { alice, bob, put, sees, propose } = await goSetup(t, {}, files);
    await put(bob, his);
    await sees(alice, his);
    assert.equal(await propose(...fits), '');
    const context = await propose(...breaks);
    for (const name of said) assert.match(context, name);
  });
}

test('Rust: a changed glob can pass on a name through a file with no matching declaration (#1007)', async (t) => {
  const files = {
    'Cargo.toml': '[package]\nname = "shop"\n',
    'src/lib.rs': 'pub mod base;\npub mod extra;\npub mod stock;\npub mod desk;\npub mod other;\n',
    'src/stock.rs': 'pub use crate::base::*;\npub struct File;\npub struct Count;\n',
    'src/base.rs': 'pub struct Shelf;\n',
    'src/extra.rs': 'pub struct File;\n',
    'src/desk.rs': '',
    'src/other.rs': '',
  };
  const { alice, bob, put, sees, propose } = await goSetup(t, {}, files);
  const his = {
    'src/stock.rs': 'pub use crate::base::*;\npub struct Node;\npub struct Total;\n',
    'src/base.rs': 'pub use crate::extra::*;\npub struct Shelf;\n',
  };
  await put(bob, his);
  await sees(alice, his);
  assert.equal(await propose('src/desk.rs', 'use crate::stock::File;\nfn show(_: &File) {}\n'), '');
  assert.match(await propose('src/other.rs', 'use crate::stock::Count;\nfn show(_: &Count) {}\n'), /`Count`/);
});

test('Rust: of two lines with a `*`, the module that now passes the name on is asked for too (#1150)', async (t) => {
  const files = {
    'Cargo.toml': '[package]\nname = "shop"\n',
    'src/lib.rs': 'pub mod stock;\npub mod other;\npub mod desk;\npub mod last;\n',
    'src/stock.rs': 'pub struct File;\npub struct Count;\n',
    'src/other.rs': 'pub struct Shelf;\n',
    'src/desk.rs': '',
    'src/last.rs': '',
  };
  const { alice, bob, put, sees, propose } = await goSetup(t, {}, files);
  const his = {
    'src/stock.rs': 'pub struct Node;\npub struct Total;\n',
    'src/other.rs': 'pub use crate::stock::Node as File;\npub struct Shelf;\n',
  };
  await put(bob, his);
  await sees(alice, his);
  const both = 'use crate::stock::*;\nuse crate::other::*;\n';
  assert.equal(await propose('src/desk.rs', `${both}fn show(_: &File) {}\n`), '');
  assert.match(await propose('src/last.rs', `${both}fn show(_: &Count) {}\n`), /`Count`/);
});

test('Rust: unrelated top-level edits are not asked for unless a wildcard may still supply the missing name (#1007)', async (t) => {
  const files = {
    'Cargo.toml': '[package]\nname = "shop"\n',
    'src/lib.rs': 'pub mod base;\npub mod stock;\npub mod plain;\npub mod wide;\npub mod desk;\npub mod other;\npub mod last;\n',
    'src/stock.rs': 'use crate::base::*;\npub struct File;\n',
    'src/plain.rs': 'pub struct Count;\n',
    'src/wide.rs': 'pub use crate::base::*;\npub struct Order;\n',
    'src/base.rs': 'pub struct Shelf;\n',
    'src/desk.rs': '',
    'src/other.rs': '',
    'src/last.rs': '',
  };
  const his = {
    'src/stock.rs': 'use crate::base::*;\npub struct Node;\n',
    'src/plain.rs': 'pub struct Total;\n',
    'src/wide.rs': 'pub use crate::base::*;\npub struct Record;\n',
  };
  for (let i = 0; i < 13; i++) {
    const path = `src/unrelated${i}.rs`;
    files['src/lib.rs'] += `pub mod unrelated${i};\n`;
    files[path] = `pub struct Item${i};\n`;
    his[path] = `use std::fs::*;\n${files[path]}`;
  }
  const { alice, bob, put, sees, propose } = await goSetup(t, {}, files);
  await put(bob, his);
  await sees(alice, his);
  assert.match(await propose('src/desk.rs', 'use crate::stock::File;\nfn show(_: &File) {}\n'), /`File`/);
  assert.match(await propose('src/other.rs', 'use crate::plain::Count;\nfn show(_: &Count) {}\n'), /`Count`/);
  // More than the existing bound: do not infer that the unread peer files supply nothing.
  assert.equal(await propose('src/last.rs', 'use crate::wide::Order;\nfn show(_: &Order) {}\n'), '');
});
