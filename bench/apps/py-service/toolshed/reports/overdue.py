from dataclasses import dataclass
from datetime import date

from toolshed.rules.fees import days_late, late_fee
from toolshed.storage import Storage


@dataclass(frozen=True)
class OverdueRow:
    loan_id: str
    member: str
    item: str
    due: date
    days: int
    fee: int


def overdue(storage: Storage, today: date) -> list[OverdueRow]:
    """Every loan past its due date, the latest first."""
    members = {member.id: member for member in storage.list_members()}
    items = {item.id: item for item in storage.list_items()}
    rows = [
        OverdueRow(
            loan_id=loan.id,
            member=members[loan.member_id].name,
            item=items[loan.item_id].name,
            due=loan.due,
            days=days_late(loan, today),
            fee=late_fee(loan, today),
        )
        for loan in storage.list_loans()
        if loan.is_overdue(today)
    ]
    return sorted(rows, key=lambda row: (-row.days, row.loan_id))
