from dataclasses import replace
from datetime import date

from toolshed.errors import Conflict, NotFound
from toolshed.models import Loan
from toolshed.rules.eligibility import refusal
from toolshed.rules.fees import late_fee
from toolshed.rules.periods import can_renew, due_date
from toolshed.services.catalog import CatalogService
from toolshed.services.ids import next_id
from toolshed.services.members import MemberService
from toolshed.storage import Storage


class LoanService:
    def __init__(self, storage: Storage) -> None:
        self._storage = storage
        self._catalog = CatalogService(storage)
        self._members = MemberService(storage)

    def get(self, loan_id: str) -> Loan:
        loan = self._storage.get_loan(loan_id)
        if loan is None:
            raise NotFound("loan", loan_id)
        return loan

    def lend(self, item_id: str, member_id: str, today: date) -> Loan:
        item = self._catalog.get(item_id)
        member = self._members.get(member_id)
        reason = refusal(member, item, self._storage.list_loans(member_id=member_id), today)
        if reason:
            raise Conflict(reason)
        if not self._catalog.is_available(item):
            raise Conflict(f"{item.name} is already on loan")
        loan = Loan(
            id=next_id("L", (loan.id for loan in self._storage.list_loans())),
            item_id=item.id,
            member_id=member.id,
            taken=today,
            due=due_date(member, today),
        )
        self._storage.save_loan(loan)
        return loan

    def give_back(self, loan_id: str, today: date) -> tuple[Loan, int]:
        """Closes the loan. Returns it with the late fee in cents."""
        loan = self.get(loan_id)
        if not loan.is_open:
            raise Conflict(f"loan {loan.id} was returned on {loan.returned}")
        closed = replace(loan, returned=today)
        self._storage.save_loan(closed)
        return closed, late_fee(closed, today)

    def renew(self, loan_id: str, today: date) -> Loan:
        loan = self.get(loan_id)
        if not can_renew(loan, today):
            raise Conflict(f"loan {loan.id} cannot be renewed")
        renewed = replace(loan, due=due_date(self._members.get(loan.member_id), today), renewals=loan.renewals + 1)
        self._storage.save_loan(renewed)
        return renewed
