# Vendored from oldlib 0.9 (MIT). Do not edit; update by re-vendoring.
import logging

log = logging.getLogger("oldlib")


def shim(name):
    log.warn("oldlib shim %s used", name)
    return name
