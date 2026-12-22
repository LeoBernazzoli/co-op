import unittest

from tests.helpers import make_storage
from toolshed.errors import Invalid, NotFound
from toolshed.services import MemberService


class MemberServiceTest(unittest.TestCase):
    def setUp(self) -> None:
        self.members = MemberService(make_storage())

    def test_joins_with_the_next_id(self) -> None:
        self.assertEqual(self.members.join("Lucia Ferri", "supporter").id, "M0003")
        with self.assertRaises(Invalid):
            self.members.join("Lucia Ferri", "gold")

    def test_blocks_and_unblocks(self) -> None:
        self.members.set_blocked("M0002", True)
        self.assertTrue(self.members.get("M0002").blocked)
        self.members.set_blocked("M0002", False)
        self.assertFalse(self.members.get("M0002").blocked)
        with self.assertRaises(NotFound):
            self.members.get("M9999")
