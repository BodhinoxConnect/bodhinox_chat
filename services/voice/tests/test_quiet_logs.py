"""Marked words, a number, a name, a room, a token and an address must be in no output."""

import asyncio
import io
import json
import logging
import subprocess
import sys
import threading
from pathlib import Path

import pytest

from voice_service import quiet_logs
from voice_service.quiet_logs import log_event, log_header_names, set_call

MARKED = "marked-words +919876543210 room-marked bvt_marked https://storage.test/marked"


@pytest.fixture
def output(monkeypatch):
    """Everything all handlers write, also ones that add the extra fields as JSON or change format()."""
    stream = io.StringIO()

    class Json(logging.Formatter):
        def format(self, record):
            return json.dumps({k: str(v) for k, v in record.__dict__.items()})

    class Raw(logging.StreamHandler):
        def emit(self, record):  # as an exporter that never calls format()
            stream.write(f"{record.getMessage()} {record.__dict__}\n")

    class Changed(logging.StreamHandler):
        def format(self, record):
            return super().format(logging.makeLogRecord(record.__dict__))

    plain, changed = logging.StreamHandler(stream), Changed(stream)
    plain.setFormatter(Json())
    root = logging.getLogger()
    before = (
        logging.Logger.callHandlers,
        logging.Handler.format,
        sys.excepthook,
        threading.excepthook,
        sys.unraisablehook,
    )
    handlers, level = [plain, Raw(stream), changed], root.level
    quiet_logs.quiet_logs()
    quiet_logs.quiet_logs()
    for handler in handlers:
        root.addHandler(handler)
    root.setLevel(logging.DEBUG)
    yield stream
    for handler in handlers:
        root.removeHandler(handler)
    root.setLevel(level)
    logging.captureWarnings(False)
    logging.Logger.callHandlers, logging.Handler.format = before[:2]
    sys.excepthook, threading.excepthook, sys.unraisablehook = before[2:]
    set_call(None)


def clean(output) -> str:
    text = output.getvalue()
    assert "arked" not in text and "9876543210" not in text and "storage.test" not in text, text
    return text


@pytest.mark.parametrize(
    "name",
    [
        "livekit.agents",
        "livekit",
        "livekit.plugins.sarvam",
        "aiohttp.client",
        "asyncio",
        "voice_service",
        "root",
    ],
)
def test_free_text_values_and_extra_fields_never_come_through(output, name):
    logger = logging.getLogger(None if name == "root" else name)
    logger.warning(MARKED, extra={"room": MARKED, "participant": MARKED, "user_transcript": MARKED})
    logger.info("said %s", MARKED)
    text = clean(output)
    assert "test_quiet_logs.py:" in text and "WARNING" in text


def test_an_error_shows_its_kind_and_place_only(output):
    try:
        try:
            raise ValueError(MARKED)
        except ValueError as inner:
            raise ConnectionError(MARKED) from inner
    except ConnectionError:
        logging.getLogger("livekit.agents").exception(MARKED, stack_info=True)
    text = clean(output)
    assert "ConnectionError from" in text and "Traceback" not in text


def test_our_lines_hold_only_the_allowed_fields(output):
    set_call("SCL_abc")
    log_event("inbound_refused", status="line_off", seconds=1.23, count=2)
    line = (
        f"INFO code=inbound_refused call=SCL_abc version={quiet_logs.VERSION}"
        " seconds=1.2 count=2 status=line_off"
    )
    assert line in clean(output)
    log_event(MARKED, status=MARKED)
    log_event("919876543210", status="919876543210")
    assert "code=other" in clean(output)
    set_call(MARKED)
    log_event("again")
    assert "code=again version=" in clean(output)
    with pytest.raises(TypeError):
        log_event("x", text=MARKED)


def test_header_names_only(output):
    log_header_names(["X-PH-CallUUID", "P-Asserted-Identity", MARKED, "", "a" * 65])
    text = clean(output)
    assert "count=3 names=X-PH-CallUUID,P-Asserted-Identity" in text
    log_header_names([f"X-{n}" for n in range(60)])
    assert "count=20" in clean(output)


def test_errors_nobody_caught(output):
    async def lost():
        async def fail():
            raise RuntimeError(MARKED)

        task = asyncio.create_task(fail(), name=MARKED)
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        del task

    asyncio.run(lost())

    def fail():
        raise OSError(MARKED)

    thread = threading.Thread(target=fail, name=MARKED)
    thread.start()
    thread.join()
    try:
        raise KeyError(MARKED)
    except KeyError as error:
        sys.excepthook(KeyError, error, error.__traceback__)
    text = clean(output)
    assert "RuntimeError" in text and "OSError" in text and "KeyError" in text


def test_a_record_from_a_job_process_stays_clean(output):
    """LiveKit formats a record, pickles it, adds fields and gives it to the handlers of the main process."""
    import pickle

    class Sender(logging.Handler):
        sent = b""

        def emit(self, record):
            record.message = record.msg = self.format(record)
            record.args = record.exc_info = None
            Sender.sent = pickle.dumps(record)

    logger = logging.getLogger("livekit.agents")
    sender = Sender()
    logger.addHandler(sender)
    logger.warning(MARKED, extra={"room": MARKED})
    logger.removeHandler(sender)
    assert b"marked" not in Sender.sent
    record = pickle.loads(Sender.sent)
    record.room = MARKED  # fields added after the pickle
    logger.callHandlers(record)
    lines = output.getvalue().splitlines()
    assert "marked" not in lines[-1]


def test_a_whole_process_prints_nothing_marked():
    code = f"""
import logging, warnings
from voice_service.quiet_logs import quiet_logs
quiet_logs()
logging.basicConfig(level=0)
logging.getLogger("livekit").warning({MARKED!r})
warnings.warn({MARKED!r})
raise RuntimeError({MARKED!r})
"""
    done = subprocess.run(
        [sys.executable, "-c", code], capture_output=True, text=True, cwd=Path(__file__).parents[1]
    )
    both = done.stdout + done.stderr
    assert done.returncode == 1
    assert "arked" not in both and "RuntimeError" in both
