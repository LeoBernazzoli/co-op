import unittest

from toolshed.money import format_cents


class FormatCentsTest(unittest.TestCase):
    def test_formats_dollars_and_cents(self) -> None:
        self.assertEqual([format_cents(n) for n in (0, 5, 125, 100000, -250)], ["$0.00", "$0.05", "$1.25", "$1000.00", "-$2.50"])
