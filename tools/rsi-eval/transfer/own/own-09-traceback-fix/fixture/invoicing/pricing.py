"""Order totals and coupon discounts."""

COUPONS = {"SPRING10": 0.10, "VIP20": 0.20, "WELCOME5": 0.05}


def line_total(line):
    return line["qty"] * line["unit_price"]


def discount_rate(order):
    code = order.get("coupon")
    if code is None:
        return 0.0
    return COUPONS[code]


def order_total(order):
    subtotal = sum(line_total(line) for line in order["lines"])
    rate = discount_rate(order)
    return round(subtotal * (1 - rate), 2)
