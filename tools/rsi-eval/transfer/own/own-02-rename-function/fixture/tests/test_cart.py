import unittest

from shop import pricing
from shop.cart import Cart
from shop.reports.daily import summary


class CartTest(unittest.TestCase):
    def test_cart_total_matches_calc_total(self):
        cart = Cart(tax_rate=0.1)
        cart.add("pen", 1.5, qty=4, weight_kg=0.02)
        cart.add("pad", 3.0, qty=2, weight_kg=0.3)
        self.assertEqual(cart.total(), pricing.calc_total(cart.items, 0.1))

    def test_daily_summary(self):
        orders = [[{"price": 10.0, "qty": 1}], [{"price": 20.0, "qty": 2}]]
        self.assertEqual(summary(orders, 0.0), {"total": 50.0, "discount_10": 5.0})


if __name__ == "__main__":
    unittest.main()
