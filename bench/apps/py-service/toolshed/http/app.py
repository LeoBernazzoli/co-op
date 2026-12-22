import json
from collections.abc import Callable, Iterable
from datetime import date
from http import HTTPStatus
from typing import Any
from urllib.parse import parse_qs

from toolshed.errors import Conflict, Invalid, NotFound
from toolshed.http.router import Router
from toolshed.http.serialize import item_json, loan_json, member_json, overdue_json
from toolshed.reports.overdue import overdue
from toolshed.services import CatalogService, LoanService, MemberService
from toolshed.storage import Storage

STATUS = {NotFound: 404, Conflict: 409, Invalid: 400}


class Api:
    """One method per endpoint: takes the query, the body and the path's parts, returns status and JSON."""

    def __init__(self, storage: Storage, today: Callable[[], date]) -> None:
        self._storage = storage
        self._today = today
        self._catalog = CatalogService(storage)
        self._members = MemberService(storage)
        self._loans = LoanService(storage)

    def list_items(self, query: dict[str, str], body: Any) -> tuple[int, Any]:
        items = self._catalog.search(query.get("q", ""), category=query.get("category"), available_only=query.get("available") == "1")
        return 200, [item_json(item, self._catalog.is_available(item)) for item in items]

    def get_member(self, query: dict[str, str], body: Any, id: str) -> tuple[int, Any]:
        return 200, member_json(self._members.get(id))

    def lend(self, query: dict[str, str], body: Any) -> tuple[int, Any]:
        if not isinstance(body, dict) or not isinstance(body.get("item"), str) or not isinstance(body.get("member"), str):
            raise Invalid('expected {"item": id, "member": id}')
        return 201, loan_json(self._loans.lend(body["item"], body["member"], self._today()))

    def give_back(self, query: dict[str, str], body: Any, id: str) -> tuple[int, Any]:
        loan, fee = self._loans.give_back(id, self._today())
        return 200, {**loan_json(loan), "fee": fee}

    def renew(self, query: dict[str, str], body: Any, id: str) -> tuple[int, Any]:
        return 200, loan_json(self._loans.renew(id, self._today()))

    def list_overdue(self, query: dict[str, str], body: Any) -> tuple[int, Any]:
        return 200, [overdue_json(row) for row in overdue(self._storage, self._today())]


def create_app(storage: Storage, today: Callable[[], date] = date.today) -> Callable[..., Iterable[bytes]]:
    api = Api(storage, today)
    router = Router()
    router.add("GET", "/items", api.list_items)
    router.add("GET", "/members/<id>", api.get_member)
    router.add("POST", "/loans", api.lend)
    router.add("POST", "/loans/<id>/return", api.give_back)
    router.add("POST", "/loans/<id>/renew", api.renew)
    router.add("GET", "/overdue", api.list_overdue)

    def app(environ: dict[str, Any], start_response: Callable[..., Any]) -> Iterable[bytes]:
        status, payload = _handle(router, environ)
        content = json.dumps(payload).encode()
        start_response(
            f"{status} {HTTPStatus(status).phrase}",
            [("Content-Type", "application/json"), ("Content-Length", str(len(content)))],
        )
        return [content]

    return app


def _handle(router: Router, environ: dict[str, Any]) -> tuple[int, Any]:
    matched = router.match(environ["REQUEST_METHOD"], environ["PATH_INFO"])
    if matched is None:
        return 404, {"error": "no such endpoint"}
    handler, parts = matched
    query = {key: values[-1] for key, values in parse_qs(environ.get("QUERY_STRING", "")).items()}
    try:
        length = int(environ.get("CONTENT_LENGTH") or 0)
        body = json.loads(environ["wsgi.input"].read(length)) if length else None
        return handler(query, body, **parts)
    except json.JSONDecodeError:
        return 400, {"error": "the body is not JSON"}
    except tuple(STATUS) as error:
        return STATUS[type(error)], {"error": str(error)}
