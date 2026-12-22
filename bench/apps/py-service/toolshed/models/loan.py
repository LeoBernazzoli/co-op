from dataclasses import dataclass
from datetime import date


@dataclass(frozen=True)
class Loan:
    """An item in a member's hands, until `returned` is set."""

    id: str
    item_id: str
    member_id: str
    taken: date
    due: date
    returned: date | None = None
    renewals: int = 0

    @property
    def is_open(self) -> bool:
        return self.returned is None

    def is_overdue(self, today: date) -> bool:
        return self.is_open and today > self.due
