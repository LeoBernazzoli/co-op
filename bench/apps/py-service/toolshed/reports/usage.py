from collections import Counter
from dataclasses import dataclass
from datetime import date

from toolshed.storage import Storage


@dataclass(frozen=True)
class UsageRow:
    item: str
    loans: int
    days_out: int


def usage(storage: Storage, today: date) -> list[UsageRow]:
    """How much each item is used, the busiest first; items never lent are left out."""
    loans: Counter[str] = Counter()
    days: Counter[str] = Counter()
    for loan in storage.list_loans():
        loans[loan.item_id] += 1
        days[loan.item_id] += ((loan.returned or today) - loan.taken).days
    names = {item.id: item.name for item in storage.list_items()}
    rows = [UsageRow(names[item_id], count, days[item_id]) for item_id, count in loans.items()]
    return sorted(rows, key=lambda row: (-row.days_out, row.item))
