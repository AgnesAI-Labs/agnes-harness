"""A shopping cart."""
from .pricing import calc_discount, calc_total
from .shipping import shipping_cost


class Cart:
    def __init__(self, tax_rate=0.0):
        self.tax_rate = tax_rate
        self.items = []

    def add(self, name, price, qty=1, weight_kg=0.0):
        self.items.append({"name": name, "price": price, "qty": qty, "weight_kg": weight_kg})

    def total(self, discount_percent=0):
        total = calc_total(self.items, self.tax_rate)
        return round(total - calc_discount(total, discount_percent), 2)

    def total_with_shipping(self):
        return round(self.total() + shipping_cost(self.items), 2)
