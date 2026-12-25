"""The signature of voice-internal/v1 (docs/voice-internal/voice-internal-v1.md, section 2). Standard
library only."""

import base64
import hashlib
import hmac
import os

SIGNATURE_HEADER = "X-Bodhinox-Voice-Signature"


def path_of(route: str) -> str:
    return f"/api/internal/voice/{route}"


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def key_id(secret: str) -> str:
    """Names a secret without showing it."""
    return "v" + _sha256(f"voice-internal/v1:kid:{secret}".encode())[:12]


def new_nonce() -> str:
    """16 fresh random bytes, 22 characters. Also used as the agent's instance id."""
    return base64.urlsafe_b64encode(os.urandom(16)).rstrip(b"=").decode()


def sign(*, secret: str, t: int, nonce: str, path: str, body: bytes, token: str | None) -> str:
    """The header value. `body` is the exact bytes sent; `token` the full text with bvt_, or None."""
    last = "-" if token is None else _sha256(token.encode())
    lines = "\n".join(["voice-internal/v1", str(t), nonce, "POST", path, _sha256(body), last])
    mac = hmac.new(secret.encode(), lines.encode(), hashlib.sha256).hexdigest()
    return f"t={t},kid={key_id(secret)},n={nonce},v1={mac}"
