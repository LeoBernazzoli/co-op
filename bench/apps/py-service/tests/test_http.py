import io
import json
import unittest
from datetime import date
from typing import Any

from tests.helpers import TODAY, make_loan, make_storage
from toolshed.http import create_app


class HttpTest(unittest.TestCase):
    def setUp(self) -> None:
        self.storage = make_storage()
        self.app = create_app(self.storage, today=lambda: TODAY)

    def request(self, method: str, path: str, body: Any = None) -> tuple[int, Any]:
        content = b"" if body is None else body if isinstance(body, bytes) else json.dumps(body).encode()
        path, _, query = path.partition("?")
        seen: list[str] = []
        chunks = self.app(
            {"REQUEST_METHOD": method, "PATH_INFO": path, "QUERY_STRING": query, "CONTENT_LENGTH": str(len(content)), "wsgi.input": io.BytesIO(content)},
            lambda status, headers: seen.append(status),
        )
        return int(seen[0].split()[0]), json.loads(b"".join(chunks))

    def test_lists_the_items_that_are_available(self) -> None:
        self.request("POST", "/loans", {"item": "T0001", "member": "M0001"})
        self.assertEqual(self.request("GET", "/items?q=drill"), (200, [{"id": "T0001", "name": "Cordless drill", "category": "power", "available": False}]))
        self.assertEqual([item["id"] for item in self.request("GET", "/items?available=1")[1]], ["T0002", "T0003"])

    def test_a_loan_from_start_to_end(self) -> None:
        status, loan = self.request("POST", "/loans", {"item": "T0001", "member": "M0001"})
        self.assertEqual((status, loan), (201, {"id": "L0001", "item": "T0001", "member": "M0001", "taken": "2026-03-20", "due": "2026-04-03", "returned": None, "renewals": 0}))
        self.assertEqual(self.request("POST", "/loans/L0001/renew")[1]["renewals"], 1)
        status, loan = self.request("POST", "/loans/L0001/return")
        self.assertEqual((status, loan["returned"], loan["fee"]), (200, "2026-03-20", 0))

    def test_lists_what_is_overdue(self) -> None:
        self.storage.save_loan(make_loan(due=date(2026, 3, 18)))
        self.assertEqual(self.request("GET", "/overdue"), (200, [{"loan": "L0001", "member": "Amara Okafor", "item": "Cordless drill", "due": "2026-03-18", "days": 2, "fee": 50}]))

    def test_errors_have_a_status_and_a_reason(self) -> None:
        self.assertEqual(self.request("GET", "/members/M9999"), (404, {"error": "no member with id 'M9999'"}))
        self.assertEqual(self.request("GET", "/nowhere")[0], 404)
        self.assertEqual(self.request("POST", "/loans", {"item": "T0001"})[0], 400)
        self.assertEqual(self.request("POST", "/loans", b"{")[0], 400)
        self.request("POST", "/loans", {"item": "T0001", "member": "M0001"})
        self.assertEqual(self.request("POST", "/loans", {"item": "T0001", "member": "M0002"})[0], 409)
