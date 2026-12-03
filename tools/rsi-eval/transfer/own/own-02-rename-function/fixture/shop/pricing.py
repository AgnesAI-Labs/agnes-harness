"""Order pricing."""


def calc_total(items, tax_rate=0.0):
    """Total of `items` (dicts with `price` and `qty`) including tax, rounded to cents."""
    subtotal = sum(item["price"] * item["qty"] for item in items)
    return round(subtotal * (1 + tax_rate), 2)


def calc_discount(total, percent):
    """The discount on `total` for a percentage, rounded to cents."""
    return round(total * percent / 100, 2)
