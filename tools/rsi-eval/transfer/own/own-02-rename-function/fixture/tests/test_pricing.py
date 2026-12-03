import unittest

from shop.pricing import calc_discount, calc_total


class PricingTest(unittest.TestCase):
    def test_total_without_tax(self):
        self.assertEqual(calc_total([{"price": 2.5, "qty": 4}]), 10.0)

    def test_total_with_tax(self):
        self.assertEqual(calc_total([{"price": 10.0, "qty": 1}, {"price": 5.0, "qty": 2}], 0.2), 24.0)

    def test_discount(self):
        self.assertEqual(calc_discount(80.0, 15), 12.0)


if __name__ == "__main__":
    unittest.main()
