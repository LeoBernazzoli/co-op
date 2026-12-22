from dataclasses import dataclass

CATEGORIES = ("hand", "power", "garden")


@dataclass(frozen=True)
class Item:
    """One physical tool. Two identical drills are two items."""

    id: str
    name: str
    category: str
    retired: bool = False
