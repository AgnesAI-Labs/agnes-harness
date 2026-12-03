import logging

log = logging.getLogger("app.db")


class Connection:
    def __init__(self, url):
        self.url = url
        self.retries = 0

    def execute(self, sql):
        if self.retries > 3:
            log.warn("query %s retried %d times", sql, self.retries)
        return []


def connect(url, timeout=5):
    if timeout < 1:
        log.warn(
            "timeout %s is too short for %s; using 1s",
            timeout,
            url,
        )
        timeout = 1
    return Connection(url)
