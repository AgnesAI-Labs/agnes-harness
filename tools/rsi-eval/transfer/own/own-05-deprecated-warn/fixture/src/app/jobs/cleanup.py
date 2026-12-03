import logging
import warnings


class Cleanup:
    def __init__(self, conn):
        self.conn = conn
        self.log = logging.getLogger("app.cleanup")

    def run(self, days):
        if days > 365:
            self.log.warn("cleanup window of %d days is unusually long", days)
        rows = self.conn.execute("DELETE FROM events WHERE age > %d" % days)
        if rows is None:
            logging.warn("cleanup returned no row count")
        return rows

    def run_legacy(self):
        warnings.warn("run_legacy() is deprecated; call run()", DeprecationWarning, stacklevel=2)
        return self.run(days=90)
