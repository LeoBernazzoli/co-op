from dataclasses import dataclass

LEVELS = ("basic", "supporter")


@dataclass(frozen=True)
class Member:
    id: str
    name: str
    level: str = "basic"
    blocked: bool = False
