"""Records as the JSON the API returns. The field names are part of the API."""

from typing import Any

from toolshed.models import Item, Loan, Member
from toolshed.reports.overdue import OverdueRow


def item_json(item: Item, available: bool) -> dict[str, Any]:
    return {"id": item.id, "name": item.name, "category": item.category, "available": available}


def member_json(member: Member) -> dict[str, Any]:
    return {"id": member.id, "name": member.name, "level": member.level, "blocked": member.blocked}


def loan_json(loan: Loan) -> dict[str, Any]:
    return {
        "id": loan.id,
        "item": loan.item_id,
        "member": loan.member_id,
        "taken": loan.taken.isoformat(),
        "due": loan.due.isoformat(),
        "returned": loan.returned.isoformat() if loan.returned else None,
        "renewals": loan.renewals,
    }


def overdue_json(row: OverdueRow) -> dict[str, Any]:
    return {"loan": row.loan_id, "member": row.member, "item": row.item, "due": row.due.isoformat(), "days": row.days, "fee": row.fee}
