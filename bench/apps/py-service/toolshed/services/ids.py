from collections.abc import Iterable


def next_id(prefix: str, taken: Iterable[str]) -> str:
    """The id after the highest one in use: `L0007` after `L0006`."""
    highest = max((int(key[len(prefix):]) for key in taken), default=0)
    return f"{prefix}{highest + 1:04d}"
