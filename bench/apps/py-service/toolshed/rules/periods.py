"""How long a loan lasts."""

from datetime import date, timedelta

from toolshed.models import Loan, Member

LOAN_DAYS = {"basic": 7, "supporter": 14}
MAX_RENEWALS = 2


def loan_days(member: Member) -> int:
    return LOAN_DAYS[member.level]


def due_date(member: Member, taken: date) -> date:
    return taken + timedelta(days=loan_days(member))


def can_renew(loan: Loan, today: date) -> bool:
    return loan.is_open and not loan.is_overdue(today) and loan.renewals < MAX_RENEWALS
