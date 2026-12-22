import unittest
from datetime import date

from tests.helpers import make_loan
from toolshed.rules.fees import MAX_FEE, days_late, late_fee


class LateFeeTest(unittest.TestCase):
    def test_nothing_until_the_due_date(self) -> None:
        self.assertEqual(late_fee(make_loan(), date(2026, 3, 8)), 0)

    def test_grows_by_the_day_while_the_loan_is_open(self) -> None:
        self.assertEqual(late_fee(make_loan(), date(2026, 3, 9)), 25)
        self.assertEqual(late_fee(make_loan(), date(2026, 3, 12)), 100)

    def test_stops_at_the_return(self) -> None:
        loan = make_loan(returned=date(2026, 3, 10))
        self.assertEqual(days_late(loan, date(2026, 4, 1)), 2)
        self.assertEqual(late_fee(loan, date(2026, 4, 1)), 50)

    def test_has_a_ceiling(self) -> None:
        self.assertEqual(late_fee(make_loan(), date(2027, 3, 8)), MAX_FEE)
