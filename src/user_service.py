"""主服务（8800/8900）到用户轻服务运行时（8806）的代理。

用户站点 <slug>.<domain> 下的非内置 /api/* 请求转发给本机用户运行时；
运行时以站点所有者的身份执行其 WebDAV 中的 service/main.js。
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import os

import httpx
from starlette.responses import JSONResponse, Response
from websockets.asyncio.client import connect as ws_connect

import src.webdav.WebdavService as WebdavService
from src.user_runtime import config as runtime_config
from src.user_runtime.token import TOKEN_HEADER, load_token

HOP_HEADERS = {
    "host", "content-length", "connection", "keep-alive", "proxy-authenticate",
    "proxy-authorization", "te", "trailers", "transfer-encoding", "upgrade",
}
RESPONSE_SKIP_HEADERS = HOP_HEADERS | {"content-encoding"}
WS_SKIP_HEADERS = HOP_HEADERS | {
    "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions",
    "sec-websocket-protocol", "sec-websocket-accept", TOKEN_HEADER,
}


def _json_error(status: int, detail: str) -> JSONResponse:
    return JSONResponse(
        {"detail": detail},
        status_code=status,
        headers={"Cache-Control": "no-store"},
    )


def _runtime_url() -> str:
    return (
        os.environ.get("DRAGON_USER_RUNTIME_URL")
        or str(runtime_config.get("url") or "http://127.0.0.1:8806")
    ).rstrip("/")


def _runtime_ws_url() -> str:
    env = os.environ.get("DRAGON_USER_RUNTIME_WS_URL")
    if env:
        return env.rstrip("/")
    url = _runtime_url()
    if url.startswith("https://"):
        return "wss://" + url[8:]
    if url.startswith("http://"):
        return "ws://" + url[7:]
    return url


def _within(base: str, target: str) -> bool:
    base = os.path.normcase(os.path.abspath(base))
    target = os.path.normcase(os.path.abspath(target))
    return target == base or target.startswith(base + os.sep)


def is_service_path(username: str, candidate: str) -> bool:
    """判断静态文件路径是否落在该用户的服务代码目录内（禁止对外暴露）。"""
    try:
        user_config = WebdavService.get_user_config(username)
        root = user_config.get("path") if user_config else None
        if not root:
            return False
        root_real = os.path.realpath(os.path.abspath(root))
        service_name = str(runtime_config.get("service_dir") or "service")
        service_dir = os.path.realpath(os.path.join(root_real, service_name))
        if not _within(root_real, service_dir):
            return False
        return _within(service_dir, os.path.realpath(os.path.abspath(candidate)))
    except Exception:
        return False


async def proxy_request(username: str, request) -> Response:
    if not bool(runtime_config.get("enabled", True)):
        return _json_error(503, "用户轻服务未启用")
    max_body = runtime_config.as_int(runtime_config.get("max_body_bytes"), 65536)
    chunks: list[bytes] = []
    total = 0
    try:
        async for chunk in request.stream():
            if not chunk:
                continue
            total += len(chunk)
            if total > max_body:
                return _json_error(413, "请求体过大")
            chunks.append(chunk)
    except Exception:
        return _json_error(400, "读取请求体失败")
    raw_body = b"".join(chunks)
    try:
        body_text = raw_body.decode("utf-8")
    except UnicodeDecodeError:
        return _json_error(400, "请求体必须是 UTF-8 文本")

    headers: dict[str, str] = {}
    for key, value in request.headers.items():
        lower = key.lower()
        if lower in HOP_HEADERS or lower == TOKEN_HEADER:
            continue
        headers[lower] = value
    query: dict[str, str] = {}
    for key in request.query_params.keys():
        if key not in query:
            query[key] = request.query_params.get(key) or ""

    scope = request.scope
    scheme = str(scope.get("scheme") or "http")
    host = request.headers.get("host", "")
    path = request.url.path
    url = f"{scheme}://{host}{path}"
    if request.url.query:
        url += "?" + request.url.query
    client = scope.get("client") or ("", 0)
    client_ip = str(client[0] or "") if isinstance(client, (list, tuple)) else ""

    payload = {
        "user": username,
        "request": {
            "method": request.method.upper(),
            "path": path,
            "url": url,
            "query": query,
            "headers": headers,
            "body": body_text,
            "client_ip": client_ip,
        },
    }
    request_timeout = runtime_config.as_float(runtime_config.get("request_timeout"), 3.0)
    timeout = httpx.Timeout(
        connect=2.0,
        read=request_timeout + 3.0,
        write=5.0,
        pool=request_timeout + 3.0,
    )
    client = httpx.AsyncClient(timeout=timeout)
    try:
        upstream = await client.post(
            _runtime_url() + "/internal/invoke",
            json=payload,
            headers={TOKEN_HEADER: load_token()},
        )
    except httpx.TimeoutException:
        return _json_error(504, "用户服务响应超时")
    except httpx.HTTPError:
        return _json_error(502, "用户服务运行时不可用")
    finally:
        await client.aclose()

    if upstream.status_code != 200:
        detail = "用户服务运行时错误"
        try:
            data = upstream.json()
            if isinstance(data, dict) and data.get("detail"):
                detail = str(data.get("detail"))
        except Exception:
            pass
        status = 502 if upstream.status_code >= 500 else upstream.status_code
        return _json_error(status, detail)
    try:
        data = upstream.json()
        status = int(data.get("status") or 200)
        body = base64.b64decode(data.get("body_b64") or "")
        response_headers = data.get("headers") or {}
    except Exception:
        return _json_error(502, "用户服务运行时返回异常")
    if status < 100 or status > 599:
        status = 200
    out_headers: dict[str, str] = {}
    if isinstance(response_headers, dict):
        for key, value in response_headers.items():
            lower = str(key).lower()
            if lower in RESPONSE_SKIP_HEADERS:
                continue
            out_headers[str(key)] = str(value)
    has_content_type = any(key.lower() == "content-type" for key in out_headers)
    if not has_content_type:
        out_headers["content-type"] = "application/json; charset=utf-8"
    return Response(content=body, status_code=status, headers=out_headers)


async def proxy_site_ws(scope, receive, send, username: str) -> None:
    """把用户子域的 /ws/room 连接转发到用户运行时（8806）的房间网关。"""
    if not bool(runtime_config.get("enabled", True)):
        await send({"type": "websocket.accept"})
        await send({"type": "websocket.close", "code": 1008})
        return
    headers = []
    for key, value in (scope.get("headers") or []):
        try:
            name = key.decode("latin-1")
            text = value.decode("latin-1")
        except Exception:
            continue
        if name.lower() in WS_SKIP_HEADERS:
            continue
        headers.append((name, text))
    headers.append((TOKEN_HEADER, load_token()))
    headers.append(("x-dragon-user", username))
    path = str(scope.get("path") or "")
    query = (scope.get("query_string") or b"").decode("latin-1")
    url = _runtime_ws_url() + path + (("?" + query) if query else "")
    try:
        upstream = await ws_connect(
            url,
            additional_headers=headers,
            max_size=65536,
            open_timeout=10,
        )
    except Exception:
        await send({"type": "websocket.accept"})
        await send({"type": "websocket.close", "code": 1011})
        return
    await send({"type": "websocket.accept"})

    async def client_to_upstream():
        try:
            while True:
                message = await receive()
                if message.get("type") == "websocket.disconnect":
                    break
                if message.get("text") is not None:
                    await upstream.send(message["text"])
                elif message.get("bytes") is not None:
                    await upstream.send(message["bytes"])
        except Exception:
            pass
        finally:
            with contextlib.suppress(Exception):
                await upstream.close()

    async def upstream_to_client():
        try:
            async for message in upstream:
                if isinstance(message, bytes):
                    await send({"type": "websocket.send", "bytes": message})
                else:
                    await send({"type": "websocket.send", "text": message})
        except Exception:
            pass
        finally:
            with contextlib.suppress(Exception):
                await send({"type": "websocket.close", "code": 1000})

    task_a = asyncio.create_task(client_to_upstream())
    task_b = asyncio.create_task(upstream_to_client())
    done, pending = await asyncio.wait({task_a, task_b}, return_when=asyncio.FIRST_COMPLETED)
    for task in pending:
        task.cancel()
    await asyncio.gather(*pending, return_exceptions=True)
    await asyncio.gather(*done, return_exceptions=True)
    with contextlib.suppress(Exception):
        await upstream.close()
