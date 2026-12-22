import sqlite3
from datetime import date

from toolshed.models import Item, Loan, Member
from toolshed.storage.schema import SCHEMA


class SqliteStorage:
    def __init__(self, path: str) -> None:
        self._db = sqlite3.connect(path)
        self._db.row_factory = sqlite3.Row
        self._db.executescript(SCHEMA)

    def close(self) -> None:
        self._db.close()

    def save_item(self, item: Item) -> None:
        self._write("INSERT OR REPLACE INTO items VALUES (?, ?, ?, ?)", (item.id, item.name, item.category, int(item.retired)))

    def get_item(self, item_id: str) -> Item | None:
        row = self._db.execute("SELECT * FROM items WHERE id = ?", (item_id,)).fetchone()
        return _item(row) if row else None

    def list_items(self) -> list[Item]:
        return [_item(row) for row in self._db.execute("SELECT * FROM items ORDER BY id")]

    def save_member(self, member: Member) -> None:
        self._write("INSERT OR REPLACE INTO members VALUES (?, ?, ?, ?)", (member.id, member.name, member.level, int(member.blocked)))

    def get_member(self, member_id: str) -> Member | None:
        row = self._db.execute("SELECT * FROM members WHERE id = ?", (member_id,)).fetchone()
        return _member(row) if row else None

    def list_members(self) -> list[Member]:
        return [_member(row) for row in self._db.execute("SELECT * FROM members ORDER BY id")]

    def save_loan(self, loan: Loan) -> None:
        self._write(
            "INSERT OR REPLACE INTO loans (id, item_id, member_id, taken, due, returned, renewals) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (
                loan.id,
                loan.item_id,
                loan.member_id,
                loan.taken.isoformat(),
                loan.due.isoformat(),
                loan.returned.isoformat() if loan.returned else None,
                loan.renewals,
            ),
        )

    def get_loan(self, loan_id: str) -> Loan | None:
        row = self._db.execute("SELECT * FROM loans WHERE id = ?", (loan_id,)).fetchone()
        return _loan(row) if row else None

    def list_loans(self, *, member_id: str | None = None, item_id: str | None = None) -> list[Loan]:
        rows = self._db.execute(
            "SELECT * FROM loans WHERE (:member IS NULL OR member_id = :member) AND (:item IS NULL OR item_id = :item) ORDER BY id",
            {"member": member_id, "item": item_id},
        )
        return [_loan(row) for row in rows]

    def _write(self, statement: str, values: tuple[object, ...]) -> None:
        with self._db:
            self._db.execute(statement, values)


def _item(row: sqlite3.Row) -> Item:
    return Item(row["id"], row["name"], row["category"], bool(row["retired"]))


def _member(row: sqlite3.Row) -> Member:
    return Member(row["id"], row["name"], row["level"], bool(row["blocked"]))


def _loan(row: sqlite3.Row) -> Loan:
    return Loan(
        id=row["id"],
        item_id=row["item_id"],
        member_id=row["member_id"],
        taken=date.fromisoformat(row["taken"]),
        due=date.fromisoformat(row["due"]),
        returned=date.fromisoformat(row["returned"]) if row["returned"] else None,
        renewals=row["renewals"],
    )
