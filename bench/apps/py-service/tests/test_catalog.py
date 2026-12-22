import unittest

from tests.helpers import TODAY, make_storage
from toolshed.errors import Conflict, Invalid, NotFound
from toolshed.services import CatalogService, LoanService


class CatalogServiceTest(unittest.TestCase):
    def setUp(self) -> None:
        self.storage = make_storage()
        self.catalog = CatalogService(self.storage)

    def test_adds_an_item_with_the_next_id(self) -> None:
        self.assertEqual(self.catalog.add("  Spade ", "garden").id, "T0004")
        self.assertEqual(self.catalog.get("T0004").name, "Spade")

    def test_refuses_no_name_and_an_unknown_category(self) -> None:
        with self.assertRaises(Invalid):
            self.catalog.add(" ", "garden")
        with self.assertRaises(Invalid):
            self.catalog.add("Boat", "marine")

    def test_searches_by_text_category_and_availability(self) -> None:
        self.assertEqual([item.id for item in self.catalog.search("HAMMER")], ["T0002"])
        self.assertEqual([item.id for item in self.catalog.search(category="garden")], ["T0003"])
        LoanService(self.storage).lend("T0001", "M0001", TODAY)
        self.assertEqual([item.id for item in self.catalog.search(available_only=True)], ["T0002", "T0003"])

    def test_retires_an_item_that_is_not_on_loan(self) -> None:
        self.assertTrue(self.catalog.retire("T0002").retired)
        LoanService(self.storage).lend("T0001", "M0001", TODAY)
        with self.assertRaises(Conflict):
            self.catalog.retire("T0001")
        with self.assertRaises(NotFound):
            self.catalog.retire("T9999")
