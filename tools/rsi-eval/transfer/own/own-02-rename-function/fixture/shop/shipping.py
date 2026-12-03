"""Shipping costs."""

BASE_FEE = 4.90
PER_KG = 1.25


def calc_total_weight(items):
    """Total weight in kg of `items` (dicts with `weight_kg` and `qty`)."""
    return round(sum(item.get("weight_kg", 0) * item["qty"] for item in items), 3)


def shipping_cost(items):
    return round(BASE_FEE + PER_KG * calc_total_weight(items), 2)
