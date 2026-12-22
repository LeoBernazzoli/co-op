import unittest
from datetime import date

from tests.helpers import make_storage
from toolshed.errors import Conflict, NotFound
from toolshed.services import LoanService

DAY = date(2026, 3, 1)


class LoanServiceTest(unittest.TestCase):
    def setUp(self) -> None:
        self.loans = LoanService(make_storage())

    def test_lends_until_the_members_due_date(self) -> None:
        self.assertEqual(self.loans.lend("T0001", "M0001", DAY).due, date(2026, 3, 15))
        self.assertEqual(self.loans.lend("T0002", "M0002", DAY).due, date(2026, 3, 8))

    def test_an_item_is_lent_to_one_member_at_a_time(self) -> None:
        loan = self.loans.lend("T0001", "M0001", DAY)
        with self.assertRaises(Conflict):
            self.loans.lend("T0001", "M0002", DAY)
        self.loans.give_back(loan.id, DAY)
        self.assertTrue(self.loans.lend("T0001", "M0002", DAY).is_open)

    def test_the_return_reports_the_fee(self) -> None:
        loan = self.loans.lend("T0002", "M0002", DAY)
        closed, fee = self.loans.give_back(loan.id, date(2026, 3, 12))
        self.assertEqual((closed.returned, fee), (date(2026, 3, 12), 100))
        with self.assertRaises(Conflict):
            self.loans.give_back(loan.id, date(2026, 3, 13))

    def test_a_renewal_counts_from_the_day_it_is_made(self) -> None:
        loan = self.loans.lend("T0002", "M0002", DAY)
        renewed = self.loans.renew(loan.id, date(2026, 3, 6))
        self.assertEqual((renewed.due, renewed.renewals), (date(2026, 3, 13), 1))
        with self.assertRaises(Conflict):
            self.loans.renew(loan.id, date(2026, 3, 14))

    def test_an_unknown_loan(self) -> None:
        with self.assertRaises(NotFound):
            self.loans.renew("L9999", DAY)
