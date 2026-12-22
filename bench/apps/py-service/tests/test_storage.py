import unittest
from datetime import date

from tests.helpers import make_loan
from toolshed.models import Item, Member
from toolshed.storage import MemoryStorage, SqliteStorage, Storage


class StorageContract:
    """What every storage does, run against each of them below."""

    storage: Storage

    def test_an_unknown_id_is_none(self) -> None:
        self.assertIsNone(self.storage.get_item("T9999"))
        self.assertIsNone(self.storage.get_member("M9999"))
        self.assertIsNone(self.storage.get_loan("L9999"))

    def test_items_and_members_come_back_as_saved(self) -> None:
        item, member = Item("T0001", "Drill", "power", retired=True), Member("M0001", "Ann", "supporter", blocked=True)
        self.storage.save_item(item)
        self.storage.save_member(member)
        self.assertEqual(self.storage.get_item("T0001"), item)
        self.assertEqual(self.storage.list_members(), [member])

    def test_a_loan_comes_back_as_saved_open_and_returned(self) -> None:
        self._parents()
        self.storage.save_loan(make_loan())
        self.assertEqual(self.storage.get_loan("L0001"), make_loan())
        closed = make_loan(returned=date(2026, 3, 5), renewals=1)
        self.storage.save_loan(closed)
        self.assertEqual(self.storage.list_loans(), [closed])

    def test_loans_by_member_and_by_item(self) -> None:
        self._parents()
        self.storage.save_loan(make_loan("L0002", member_id="M0002"))
        self.storage.save_loan(make_loan("L0001"))
        self.assertEqual([loan.id for loan in self.storage.list_loans()], ["L0001", "L0002"])
        self.assertEqual([loan.id for loan in self.storage.list_loans(member_id="M0002")], ["L0002"])
        self.assertEqual(self.storage.list_loans(member_id="M0002", item_id="T0002"), [])

    def _parents(self) -> None:
        self.storage.save_item(Item("T0001", "Drill", "power"))
        self.storage.save_member(Member("M0001", "Ann"))
        self.storage.save_member(Member("M0002", "Ben"))


class MemoryStorageTest(StorageContract, unittest.TestCase):
    def setUp(self) -> None:
        self.storage = MemoryStorage()


class SqliteStorageTest(StorageContract, unittest.TestCase):
    def setUp(self) -> None:
        self.storage = SqliteStorage(":memory:")
        self.addCleanup(self.storage.close)
