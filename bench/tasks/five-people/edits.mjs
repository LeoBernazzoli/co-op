// The five tasks of this scenario as edits a script can make, for bench/five-people.mjs. Each task is a list of
// goals. A goal looks at files as they are, whoever wrote them, and says how they should be for the task to be
// done: null for a file that should not be there, the same text when nothing is left to do. So the same goal
// works on main's version, inside a teammate's, and again after `coop adopt`.
//
// goal: { files(w), change(text, w, path), places?, command? }
//   w.read(path), w.has(path), w.paths()   the checkout
//   w.place      which of the goal's `places` to use: the agent goes to the next when co-op asks for another place
//   w.sources    by path, a file this agent moved or split, as it last had it: with what it carried over from teammates who go on changing it
//   w.renamed    (here) the loan's dates have their new names, or co-op said that a teammate renamed them
//   command      the goal is reached by this shell command, in all its files at once: co-op hears of it after the fact

const CLI = 'toolshed/cli.py';
const [PARSER, COMMANDS, MAIN] = ['parser', 'commands', '__init__'].map((name) => `toolshed/cli/${name}.py`);
const PYPROJECT = 'pyproject.toml';
const isSplit = (w) => w.has(COMMANDS);
/** Where the command line's code is in this checkout: in one file, or where a teammate's split put it. */
const cli = (w) => (isSplit(w) ? [PARSER, COMMANDS, MAIN] : [CLI]);

/** Every pair of `from` and `to`, unless it is done. */
export const swap = (text, ...pairs) => pairs.reduce((now, [from, to]) => (now.includes(to) ? now : now.replaceAll(from, () => to)), text);

/** `added` next to the first anchor from `place` on that is in the text. An anchor that starts with `<` has the addition before it. */
export function insert(text, done, added, anchors, place = 0) {
  if (text.includes(done)) return text;
  for (let i = 0; i < anchors.length; i++) {
    const anchor = anchors[(place + i) % anchors.length];
    const before = anchor.startsWith('<');
    const at = text.indexOf(before ? anchor.slice(1) : anchor);
    if (at >= 0) return text.slice(0, before ? at : at + anchor.length) + added + text.slice(before ? at : at + anchor.length);
  }
  return text;
}

export const only = (path, change, places = 1) => ({ files: () => [path], change, places });
/** Something to add to the command line, wherever its code is. */
const inCli = (done, added, ...anchors) => ({ files: cli, change: (text, w) => insert(text, done, typeof added === 'function' ? added(w) : added, anchors, w.place), places: anchors.length });
/** Once the command line is a package, what is left of the old file goes. */
const oldCliGone = { files: () => [CLI], change: (text, w) => (isSplit(w) ? null : text) };

// ---- a: the loan's dates get other names, and the fee depends on the item -------------------------------------

const LOAN = 'toolshed/models/loan.py';
const FEES = 'toolshed/rules/fees.py';
const NEW = { taken: 'lent_on', due: 'due_on', returned: 'returned_on' };

const FEE_RULES = [
  ['from toolshed.models import Loan\n', 'from toolshed.models import Item, Loan\n'],
  ['DAILY_FEE = 25\n', 'DAILY_FEE = {"hand": 20, "power": 60, "garden": 35}\nFREE_DAYS = 1\n'],
  ['def late_fee(loan: Loan, today: date)', 'def late_fee(loan: Loan, item: Item, today: date)'],
  ['zero when it is or was on time."""', 'zero when it is or was on time, or one day late."""'],
  ['days_late(loan, today) * DAILY_FEE)', 'max(0, days_late(loan, today) - FREE_DAYS) * DAILY_FEE[item.category])'],
];
const FEE_TESTS = `import unittest
from datetime import date

from tests.helpers import make_loan
from toolshed.models import Item, Loan
from toolshed.rules.fees import MAX_FEE, days_late, late_fee

DRILL = Item("T0001", "Cordless drill", "power")


class LateFeeTest(unittest.TestCase):
    def test_the_dates_have_their_new_names_only(self) -> None:
        self.assertLessEqual({"lent_on", "due_on", "returned_on"}, set(Loan.__dataclass_fields__))
        self.assertFalse({"taken", "due", "returned"} & set(Loan.__dataclass_fields__))

    def test_nothing_until_the_due_date_and_on_the_free_day(self) -> None:
        self.assertEqual(late_fee(make_loan(), DRILL, date(2026, 3, 8)), 0)
        self.assertEqual(days_late(make_loan(), date(2026, 3, 9)), 1)
        self.assertEqual(late_fee(make_loan(), DRILL, date(2026, 3, 9)), 0)

    def test_grows_by_the_day_at_the_rate_of_the_category(self) -> None:
        for category, fee in {"hand": 60, "power": 180, "garden": 105}.items():
            self.assertEqual(late_fee(make_loan(), Item("T1", "Tool", category), date(2026, 3, 12)), fee, category)

    def test_stops_at_the_return_and_has_a_ceiling(self) -> None:
        self.assertEqual(late_fee(make_loan(returned_on=date(2026, 3, 10)), DRILL, date(2026, 4, 1)), 60)
        self.assertEqual(late_fee(make_loan(), DRILL, date(2027, 3, 8)), MAX_FEE)
`;
/** What else changes in one file, beyond the names. */
const FEE_CHANGES = {
  'toolshed/rules/eligibility.py': [
    ['import Sequence\n', 'import Mapping, Sequence\n'],
    ['loans: Sequence[Loan], today: date)', 'loans: Sequence[Loan], items: Mapping[str, Item], today: date)'],
    ["are all of the member's loans.", "are all of the member's loans, `items` their items by id."],
  ],
  'toolshed/services/loans.py': [
    [
      '        reason = refusal(member, item, self._storage.list_loans(member_id=member_id), today)\n',
      '        loans = self._storage.list_loans(member_id=member_id)\n        reason = refusal(member, item, loans, {past.item_id: self._catalog.get(past.item_id) for past in loans}, today)\n',
    ],
    ['late_fee(closed, today)', 'late_fee(closed, self._catalog.get(closed.item_id), today)'],
  ],
  'tests/test_eligibility.py': [
    ['DRILL = Item("T0001", "Cordless drill", "power")\n', 'DRILL = Item("T0001", "Cordless drill", "power")\nITEMS = {DRILL.id: DRILL}\n'],
    ['date(2026, 3, 31)', 'date(2026, 3, 25)'],
  ],
  'tests/test_cli.py': [['returned 2026-04-03, fee $0.50', 'returned 2026-04-03, fee $0.60'], ['6 days late, $1.50', '6 days late, $3.00']],
  'tests/test_http.py': [['"days": 2, "fee": 50}', '"days": 2, "fee": 60}']],
  'tests/test_loans.py': [['(date(2026, 3, 12), 100)', '(date(2026, 3, 12), 60)']],
  'tests/test_reports.py': [['12, 300)', '12, 660)'], ['2, 50)', '2, 20)']],
  // A teammate's.
  'tests/test_statement.py': [['-3, 75)', '-3, 70)'], ['2, 50)', '2, 60)'], ['(1, 125)', '(1, 130)']],
};

/** A file with the new names and the new fees. */
function renamed(text, path) {
  if (path === FEES) text = swap(text, ...FEE_RULES);
  else if (path === 'tests/test_fees.py') return FEE_TESTS;
  const attribute = path === LOAN ? /\b(self)\.(taken|due|returned)\b/g : /\b(loan|closed|renewed|lend\([^()]*\))\.(taken|due|returned)\b/g;
  text = swap(text.replace(attribute, (_, of, name) => `${of}.${NEW[name]}`), ...(FEE_CHANGES[path] ?? []));
  const lines = text.split('\n').map((line) => {
    if (/make_loan\(|replace\(loan|^            taken=today,|^            due=due_date\(/.test(line) || path === 'toolshed/storage/sqlite.py') line = line.replace(/\b(taken|due|returned)=/g, (_, name) => `${NEW[name]}=`);
    if (path === 'toolshed/storage/sqlite.py') line = line.replace(/taken, due, returned,/, 'lent_on, due_on, returned_on,').replace(/row\["(taken|due|returned)"\]/g, (_, name) => `row["${NEW[name]}"]`);
    if (path === 'toolshed/storage/schema.py' || path === LOAN) line = line.replace(/^    (taken|due|returned)(?= TEXT|: date)/, (_, name) => `    ${NEW[name]}`).replace('until `returned` is', 'until `returned_on` is');
    if (path === 'tests/helpers.py') line = line.replace(/"(taken|due)": date/g, (_, name) => `"${NEW[name]}": date`);
    if (path === 'tests/test_eligibility.py' && !line.includes('ITEMS')) line = line.replace(/(refusal\(.*), (TODAY|LATER)\)/, '$1, ITEMS, $2)');
    return path === FEES || path === 'tests/test_fees.py' ? line : line.replace('late_fee(loan, today)', 'late_fee(loan, items[loan.item_id], today)');
  });
  return lines.join('\n');
}
const inTheirNames = (text, w, path) => (w.renamed ? renamed(text, path) : text);

const FIRST = [LOAN, FEES, 'toolshed/rules/eligibility.py', 'toolshed/services/loans.py', 'toolshed/storage/schema.py', 'toolshed/storage/sqlite.py', 'toolshed/reports/overdue.py', 'toolshed/reports/usage.py', 'toolshed/http/serialize.py'];
const a = [
  ...FIRST.map((path) => only(path, (text) => renamed(text, path))),
  // Then everyone who uses it, a teammate's new files too when they are here.
  { files: (w) => w.paths().filter((path) => path.endsWith('.py') && !FIRST.includes(path)), change: (text, w, path) => renamed(text, path) },
  oldCliGone,
];

// ---- b: a new report, on the loan's fields and the fee ---------------------------------------------------------

const STATEMENT = `from dataclasses import dataclass
from datetime import date

from toolshed.models import Member
from toolshed.rules.fees import days_late, late_fee
from toolshed.services import MemberService
from toolshed.storage import Storage


@dataclass(frozen=True)
class OpenRow:
    loan_id: str
    item: str
    taken: date
    due: date
    days_left: int
    fee: int


@dataclass(frozen=True)
class ReturnedRow:
    loan_id: str
    item: str
    taken: date
    returned: date
    days_late: int
    fee: int


@dataclass(frozen=True)
class Statement:
    member: Member
    open: list[OpenRow]
    returned: list[ReturnedRow]

    @property
    def late(self) -> int:
        return sum(row.days_left < 0 for row in self.open)

    @property
    def fees(self) -> int:
        return sum(row.fee for row in [*self.open, *self.returned])


def statement(storage: Storage, member_id: str, today: date) -> Statement:
    """What a member has, had and owes: the loan due first and the latest return at the top."""
    member = MemberService(storage).get(member_id)
    items = {item.id: item for item in storage.list_items()}
    open_rows: list[OpenRow] = []
    returned_rows: list[ReturnedRow] = []
    for loan in storage.list_loans(member_id=member_id):
        name = items[loan.item_id].name
        fee = late_fee(loan, today)
        if loan.returned is None:
            open_rows.append(OpenRow(loan.id, name, loan.taken, loan.due, (loan.due - today).days, fee))
        else:
            returned_rows.append(ReturnedRow(loan.id, name, loan.taken, loan.returned, days_late(loan, today), fee))
    return Statement(
        member,
        sorted(open_rows, key=lambda row: (row.due, row.loan_id)),
        sorted(returned_rows, key=lambda row: (row.returned, row.loan_id), reverse=True),
    )
`;
const STATEMENT_TESTS = `import io
import tempfile
import unittest
from datetime import date
from pathlib import Path

from tests.helpers import TODAY, make_storage
from toolshed.cli import main
from toolshed.errors import NotFound
from toolshed.http import create_app
from toolshed.reports.statement import statement
from toolshed.services import LoanService


class StatementTest(unittest.TestCase):
    def setUp(self) -> None:
        self.storage = make_storage()

    def test_open_loans_then_returned_ones_with_the_totals(self) -> None:
        loans = LoanService(self.storage)
        loans.lend("T0001", "M0002", date(2026, 3, 1))
        loans.give_back("L0001", date(2026, 3, 10))
        loans.lend("T0002", "M0002", date(2026, 3, 18))
        loans.lend("T0003", "M0002", date(2026, 3, 10))
        found = statement(self.storage, "M0002", TODAY)
        self.assertEqual([(row.item, row.days_left, row.fee) for row in found.open], [("Hedge trimmer", -3, 75), ("Claw hammer", 5, 0)])
        self.assertEqual([(row.item, row.days_late, row.fee) for row in found.returned], [("Cordless drill", 2, 50)])
        self.assertEqual((found.late, found.fees), (1, 125))

    def test_no_loans_and_no_member(self) -> None:
        self.assertEqual(statement(self.storage, "M0001", TODAY).open, [])
        with self.assertRaises(NotFound):
            statement(self.storage, "M9999", TODAY)

    def test_the_command_and_the_endpoint(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            out = io.StringIO()
            for command in (["seed"], ["statement", "M0002"]):
                self.assertEqual(main(["--db", str(Path(folder) / "shed.db"), "--today", "2026-03-20", *command], out), 0)
        self.assertEqual(out.getvalue().splitlines()[0], "Jonas Weber")
        seen: list[str] = []
        environ = {"REQUEST_METHOD": "GET", "PATH_INFO": "/members/M0001/statement", "wsgi.input": io.BytesIO()}
        list(create_app(self.storage, today=lambda: TODAY)(environ, lambda status, headers: seen.append(status)))
        self.assertEqual(seen, ["200 OK"])
`;
const PRINT_STATEMENT = `

def print_statement(found: Statement, out: TextIO) -> None:
    print(found.member.name, file=out)
    if not found.open and not found.returned:
        print("No loans", file=out)
        return
    for row in found.open:
        left = f"{row.days_left} days left" if row.days_left >= 0 else f"{-row.days_left} days late"
        print(f"{row.loan_id}  {row.item}  taken {row.taken}, due {row.due}, {left}, {format_cents(row.fee)}", file=out)
    for past in found.returned:
        print(f"{past.loan_id}  {past.item}  taken {past.taken}, returned {past.returned}, {past.days_late} days late, {format_cents(past.fee)}", file=out)
    print(f"{len(found.open)} open, {found.late} late, {format_cents(found.fees)} in fees", file=out)
`;
const STATEMENT_JSON = `

def statement_json(statement: Statement) -> dict[str, Any]:
    return {
        "member": member_json(statement.member),
        "open": [
            {"loan": row.loan_id, "item": row.item, "taken": row.taken.isoformat(), "due": row.due.isoformat(), "days_left": row.days_left, "fee": row.fee}
            for row in statement.open
        ],
        "returned": [
            {"loan": row.loan_id, "item": row.item, "taken": row.taken.isoformat(), "returned": row.returned.isoformat(), "days_late": row.days_late, "fee": row.fee}
            for row in statement.returned
        ],
        "totals": {"open": len(statement.open), "late": statement.late, "fees": statement.fees},
    }
`;
const APP = 'toolshed/http/app.py';
const SERIALIZE = 'toolshed/http/serialize.py';
const RUN_END = '        make_server("127.0.0.1", args.port, create_app(storage)).serve_forever()\n';
/** Where people add a test to a test file they share: at its end, or after another test. */
const CLI_TESTS = ['<    def test_an_error_is_one_line_and_exit_code_1(', '<    def test_reports(', '<    def test_lends_renews_and_takes_back('];
const HTTP_TESTS = ['<    def test_errors_have_a_status_and_a_reason(', '<    def test_lists_what_is_overdue(', '<    def test_a_loan_from_start_to_end('];
const NEW_COMMAND = ['    commands.add_parser("usage", help="list how much each item is used")\n', '    items.add_argument("--available", action="store_true")\n', '    lend.add_argument("member")\n'];
const NEW_BRANCH = ['<    elif args.command == "serve":\n', '<    elif args.command == "join":\n', '<    elif args.command == "usage":\n'];

const b = [
  only('toolshed/reports/statement.py', (text, w, path) => inTheirNames(STATEMENT, w, path)),
  inCli('import Statement, statement', 'from toolshed.reports.statement import Statement, statement\n', 'from toolshed.reports.overdue import overdue\n'),
  inCli('add_parser("statement"', '\n    of_member = commands.add_parser("statement", help="list a member\'s loans and what they owe")\n    of_member.add_argument("member")\n', ...NEW_COMMAND),
  inCli('args.command == "statement"', '    elif args.command == "statement":\n        print_statement(statement(storage, args.member, today), out)\n', ...NEW_BRANCH),
  inCli('def print_statement', PRINT_STATEMENT, RUN_END),
  only(SERIALIZE, (text) => insert(text, 'import Statement\n', 'from toolshed.reports.statement import Statement\n', ['from toolshed.reports.overdue import OverdueRow\n'])),
  only(SERIALIZE, (text) => (text.includes('def statement_json') ? text : text + STATEMENT_JSON)),
  only(APP, (text) => swap(text, ['member_json, overdue_json\n', 'member_json, overdue_json, statement_json\n'])),
  only(APP, (text) => insert(text, 'import statement\n', 'from toolshed.reports.statement import statement\n', ['from toolshed.reports.overdue import overdue\n'])),
  only(APP, (text) => insert(text, 'def get_statement', '\n    def get_statement(self, query: dict[str, str], body: Any, id: str) -> tuple[int, Any]:\n        return 200, statement_json(statement(self._storage, id, self._today()))\n', ['        return 200, member_json(self._members.get(id))\n'])),
  only(APP, (text) => insert(text, '/statement"', '    router.add("GET", "/members/<id>/statement", api.get_statement)\n', ['    router.add("GET", "/members/<id>", api.get_member)\n'])),
  only('tests/test_statement.py', (text, w, path) => inTheirNames(STATEMENT_TESTS, w, path)),
  only('tests/test_cli.py', (text, w) => insert(text, 'def test_statement', '    def test_statement(self) -> None:\n        self.assertEqual(self.toolshed("statement", "M0002"), ["Jonas Weber", "L0002  Claw hammer  taken 2026-03-17, due 2026-03-24, 4 days left, $0.00", "1 open, 0 late, $0.00 in fees"])\n        self.toolshed("join", "Ann")\n        self.assertEqual(self.toolshed("statement", "M0004"), ["Ann", "No loans"])\n\n', CLI_TESTS, w.place), 3),
  only('tests/test_http.py', (text, w) => insert(text, 'def test_the_statement', '    def test_the_statement_of_a_member(self) -> None:\n        self.request("POST", "/loans", {"item": "T0001", "member": "M0001"})\n        status, found = self.request("GET", "/members/M0001/statement")\n        self.assertEqual((status, found["member"]["name"], found["totals"]), (200, "Amara Okafor", {"open": 1, "late": 0, "fees": 0}))\n        self.assertEqual(self.request("GET", "/members/M9999/statement")[0], 404)\n\n', HTTP_TESTS, w.place), 3),
  oldCliGone,
];

// ---- c: the command line becomes a package ---------------------------------------------------------------------

/** cli.py, as it is by now, in three modules. */
function split(source) {
  const [head, rest] = source.split(/(?=^def build_parser)/m);
  const [parser, commands] = [rest.slice(0, rest.search(/^def run\(/m)), rest.slice(rest.search(/^def run\(/m), rest.search(/^def main\(/m))];
  const imports = head.split('\n').filter((line) => /^(from|import) /.test(line));
  const own = imports.filter((line) => line.startsWith('from toolshed.') && !line.includes('ToolshedError')).map((line) => line.replace('SqliteStorage, Storage', 'Storage'));
  return {
    [PARSER]: `"""The commands and their options."""\n\nimport argparse\nfrom datetime import date\n\n\n${parser.trimEnd()}\n`,
    [COMMANDS]: `"""What each command does."""\n\nimport argparse\nfrom datetime import date\nfrom typing import TextIO\nfrom wsgiref.simple_server import make_server\n\n${own.join('\n')}\n\n\n${commands.trimEnd()}\n`,
    [MAIN]: `"""The command line used at the desk."""\n\nimport sys\nfrom collections.abc import Sequence\nfrom typing import TextIO\n\nfrom toolshed.cli.commands import run\nfrom toolshed.cli.parser import build_parser\nfrom toolshed.errors import ToolshedError\nfrom toolshed.storage import SqliteStorage\n\n\n${source.slice(source.search(/^def main\(/m)).trimEnd()}\n`,
  };
}
const COMMAND_TESTS = `import subprocess
import sys
import tomllib
import unittest
from importlib import import_module
from pathlib import Path

from toolshed.cli.parser import build_parser

ROOT = Path(__file__).parent.parent


class CommandTest(unittest.TestCase):
    def test_every_command_is_still_there(self) -> None:
        for line in ("seed", "items saw --available", "join Ann", "lend T1 M1", "return L1", "renew L1", "overdue", "usage", "serve"):
            self.assertEqual(build_parser().parse_args(line.split()).command, line.split()[0])
        self.assertFalse((ROOT / "toolshed" / "cli.py").exists())

    def test_the_module_and_the_installed_command_start_main(self) -> None:
        shown = subprocess.run([sys.executable, "-m", "toolshed", "--help"], cwd=ROOT, capture_output=True, text=True)
        self.assertEqual((shown.returncode, "overdue" in shown.stdout), (0, True))
        project = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]
        module, function = project["scripts"]["toolshed"].split(":")
        self.assertTrue(callable(getattr(import_module(module), function)))
`;
const SCRIPTS = '\n[project.scripts]\ntoolshed = "toolshed.cli:main"\n';
const BUILD_SYSTEM = '[build-system]\nrequires = ["setuptools>=75"]\nbuild-backend = "setuptools.build_meta"\n\n';
/** cli.py as this agent has it, kept for when it is gone. */
const source = (w) => {
  if (w.has(CLI)) w.sources.set(CLI, w.read(CLI));
  return w.sources.get(CLI);
};
const module = (path) => only(path, (text, w) => split(source(w))[path]);

const c = [
  module(PARSER),
  module(COMMANDS),
  module(MAIN),
  { files: () => [CLI], change: (text, w) => (source(w), null) },
  only(PYPROJECT, (text) => (text === null ? `${BUILD_SYSTEM}[project]\nname = "toolshed"\nversion = "0.1.0"\ndescription = "The back office of a tool-lending library"\nrequires-python = ">=3.12"\n${SCRIPTS}` : insert(text, '[project.scripts]', SCRIPTS, ['requires-python = ">=3.12"\n']))),
  only('README.md', (text) => swap(text, ['  cli.py       the command line\n', '  cli/         the command line: the parser, the commands, the start\n'])),
  only('tests/test_command.py', () => COMMAND_TESTS),
];

// ---- d: a note with the return, on the lines of the loan that a renames ----------------------------------------

const NOTE_TESTS = `import io
import json
import tempfile
import unittest
from pathlib import Path

from tests.helpers import TODAY, make_storage
from toolshed.cli import main
from toolshed.http import create_app
from toolshed.models import Item, Member
from toolshed.services import LoanService
from toolshed.storage import SqliteStorage


class NoteTest(unittest.TestCase):
    def test_both_storages_keep_the_note(self) -> None:
        sqlite = SqliteStorage(":memory:")
        self.addCleanup(sqlite.close)
        sqlite.save_item(Item("T0001", "Cordless drill", "power"))
        sqlite.save_member(Member("M0001", "Amara Okafor"))
        for storage in (make_storage(), sqlite):
            loans = LoanService(storage)
            self.assertEqual(loans.lend("T0001", "M0001", TODAY).note, "")
            loans.give_back("L0001", TODAY, "no charger")
            self.assertEqual(loans.get("L0001").note, "no charger")

    def test_the_command(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            db, out = str(Path(folder) / "shed.db"), io.StringIO()
            for command in (["seed"], ["return", "L0002", "--note", "no charger"]):
                self.assertEqual(main(["--db", db, "--today", "2026-03-20", *command], out), 0)
            storage = SqliteStorage(db)
            self.addCleanup(storage.close)
            self.assertEqual(LoanService(storage).get("L0002").note, "no charger")

    def test_the_endpoint(self) -> None:
        storage = make_storage()
        LoanService(storage).lend("T0001", "M0001", TODAY)
        body = json.dumps({"note": "no charger"}).encode()
        environ = {"REQUEST_METHOD": "POST", "PATH_INFO": "/loans/L0001/return", "CONTENT_LENGTH": str(len(body)), "wsgi.input": io.BytesIO(body)}
        answer = b"".join(create_app(storage, today=lambda: TODAY)(environ, lambda status, headers: None))
        self.assertEqual(json.loads(answer)["note"], "no charger")
`;
const SCHEMA = 'toolshed/storage/schema.py';
const SQLITE = 'toolshed/storage/sqlite.py';
const LOANS = 'toolshed/services/loans.py';

const d = [
  only(LOAN, (text) => insert(text, 'note: str', '    note: str = ""\n', ['    renewals: int = 0\n'])),
  only(SCHEMA, (text, w) => (text.includes('note TEXT') ? text : w.place === 0 ? swap(text, ['renewals INTEGER NOT NULL\n', 'renewals INTEGER NOT NULL,\n    note TEXT NOT NULL\n']) : swap(text, ['    id TEXT PRIMARY KEY,\n    item_id', '    id TEXT PRIMARY KEY,\n    note TEXT NOT NULL,\n    item_id'])), 2),
  only(SQLITE, (text) => swap(text, ['renewals) VALUES (?, ?, ?, ?, ?, ?, ?)', 'renewals, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'])),
  only(SQLITE, (text) => insert(text, 'loan.note', '                loan.note,\n', ['                loan.renewals,\n'])),
  only(SQLITE, (text) => insert(text, 'row["note"]', '        note=row["note"],\n', ['        renewals=row["renewals"],\n'])),
  only(LOANS, (text) => swap(text, ['def give_back(self, loan_id: str, today: date)', 'def give_back(self, loan_id: str, today: date, note: str = "")'])),
  only(LOANS, (text) => text.replace(/(replace\(loan, returned\w*=today)\)/, '$1, note=note)')),
  only(SERIALIZE, (text) => insert(text, 'loan.note', '        "note": loan.note,\n', ['        "renewals": loan.renewals,\n'])),
  only(APP, (text) => swap(text, ['        loan, fee = self._loans.give_back(id, self._today())\n', '        note = str(body.get("note", "")) if isinstance(body, dict) else ""\n        loan, fee = self._loans.give_back(id, self._today(), note)\n'])),
  inCli('"--note"', '    give_back.add_argument("--note", default="", help="the state it came back in")\n', '    give_back.add_argument("loan")\n'),
  { files: cli, change: (text) => swap(text, ['give_back(args.loan, today)', 'give_back(args.loan, today, args.note)']) },
  only('tests/test_http.py', (text) => swap(text, ['"renewals": 0}))', '"renewals": 0, "note": ""}))'])),
  only('tests/test_cli.py', (text, w) => insert(text, 'def test_a_return_with_a_note', '    def test_a_return_with_a_note(self) -> None:\n        self.assertEqual(self.toolshed("return", "L0002", "--note", "no charger"), ["L0002  returned 2026-03-20, fee $0.00"])\n\n', CLI_TESTS, w.place), 3),
  only('tests/test_notes.py', () => NOTE_TESTS),
  oldCliGone,
];

// ---- e: a new command and endpoint next to b's, and the dependency they need, in the file c creates ------------

const LABELS = `"""Labels for the shelves: a name, an id and, when segno is installed, a QR code."""

import io

from toolshed.models import Item

try:
    import segno
except ImportError:
    segno = None


def label(item: Item) -> list[str]:
    lines = [item.name, f"{item.id} [{item.category}]"]
    if segno is not None:
        drawn = io.StringIO()
        segno.make(item.id).terminal(drawn, compact=True)
        lines += drawn.getvalue().splitlines()
    return lines
`;
const LABEL_TESTS = `import io
import json
import tempfile
import tomllib
import unittest
from pathlib import Path

from tests.helpers import make_storage
from toolshed.cli import main
from toolshed.http import create_app
from toolshed.labels import label
from toolshed.models import Item


class LabelTest(unittest.TestCase):
    def test_the_name_and_the_id(self) -> None:
        self.assertEqual(label(Item("T0001", "Cordless drill", "power"))[:2], ["Cordless drill", "T0001 [power]"])

    def test_the_command(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            out = io.StringIO()
            for command in (["seed"], ["label", "T0002"]):
                self.assertEqual(main(["--db", str(Path(folder) / "shed.db"), *command], out), 0)
        self.assertEqual(out.getvalue().splitlines()[0], "Circular saw")

    def test_the_endpoint(self) -> None:
        environ = {"REQUEST_METHOD": "GET", "PATH_INFO": "/items/T0002/label", "wsgi.input": io.BytesIO()}
        answer = json.loads(b"".join(create_app(make_storage())(environ, lambda status, headers: None)))
        self.assertEqual((answer["item"], answer["lines"][:2]), ("T0002", ["Claw hammer", "T0002 [hand]"]))

    def test_the_extra(self) -> None:
        project = tomllib.loads((Path(__file__).parent.parent / "pyproject.toml").read_text())["project"]
        self.assertEqual(project["optional-dependencies"]["labels"], ["segno>=1.6"])
`;
const EXTRA = '\n[project.optional-dependencies]\nlabels = ["segno>=1.6"]\n';

const e = [
  only('toolshed/labels.py', () => LABELS),
  only(PYPROJECT, (text) => (text === null ? `[project]\nname = "toolshed"\nversion = "0.1.0"\nrequires-python = ">=3.12"\n${EXTRA}` : insert(text, '[project.optional-dependencies]', EXTRA, ['requires-python = ">=3.12"\n']))),
  inCli('import label', 'from toolshed.labels import label\n', 'from toolshed.http import create_app\n'),
  inCli('add_parser("label"', '\n    shelf = commands.add_parser("label", help="print the label of an item")\n    shelf.add_argument("item")\n', ...NEW_COMMAND),
  inCli('args.command == "label"', '    elif args.command == "label":\n        print("\\n".join(label(CatalogService(storage).get(args.item))), file=out)\n', ...NEW_BRANCH),
  only(APP, (text, w) => insert(text, 'import label', 'from toolshed.labels import label\n', ['<from toolshed.reports.overdue import overdue\n', 'from toolshed.services import CatalogService, LoanService, MemberService\n'], w.place), 2),
  only(APP, (text) => insert(text, 'def get_label', '    def get_label(self, query: dict[str, str], body: Any, id: str) -> tuple[int, Any]:\n        return 200, {"item": id, "lines": label(self._catalog.get(id))}\n\n', ['<    def get_member('])),
  only(APP, (text) => insert(text, '/label"', '    router.add("GET", "/items/<id>/label", api.get_label)\n', ['    router.add("GET", "/items", api.list_items)\n'])),
  only('tests/test_cli.py', (text, w) => insert(text, 'def test_label', '    def test_label(self) -> None:\n        self.assertEqual(self.toolshed("label", "T0003")[:2], ["Claw hammer", "T0003 [hand]"])\n        self.assertEqual(self.toolshed("label", "T0099", code=1), ["error: no item with id \'T0099\'"])\n\n', CLI_TESTS, w.place), 3),
  only('tests/test_http.py', (text, w) => insert(text, 'def test_the_label', '    def test_the_label_of_an_item(self) -> None:\n        self.assertEqual(self.request("GET", "/items/T0001/label")[1]["lines"][0], "Cordless drill")\n        self.assertEqual(self.request("GET", "/items/T0099/label")[0], 404)\n\n', HTTP_TESTS, w.place), 3),
  only('tests/test_labels.py', () => LABEL_TESTS),
  oldCliGone,
];

/** By developer: the goals, and the task's own test file, which must be on main and pass. */
export const TASKS = {
  'dev-a': { goals: a, tests: 'tests/test_fees.py' },
  'dev-b': { goals: b, tests: 'tests/test_statement.py' },
  'dev-c': { goals: c, tests: 'tests/test_command.py' },
  'dev-d': { goals: d, tests: 'tests/test_notes.py' },
  'dev-e': { goals: e, tests: 'tests/test_labels.py' },
};
/** The files that somebody moves or splits, and who. */
export const MOVED = { by: 'dev-c', files: (path) => path === CLI };

/** What an agent knows from its checkout, or from a line co-op `said`. */
export function learn(w, said = '') {
  w.renamed ||= /lent_on/.test(w.read(LOAN) ?? '') || /toolshed\/models\/loan\.py no longer has/.test(said);
}

/** The commands that test everything, or one file. */
export const check = (file) => [['python3', '-B', '-m', 'unittest', ...(file ? [file.replace('.py', '').replace('/', '.')] : [])]];

/** For a scenario's own tasks: files that go elsewhere in one command. `change` is what else becomes of a file on the way. */
export const move = (command, isOld, newOf, change = (text) => text) => ({
  command,
  files: (w) => [...new Set([...w.paths().filter(isOld), ...(w.sources?.keys() ?? [])])].flatMap((path) => [newOf(path), path]),
  change(text, w, path) {
    if (isOld(path)) {
      if (text !== null) w.sources.set(path, text);
      return null;
    }
    const old = [...w.paths().filter(isOld), ...w.sources.keys()].find((one) => newOf(one) === path);
    const source = w.read(old) ?? w.sources.get(old);
    const made = (w.made ??= new Map());
    // Made once from each text: what is done to it in its new place stays.
    if (text !== null && made.get(path) === source) return text;
    made.set(path, source);
    return change(source);
  },
});
