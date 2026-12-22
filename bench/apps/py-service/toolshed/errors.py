"""What can go wrong in a way the caller should hear about."""


class ToolshedError(Exception):
    """Base of every error a use case raises on purpose."""


class NotFound(ToolshedError):
    def __init__(self, kind: str, key: str) -> None:
        super().__init__(f"no {kind} with id {key!r}")
        self.kind = kind
        self.key = key


class Conflict(ToolshedError):
    """The request is well formed, but the current state does not allow it."""


class Invalid(ToolshedError):
    """The request itself makes no sense."""
