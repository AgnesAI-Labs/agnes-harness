"""Manage pipe endpoints for the admission fixtures."""
import os
from pathlib import Path
import tempfile


def open_pipe(resources, *, named=False):
    if not named:
        reader, writer = os.pipe()
        return (
            resources.enter_context(os.fdopen(reader, 'rb', buffering=0)),
            resources.enter_context(os.fdopen(writer, 'wb', buffering=0)),
        )

    directory = resources.enter_context(tempfile.TemporaryDirectory(dir='.', prefix='fifo-'))
    path = Path(directory) / 'pipe'
    os.mkfifo(path, 0o600)

    def opener(path, flags):
        return os.open(path, (flags & os.O_ACCMODE) | os.O_NONBLOCK)

    reader = resources.enter_context(open(path, 'rb', buffering=0, opener=opener))
    writer = resources.enter_context(open(path, 'wb', buffering=0, opener=opener))
    os.set_blocking(reader.fileno(), True)
    os.set_blocking(writer.fileno(), True)
    return reader, writer
