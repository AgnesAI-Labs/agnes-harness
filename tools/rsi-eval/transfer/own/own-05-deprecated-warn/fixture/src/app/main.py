import logging
import warnings

from app.db import connect
from app.jobs.cleanup import Cleanup

logger = logging.getLogger("app")


def main(argv):
    if "--legacy" in argv:
        warnings.warn("--legacy is going away; use --mode=classic", FutureWarning)
    if not argv:
        logger.warn("no arguments given, using defaults")
    conn = connect("sqlite:///sync.db")
    Cleanup(conn).run(days=30)
    return 0
