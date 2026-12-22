"""Records and a filled storage the tests start from."""

from datetime import date

from toolshed.models import Item, Loan, Member
from toolshed.storage import MemoryStorage

TODAY = date(2026, 3, 20)


def make_loan(id: str = "L0001", item_id: str = "T0001", member_id: str = "M0001", **fields: object) -> Loan:
    return Loan(**{"id": id, "item_id": item_id, "member_id": member_id, "taken": date(2026, 3, 1), "due": date(2026, 3, 8), **fields})


def make_storage() -> MemoryStorage:
    """A drill, a hammer and a trimmer; a supporter and a basic member; no loans."""
    storage = MemoryStorage()
    storage.save_item(Item("T0001", "Cordless drill", "power"))
    storage.save_item(Item("T0002", "Claw hammer", "hand"))
    storage.save_item(Item("T0003", "Hedge trimmer", "garden"))
    storage.save_member(Member("M0001", "Amara Okafor", "supporter"))
    storage.save_member(Member("M0002", "Jonas Weber"))
    return storage
