# shop

Pricing helpers for the shop backend.

- `shop.pricing.calc_total(items, tax_rate=0.0)`: order total including tax, rounded to cents.
- `shop.pricing.calc_discount(total, percent)`: discount amount for a percentage.
- `shop.shipping.calc_total_weight(items)`: total weight in kg.

Run the tests with `python3 -m unittest discover -s tests -t .`.
