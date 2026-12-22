from dataclasses import replace

from toolshed.errors import Invalid, NotFound
from toolshed.models import LEVELS, Member
from toolshed.services.ids import next_id
from toolshed.storage import Storage


class MemberService:
    def __init__(self, storage: Storage) -> None:
        self._storage = storage

    def join(self, name: str, level: str = "basic") -> Member:
        if not name.strip():
            raise Invalid("a member needs a name")
        if level not in LEVELS:
            raise Invalid(f"unknown level {level!r}: use one of {', '.join(LEVELS)}")
        member = Member(next_id("M", (member.id for member in self._storage.list_members())), name.strip(), level)
        self._storage.save_member(member)
        return member

    def get(self, member_id: str) -> Member:
        member = self._storage.get_member(member_id)
        if member is None:
            raise NotFound("member", member_id)
        return member

    def set_blocked(self, member_id: str, blocked: bool) -> Member:
        member = replace(self.get(member_id), blocked=blocked)
        self._storage.save_member(member)
        return member
