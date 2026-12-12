"""主站 CORS 与跨站写操作防护。

用户站运行在 <slug>.<domain> 子域。即使浏览器不共享 cookie/localStorage，
子域仍然可以向主域发起带 cookie 的请求，因此必须：
- 只允许主域/本机来源读取 API 响应；
- 对带 Origin 的写请求做白名单校验，阻断用户站点的 CSRF。
"""

from __future__ import annotations

import re
from urllib.parse import urlsplit

from starlette.datastructures import Headers
from starlette.responses import PlainTextResponse

import src.site_hosting as site_hosting

LOCAL_ORIGIN_RE = re.compile(r"^https?://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$")
SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}


def allowed_origins() -> list[str]:
    origins = [
        "capacitor://localhost",
        "ionic://localhost",
        "dragon://ui",
        "http://localhost",
        "https://localhost",
        "http://127.0.0.1",
        "https://127.0.0.1",
    ]
    domain = site_hosting.domain()
    if domain:
        port = site_hosting.public_port()
        port_suffix = f":{port}" if port not in (0, 80, 443) else ""
        for scheme in ("http", "https"):
            origins.append(f"{scheme}://{domain}")
            if port_suffix:
                origins.append(f"{scheme}://{domain}{port_suffix}")
        # www 是用户静态站，不是主站别名；不能让它读取主站 API。
    return origins


def origin_allowed(origin: str) -> bool:
    if not origin:
        return False
    if origin in allowed_origins():
        return True
    return bool(LOCAL_ORIGIN_RE.match(origin))


def _origin_parts(origin: str):
    try:
        parsed = urlsplit(origin)
    except ValueError:
        return None
    if parsed.scheme not in ("http", "https"):
        return None
    host = (parsed.hostname or "").lower()
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    return host, port


def _host_parts(value: str):
    text = str(value or "").strip().lower()
    if text.startswith("["):
        end = text.find("]")
        if end < 0:
            return None
        host = text[1:end]
        rest = text[end + 1:]
        port = int(rest[1:]) if rest.startswith(":") and rest[1:].isdigit() else 443
        return host, port
    if ":" in text:
        host, _, raw_port = text.rpartition(":")
        if raw_port.isdigit():
            return host, int(raw_port)
    return text, 443


def same_origin_as_request(origin: str, host_header: str) -> bool:
    """兼容通过局域网 IP/不同端口访问主站的情况。"""
    origin_parts = _origin_parts(origin)
    host_parts = _host_parts(host_header)
    if not origin_parts or not host_parts:
        return False
    return origin_parts[0] == host_parts[0]


def request_origin_ok(origin: str, host_header: str) -> bool:
    return same_origin_as_request(origin, host_header) or origin_allowed(origin)


class OriginGuardMiddleware:
    """拒绝来自用户子域/第三方站点的写请求；无 Origin 的 API 客户端放行。"""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") == "http":
            method = str(scope.get("method") or "GET").upper()
            if method not in SAFE_METHODS:
                headers = Headers(scope=scope)
                origin = headers.get("origin")
                if origin and not request_origin_ok(origin, headers.get("host", "")):
                    response = PlainTextResponse(
                        "403 Forbidden: cross-origin request blocked", status_code=403
                    )
                    await response(scope, receive, send)
                    return
        await self.app(scope, receive, send)
