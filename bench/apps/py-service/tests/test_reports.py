import unittest
from datetime import date

from tests.helpers import TODAY, make_loan, make_storage
from toolshed.reports.overdue import overdue
from toolshed.reports.usage import usage


class ReportsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.storage = make_storage()
        self.storage.save_loan(make_loan("L0001", "T0002", "M0002", due=date(2026, 3, 18)))
        self.storage.save_loan(make_loan("L0002", "T0001", "M0001"))
        self.storage.save_loan(make_loan("L0003", "T0003", "M0001", returned=date(2026, 3, 11)))

    def test_overdue_lists_open_loans_the_latest_first(self) -> None:
        rows = overdue(self.storage, TODAY)
        self.assertEqual([(row.loan_id, row.item, row.days, row.fee) for row in rows], [("L0002", "Cordless drill", 12, 300), ("L0001", "Claw hammer", 2, 50)])

    def test_usage_counts_the_days_out(self) -> None:
        self.storage.save_loan(make_loan("L0004", "T0003", "M0002", taken=date(2026, 3, 15), returned=date(2026, 3, 16)))
        rows = usage(self.storage, TODAY)
        self.assertEqual([(row.item, row.loans, row.days_out) for row in rows], [("Claw hammer", 1, 19), ("Cordless drill", 1, 19), ("Hedge trimmer", 2, 11)])
