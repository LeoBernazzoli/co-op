from toolshed.models import Item, Loan, Member


class MemoryStorage:
    """For tests, and for trying the API without a file."""

    def __init__(self) -> None:
        self._items: dict[str, Item] = {}
        self._members: dict[str, Member] = {}
        self._loans: dict[str, Loan] = {}

    def save_item(self, item: Item) -> None:
        self._items[item.id] = item

    def get_item(self, item_id: str) -> Item | None:
        return self._items.get(item_id)

    def list_items(self) -> list[Item]:
        return [self._items[key] for key in sorted(self._items)]

    def save_member(self, member: Member) -> None:
        self._members[member.id] = member

    def get_member(self, member_id: str) -> Member | None:
        return self._members.get(member_id)

    def list_members(self) -> list[Member]:
        return [self._members[key] for key in sorted(self._members)]

    def save_loan(self, loan: Loan) -> None:
        self._loans[loan.id] = loan

    def get_loan(self, loan_id: str) -> Loan | None:
        return self._loans.get(loan_id)

    def list_loans(self, *, member_id: str | None = None, item_id: str | None = None) -> list[Loan]:
        return [
            loan
            for _, loan in sorted(self._loans.items())
            if member_id in (None, loan.member_id) and item_id in (None, loan.item_id)
        ]
