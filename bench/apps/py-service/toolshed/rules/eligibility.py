"""Who may borrow what."""

from collections.abc import Sequence
from datetime import date

from toolshed.models import Item, Loan, Member
from toolshed.rules.fees import late_fee

MAX_OPEN_LOANS = {"basic": 3, "supporter": 6}
FEE_LIMIT = 1000


def refusal(member: Member, item: Item, loans: Sequence[Loan], today: date) -> str | None:
    """Why the member may not take the item now, or None. `loans` are all of the member's loans."""
    if member.blocked:
        return f"{member.name} is blocked"
    if item.retired:
        return f"{item.name} is retired"
    open_loans = [loan for loan in loans if loan.is_open]
    if any(loan.is_overdue(today) for loan in open_loans):
        return f"{member.name} has an overdue loan"
    if len(open_loans) >= MAX_OPEN_LOANS[member.level]:
        return f"{member.name} already has {len(open_loans)} open loans"
    if sum(late_fee(loan, today) for loan in loans) > FEE_LIMIT:
        return f"{member.name} owes too much in late fees"
    return None
