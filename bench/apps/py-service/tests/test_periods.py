import unittest
from datetime import date

from tests.helpers import make_loan
from toolshed.models import Member
from toolshed.rules.periods import can_renew, due_date


class DueDateTest(unittest.TestCase):
    def test_depends_on_the_level(self) -> None:
        self.assertEqual(due_date(Member("M1", "A"), date(2026, 3, 1)), date(2026, 3, 8))
        self.assertEqual(due_date(Member("M1", "A", "supporter"), date(2026, 3, 1)), date(2026, 3, 15))


class CanRenewTest(unittest.TestCase):
    def test_until_the_due_date(self) -> None:
        self.assertTrue(can_renew(make_loan(), date(2026, 3, 8)))
        self.assertFalse(can_renew(make_loan(), date(2026, 3, 9)))

    def test_twice_at_most(self) -> None:
        self.assertTrue(can_renew(make_loan(renewals=1), date(2026, 3, 2)))
        self.assertFalse(can_renew(make_loan(renewals=2), date(2026, 3, 2)))

    def test_not_after_the_return(self) -> None:
        self.assertFalse(can_renew(make_loan(returned=date(2026, 3, 2)), date(2026, 3, 3)))
