"""What a late return costs."""

from datetime import date

from toolshed.models import Loan

DAILY_FEE = 25
MAX_FEE = 1500


def days_late(loan: Loan, today: date) -> int:
    """Days past the due date: until the return, or until today while the loan is open."""
    end = loan.returned or today
    return max(0, (end - loan.due).days)


def late_fee(loan: Loan, today: date) -> int:
    """Cents owed for a loan, zero when it is or was on time."""
    return min(MAX_FEE, days_late(loan, today) * DAILY_FEE)
