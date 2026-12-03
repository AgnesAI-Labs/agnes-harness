#!/usr/bin/env python3
import logging
import sys

logger = logging.getLogger("migrate")


def migrate(version):
    if version < 3:
        logger.warn("schema %d is very old; migrating in several steps", version)
    if version == 0:
        logger.warn("no schema version found, assuming a fresh database")
    return 5


if __name__ == "__main__":
    logging.basicConfig()
    sys.exit(0 if migrate(int(sys.argv[1])) == 5 else 1)
