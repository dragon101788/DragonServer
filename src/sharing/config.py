"""分享功能的配置读取与公开地址计算。"""

from __future__ import annotations

import os

from src.config import PythonConfig

DEFAULT_CONFIG = {
    # 公开分享页所在域名（如 share.example.com）。留空时尝试使用 share.<站点主域名>。
    "public_host": "",
    "public_scheme": "https",
    "public_port": 0,
    "cookie_secure": True,
    "session_hours": 12,
    "max_list_entries": 5000,
    "max_text_preview_bytes": 2 * 1024 * 1024,
    "max_bundle_files": 200,
    "max_bundle_bytes": 2 * 1024 * 1024 * 1024,
    "bundle_ticket_seconds": 120,
    "max_bundle_tickets_per_share": 4,
    "public_requests_per_minute": 600,
}

config_obj = PythonConfig("config/sharing.py", default_config=DEFAULT_CONFIG)


def _cfg(key: str):
    value = config_obj.get(key, DEFAULT_CONFIG.get(key))
    return DEFAULT_CONFIG.get(key) if value is None else value


def _hostname(value: str) -> str:
    text = str(value or "").strip().lower().rstrip(".")
    if text.startswith("["):
        end = text.find("]")
        if end > 0:
            return text[1:end]
        return text
    return text.split(":", 1)[0].strip()


def _public_endpoint() -> tuple[str, str, int]:
    """返回 (host, scheme, port)。自动使用 share.<主域名> 时沿用站点的公开端口。"""
    env = str(os.environ.get("DRAGON_SHARE_HOST") or "").strip()
    configured = _hostname(str(_cfg("public_host") or ""))
    host = _hostname(env) if env else configured
    scheme = str(_cfg("public_scheme") or "https").strip().lower()
    if scheme not in ("http", "https"):
        scheme = "https"
    try:
        port = int(_cfg("public_port") or 0)
    except (TypeError, ValueError):
        port = 0
    if host:
        return host, scheme, port
    try:
        # 站点托管已经配置了主域名时，分享子域自然落在 share.<domain>。
        import src.site_hosting as site_hosting

        domain = site_hosting.domain()
        if domain:
            if not port:
                port = site_hosting.public_port()
            return f"share.{domain}", site_hosting.public_scheme(), port
    except Exception:
        pass
    return "", scheme, port


def public_host() -> str:
    return _public_endpoint()[0]


def is_share_host(host_header: str) -> bool:
    host = _hostname(host_header)
    configured = public_host()
    return bool(host and configured and host == configured)


def public_url(token: str) -> str | None:
    host, scheme, port = _public_endpoint()
    if not host or not token:
        return None
    authority = host
    if port and not ((scheme == "https" and port == 443) or (scheme == "http" and port == 80)):
        authority = f"{host}:{port}"
    return f"{scheme}://{authority}/s/{token}"


def cookie_secure() -> bool:
    return bool(_cfg("cookie_secure"))


def session_seconds() -> int:
    try:
        hours = float(_cfg("session_hours") or 12)
    except (TypeError, ValueError):
        hours = 12
    return max(300, min(int(hours * 3600), 7 * 24 * 3600))


def max_list_entries() -> int:
    try:
        return max(1, min(int(_cfg("max_list_entries") or 5000), 20000))
    except (TypeError, ValueError):
        return 5000


def max_text_preview_bytes() -> int:
    try:
        return max(1024, int(_cfg("max_text_preview_bytes") or 2 * 1024 * 1024))
    except (TypeError, ValueError):
        return 2 * 1024 * 1024


def max_bundle_files() -> int:
    try:
        return max(1, min(int(_cfg("max_bundle_files") or 200), 10000))
    except (TypeError, ValueError):
        return 200


def max_bundle_bytes() -> int:
    try:
        return max(1024, int(_cfg("max_bundle_bytes") or 2 * 1024 * 1024 * 1024))
    except (TypeError, ValueError):
        return 2 * 1024 * 1024 * 1024


def bundle_ticket_seconds() -> int:
    try:
        return max(10, min(int(_cfg("bundle_ticket_seconds") or 120), 600))
    except (TypeError, ValueError):
        return 120


def max_bundle_tickets_per_share() -> int:
    try:
        return max(1, min(int(_cfg("max_bundle_tickets_per_share") or 4), 32))
    except (TypeError, ValueError):
        return 4


def public_requests_per_minute() -> int:
    try:
        return max(60, int(_cfg("public_requests_per_minute") or 600))
    except (TypeError, ValueError):
        return 600
