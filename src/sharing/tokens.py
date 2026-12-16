"""分享链接与会话令牌。

链接令牌由公开的 link_id 和服务端密钥算出的校验段组成，数据库里不保存
可以直接使用的链接。会话令牌同样由服务端签名，并绑定分享当前的链接版本，
所以重置链接、停用或删除分享后，已有会话在下一次请求时就会失效。
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import os
import re
import secrets
import threading
import time

_LOCK = threading.RLock()
_KEY_CACHE: bytes | None = None

_ID_RE = re.compile(r"^[A-Za-z0-9_-]{12,64}$")


def _project_root() -> str:
    return os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def key_path() -> str:
    override = str(os.environ.get("DRAGON_SHARE_KEY_FILE") or "").strip()
    if override:
        return override
    return os.path.join(_project_root(), "data", "share_signing.key")


def _load_key() -> bytes:
    global _KEY_CACHE
    if _KEY_CACHE is not None:
        return _KEY_CACHE
    with _LOCK:
        if _KEY_CACHE is not None:
            return _KEY_CACHE
        path = key_path()
        value = b""
        try:
            with open(path, "rb") as handle:
                value = handle.read().strip()
        except OSError:
            value = b""
        if len(value) < 32:
            value = secrets.token_hex(32).encode("ascii")
            try:
                os.makedirs(os.path.dirname(path), exist_ok=True)
                fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                try:
                    os.write(fd, value)
                finally:
                    os.close(fd)
            except OSError:
                # 极少数只读环境下仍能工作，只是重启后旧链接全部失效。
                pass
        _KEY_CACHE = value
        return value


def reset_cache_for_tests() -> None:
    global _KEY_CACHE
    with _LOCK:
        _KEY_CACHE = None


def _b64u(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def _tag(purpose: str, payload: str) -> str:
    message = f"{purpose}:{payload}".encode("utf-8")
    digest = hmac.new(_load_key(), message, hashlib.sha256).digest()
    return _b64u(digest)


def new_id() -> str:
    return _b64u(secrets.token_bytes(16))


def make_link_token(link_id: str, version: int) -> str:
    return f"{link_id}.{_tag('link', f'{link_id}:{int(version)}')}"


def parse_link_token(token: str) -> str | None:
    if not isinstance(token, str) or not token or len(token) > 256:
        return None
    link_id, sep, tag = token.partition(".")
    if not sep or not tag or not _ID_RE.match(link_id):
        return None
    return link_id


def verify_link_token(token: str, link_id: str, version: int) -> bool:
    if not isinstance(token, str) or not link_id:
        return False
    given_id, sep, given_tag = token.partition(".")
    if not sep or given_id != link_id or not given_tag:
        return False
    expected = _tag("link", f"{link_id}:{int(version)}")
    return hmac.compare_digest(given_tag, expected)


def make_session_token(share_id: str, version: int, ttl_seconds: int) -> str:
    expires = int(time.time()) + max(1, int(ttl_seconds))
    payload = f"{share_id}.{int(version)}.{expires}"
    return f"{payload}.{_tag('session', payload)}"


def parse_session_token(token: str) -> dict | None:
    if not isinstance(token, str) or not token or len(token) > 512:
        return None
    parts = token.split(".")
    if len(parts) != 4:
        return None
    share_id, version_text, expires_text, tag = parts
    if not _ID_RE.match(share_id) or not version_text.isdigit() or not expires_text.isdigit():
        return None
    payload = f"{share_id}.{version_text}.{expires_text}"
    expected = _tag("session", payload)
    if not hmac.compare_digest(tag, expected):
        return None
    expires = int(expires_text)
    if expires <= int(time.time()):
        return None
    return {"share_id": share_id, "version": int(version_text), "expires_at": expires}


def cookie_name(share_id: str, secure: bool) -> str:
    prefix = "__Host-ds_" if secure else "ds_"
    return f"{prefix}{share_id}"
