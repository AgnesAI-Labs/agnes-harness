"""Plain-text invoices."""
from . import pricing


def render(order_id, items, tax_rate):
    lines = [f"Invoice {order_id}"]
    for item in items:
        lines.append(f"  {item['qty']} x {item['name']} @ {item['price']:.2f}")
    lines.append(f"Total: {pricing.calc_total(items, tax_rate):.2f}")
    return "\n".join(lines)
