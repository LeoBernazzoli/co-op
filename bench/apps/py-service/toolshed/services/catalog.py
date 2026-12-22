from dataclasses import replace

from toolshed.errors import Conflict, Invalid, NotFound
from toolshed.models import CATEGORIES, Item
from toolshed.services.ids import next_id
from toolshed.storage import Storage


class CatalogService:
    def __init__(self, storage: Storage) -> None:
        self._storage = storage

    def add(self, name: str, category: str) -> Item:
        if not name.strip():
            raise Invalid("an item needs a name")
        if category not in CATEGORIES:
            raise Invalid(f"unknown category {category!r}: use one of {', '.join(CATEGORIES)}")
        item = Item(next_id("T", (item.id for item in self._storage.list_items())), name.strip(), category)
        self._storage.save_item(item)
        return item

    def get(self, item_id: str) -> Item:
        item = self._storage.get_item(item_id)
        if item is None:
            raise NotFound("item", item_id)
        return item

    def is_available(self, item: Item) -> bool:
        return not item.retired and not any(loan.is_open for loan in self._storage.list_loans(item_id=item.id))

    def search(self, text: str = "", *, category: str | None = None, available_only: bool = False) -> list[Item]:
        return [
            item
            for item in self._storage.list_items()
            if text.lower() in item.name.lower()
            and category in (None, item.category)
            and (not available_only or self.is_available(item))
        ]

    def retire(self, item_id: str) -> Item:
        item = self.get(item_id)
        if any(loan.is_open for loan in self._storage.list_loans(item_id=item_id)):
            raise Conflict(f"{item.name} is on loan")
        retired = replace(item, retired=True)
        self._storage.save_item(retired)
        return retired
