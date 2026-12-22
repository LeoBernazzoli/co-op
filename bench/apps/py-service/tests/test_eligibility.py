import unittest
from datetime import date

from tests.helpers import TODAY, make_loan
from toolshed.models import Item, Member
from toolshed.rules.eligibility import refusal

DRILL = Item("T0001", "Cordless drill", "power")
JONAS = Member("M0002", "Jonas Weber")
LATER = date(2026, 4, 1)


class RefusalTest(unittest.TestCase):
    def test_nothing_against_it(self) -> None:
        self.assertIsNone(refusal(JONAS, DRILL, [], TODAY))

    def test_a_blocked_member_and_a_retired_item(self) -> None:
        self.assertEqual(refusal(Member("M1", "Ann", blocked=True), DRILL, [], TODAY), "Ann is blocked")
        self.assertEqual(refusal(JONAS, Item("T1", "Old saw", "hand", retired=True), [], TODAY), "Old saw is retired")

    def test_an_overdue_loan(self) -> None:
        self.assertEqual(refusal(JONAS, DRILL, [make_loan()], TODAY), "Jonas Weber has an overdue loan")

    def test_the_number_of_open_loans_by_level(self) -> None:
        loans = [make_loan(id=f"L{n}", due=LATER) for n in range(3)]
        self.assertEqual(refusal(JONAS, DRILL, loans, TODAY), "Jonas Weber already has 3 open loans")
        self.assertIsNone(refusal(Member("M1", "Ann", "supporter"), DRILL, loans, TODAY))

    def test_too_much_in_fees(self) -> None:
        late = [make_loan(id=f"L{n}", returned=date(2026, 3, 31)) for n in range(2)]
        self.assertEqual(refusal(JONAS, DRILL, late, LATER), "Jonas Weber owes too much in late fees")
        self.assertIsNone(refusal(JONAS, DRILL, late[:1], LATER))
