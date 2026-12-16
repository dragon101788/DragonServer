"""分享域名隔离中间件。

分享域名只提供公开分享页、其静态资源和 /api/share 下的接口；
主站域名不提供这些路径。这样分享页面和主站不同源，也不共享登录态。
"""

from __future__ import annotations

from starlette.datastructures import Headers
from starlette.responses import PlainTextResponse

from src.sharing import config


def _host(scope) -> str:
    try:
        return Headers(scope=scope).get("host", "")
    except Exception:
        return ""


def _is_public_path(path: str) -> bool:
    return (
        path.startswith("/s/")
        or path.startswith("/api/share/")
        or path.startswith("/share-assets/")
    )


def _filter_headers(raw_headers: list[tuple[bytes, bytes]], share_host: bool, path: str) -> list[tuple[bytes, bytes]]:
    if not share_host:
        return raw_headers
    blocked = (b"access-control-",)
    result: list[tuple[bytes, bytes]] = []
    present: set[bytes] = set()
    for name, value in raw_headers:
        lower = name.lower()
        if lower.startswith(blocked):
            continue
        present.add(lower)
        result.append((name, value))
    defaults = {
        b"x-content-type-options": b"nosniff",
        b"referrer-policy": b"no-referrer",
        b"x-robots-tag": b"noindex, nofollow",
    }
    for name, value in defaults.items():
        if name not in present:
            result.append((name, value))
    if path.startswith("/api/share/") and b"cache-control" not in present:
        result.append((b"cache-control", b"no-store"))
    return result


class ShareHostMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") not in ("http", "websocket"):
            await self.app(scope, receive, send)
            return
        host = _host(scope)
        on_share_host = config.is_share_host(host)
        path = str(scope.get("path") or "")

        if scope.get("type") == "websocket":
            if on_share_host:
                await send({"type": "websocket.close", "code": 1008})
                return
            await self.app(scope, receive, send)
            return

        if on_share_host:
            if not _is_public_path(path):
                await PlainTextResponse("Not Found", status_code=404, headers={"Cache-Control": "no-store"})(scope, receive, send)
                return

            async def wrapped_send(message):
                if message.get("type") == "http.response.start":
                    headers = _filter_headers(list(message.get("headers") or []), True, path)
                    message = {**message, "headers": headers}
                await send(message)

            await self.app(scope, receive, wrapped_send)
            return

        # 主站域名（或未配置分享域名时）不能访问新的公开分享入口。
        if _is_public_path(path):
            await PlainTextResponse("Not Found", status_code=404, headers={"Cache-Control": "no-store"})(scope, receive, send)
            return
        await self.app(scope, receive, send)
