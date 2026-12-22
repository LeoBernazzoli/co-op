import contextlib
import io
import tempfile
import unittest
from pathlib import Path

from toolshed.cli import main


class CliTest(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.db = str(Path(folder.name) / "shed.db")
        self.toolshed("seed")

    def toolshed(self, *args: str, today: str = "2026-03-20", code: int = 0) -> list[str]:
        out = io.StringIO()
        with contextlib.redirect_stderr(out):
            self.assertEqual(main(["--db", self.db, "--today", today, *args], out), code)
        return out.getvalue().splitlines()

    def test_lists_items(self) -> None:
        self.assertEqual(self.toolshed("items", "saw"), ["T0002  Circular saw  [power]"])

    def test_lends_renews_and_takes_back(self) -> None:
        self.assertEqual(self.toolshed("lend", "T0002", "M0002"), ["L0004  due 2026-03-27"])
        self.assertEqual(self.toolshed("renew", "L0004", today="2026-03-25"), ["L0004  due 2026-04-01"])
        self.assertEqual(self.toolshed("return", "L0004", today="2026-04-03"), ["L0004  returned 2026-04-03, fee $0.50"])

    def test_reports(self) -> None:
        self.assertEqual(self.toolshed("overdue"), ["L0001  Amara Okafor  Cordless drill  due 2026-03-14, 6 days late, $1.50"])
        self.assertEqual(self.toolshed("usage")[0], "Cordless drill  1 loans, 20 days out")

    def test_an_error_is_one_line_and_exit_code_1(self) -> None:
        self.assertEqual(self.toolshed("lend", "T0001", "M0002", code=1), ["error: Cordless drill is already on loan"])
