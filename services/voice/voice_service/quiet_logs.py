"""Keeps customer data out of the logs.

LiveKit writes the room name, the caller's identity and spoken text into its log lines, as text and as
extra fields.
So every record is replaced before any handler sees it:

- Our own lines come only from log_event() and hold only its fields.
- Any other line, also a free text one from our own code, keeps the file, the line and the kind of error.
"""

import logging
import re
import sys
import threading
import traceback
import warnings
from collections.abc import Iterable
from pathlib import PurePath

from .version import VERSION

_LOGGER = logging.getLogger("voice_service")
_SAFE = "_voice_safe_text"  # set on a record that is already clean
_WORD = re.compile(r"[a-z][a-z0-9_]{0,59}")  # never a number: it could be a phone number
_CALL = re.compile(r"[A-Za-z0-9_-]{1,128}")
_HEADER_NAME = re.compile(r"[A-Za-z0-9-]{1,64}")
_MAX_NAMES = 40
_call_id: str | None = None  # one process holds one call


class _Line(str):
    """A text made by log_event(). Nothing else may be printed as it is."""


def set_call(call_id: str | None) -> None:
    """The id that every later line of this process carries: the sip.callID, or for a call the AI makes the
    app's call id. Never a room name."""
    global _call_id
    _call_id = call_id if call_id and _CALL.fullmatch(call_id) else None


def log_event(
    code: str,
    *,
    level: int = logging.INFO,
    seconds: float | None = None,
    count: int | None = None,
    status: int | str | None = None,
    error: BaseException | None = None,
) -> None:
    """One line about this service. `code` and a text `status` are fixed words; `error` gives only its kind
    and place."""
    _write(level, code, seconds=seconds, count=count, status=status, error=error)


def log_header_names(headers: Iterable[str]) -> None:
    """The names of the SIP headers of a test call (VOICE_LOG_SIP_HEADERS). Never a value. `count`: names
    left out."""
    names = [str(name) for name in headers]
    good = [name for name in names if _HEADER_NAME.fullmatch(name)][:_MAX_NAMES]
    _write(logging.INFO, "sip_header_names", count=len(names) - len(good), names=",".join(good))


def _write(
    level: int,
    code: str,
    *,
    seconds: float | None = None,
    count: int | None = None,
    status: int | str | None = None,
    names: str | None = None,
    error: BaseException | None = None,
) -> None:
    if isinstance(status, str):
        status = _word(status)
    fields = {
        "code": _word(code),
        "call": _call_id,
        "version": VERSION,
        "seconds": None if seconds is None else round(float(seconds), 1),
        "count": None if count is None else int(count),
        "status": status,
        "names": names,
    }
    text = " ".join(f"{name}={value}" for name, value in fields.items() if value is not None)
    _LOGGER.log(level, _Line(text), exc_info=error)


def _word(text: str) -> str:
    return text if _WORD.fullmatch(text) else "other"


def _place(filename: str, line: int | None) -> str:
    """The last folder and the file: enough to find the line, nothing of the machine."""
    return f"{'/'.join(PurePath(filename).parts[-2:])}:{line}"


def _safe_text(record: logging.LogRecord) -> str:
    if (done := getattr(record, _SAFE, None)) is not None:
        return str(done)
    body = (
        str(record.msg) if isinstance(record.msg, _Line) else f"at {_place(record.pathname, record.lineno)}"
    )
    text = f"{record.levelname} {body}"
    if record.exc_info and record.exc_info[0]:
        places = [_place(f.filename, f.lineno) for f in traceback.extract_tb(record.exc_info[2])[-4:]]
        text += f" ({record.exc_info[0].__name__}{' from ' + ' > '.join(places) if places else ''})"
    return text


def _clean(record: logging.LogRecord) -> logging.LogRecord:
    """A new record without the message, its values, the extra fields and the error text."""
    if getattr(record, _SAFE, None) is not None:
        return record
    text = _safe_text(record)
    # Names of threads and tasks are texts of other code as well. The logger name stays, because filters
    # need it.
    clean = logging.LogRecord(record.name, record.levelno, record.pathname, record.lineno, text, None, None)
    clean.threadName = clean.taskName = None
    setattr(clean, _SAFE, text)
    return clean


_call_handlers = logging.Logger.callHandlers


def quiet_logs() -> None:
    """Call it first in every process, before LiveKit starts. Calling it again changes nothing."""

    def call_handlers(logger: logging.Logger, record: logging.LogRecord) -> None:
        _call_handlers(logger, _clean(record))

    # Every record goes through here, also one that a job process sent to the main process.
    logging.Logger.callHandlers = call_handlers  # type: ignore
    # The second net: a handler that is given a record directly, or that adds fields to it afterwards.
    logging.Handler.format = lambda _handler, record: _safe_text(record)  # type: ignore
    # Errors that nobody caught and warnings do not go through a logger by themselves.
    logging.captureWarnings(True)
    warnings.simplefilter("ignore", ResourceWarning)
    sys.excepthook = lambda kind, error, trace: _uncaught(kind, error, trace)
    threading.excepthook = lambda args: _uncaught(args.exc_type, args.exc_value, args.exc_traceback)
    sys.unraisablehook = lambda args: _uncaught(args.exc_type, args.exc_value, args.exc_traceback)


def _uncaught(kind, error, trace) -> None:
    if issubclass(kind, KeyboardInterrupt):
        return
    _LOGGER.error(_Line(f"code=uncaught version={VERSION}"), exc_info=(kind, error or kind(), trace))
