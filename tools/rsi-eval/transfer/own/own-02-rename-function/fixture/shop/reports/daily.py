"""The end-of-day report."""
from shop.pricing import calc_discount, calc_total

# Metric name -> function of (items, tax_rate).
HANDLERS = {
    "total": calc_total,
    "discount_10": lambda items, tax_rate: calc_discount(calc_total(items, tax_rate), 10),
}


def summary(orders, tax_rate):
    """Sum each metric over a list of orders (each a list of items)."""
    return {name: round(sum(fn(items, tax_rate) for items in orders), 2) for name, fn in HANDLERS.items()}
