#!/usr/bin/env python3
"""Nightly invoice run: total every order in orders/ and print a summary."""
import glob
import json
import logging
import os
import sys

from invoicing.pricing import order_total

log = logging.getLogger("invoicer")


def main(folder="orders"):
    paths = sorted(glob.glob(os.path.join(folder, "*.json")))
    log.info("starting invoice run (%d orders)", len(paths))
    grand = 0.0
    for path in paths:
        with open(path) as f:
            order = json.load(f)
        total = order_total(order)
        grand += total
        log.info("%s total %.2f", order["id"], total)
        print(f"{order['id']} {total:.2f}")
    print(f"TOTAL {grand:.2f}")
    log.info("invoice run finished")
    return 0


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    sys.exit(main(*sys.argv[1:]))
