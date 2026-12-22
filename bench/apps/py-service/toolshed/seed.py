"""Sample records, for a first look and for demos."""

from datetime import date, timedelta

from toolshed.services import CatalogService, LoanService, MemberService
from toolshed.storage import Storage

ITEMS = [
    ("Cordless drill", "power"),
    ("Circular saw", "power"),
    ("Claw hammer", "hand"),
    ("Socket set", "hand"),
    ("Hedge trimmer", "garden"),
    ("Post hole digger", "garden"),
]
MEMBERS = [("Amara Okafor", "supporter"), ("Jonas Weber", "basic"), ("Lucia Ferri", "basic")]


def seed(storage: Storage, today: date) -> None:
    catalog, members, loans = CatalogService(storage), MemberService(storage), LoanService(storage)
    items = [catalog.add(name, category) for name, category in ITEMS]
    people = [members.join(name, level) for name, level in MEMBERS]
    loans.lend(items[0].id, people[0].id, today - timedelta(days=20))
    loans.lend(items[2].id, people[1].id, today - timedelta(days=3))
    returned = loans.lend(items[4].id, people[2].id, today - timedelta(days=30))
    loans.give_back(returned.id, today - timedelta(days=21))
