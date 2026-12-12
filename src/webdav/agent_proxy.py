"""AI 接口反向代理：8800/8900 把 /api/agent 等请求转发到独立 AI 运行时（8805）。

AI 运行时只有一个，放在 8805；其他入口只做同源代理，避免出现第二套
会话/审批/数据库状态。
"""

import asyncio
import contextlib

import httpx
from fastapi import FastAPI, Request, Response, WebSocket
from fastapi.responses import StreamingResponse
from websockets.asyncio.client import connect as ws_connect

HOP_HEADERS = {
    "host", "content-length", "connection", "keep-alive", "proxy-authenticate",
    "proxy-authorization", "te", "trailers", "transfer-encoding", "upgrade",
    # WebSocket 握手头由下游客户端自己生成，不能原样转发
    "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions",
    "sec-websocket-protocol", "sec-websocket-accept",
}

# WebSocket 握手无法覆盖自动生成的 Host，用自定义头把原始 Host 传给 AI 运行时，
# 让 verfiy_by_request 的同源校验仍按浏览器看到的地址判断。
FORWARDED_HOST_HEADER = "x-dragon-forwarded-host"


def _request_headers(request):
    headers = {
        key: value
        for key, value in request.headers.items()
        if key.lower() not in HOP_HEADERS
    }
    headers[FORWARDED_HOST_HEADER] = request.headers.get("host", "")
    return headers


def _response_headers(response):
    return {
        key: value
        for key, value in response.headers.items()
        if key.lower() not in HOP_HEADERS and key.lower() != "content-encoding"
    }


def mount_agent_proxy(app: FastAPI, upstream_http: str, upstream_ws: str,
                      rest_prefixes=("/api/agent",), include_ws=True):
    """把指定前缀的 REST/WS 请求转发到 AI 运行时。"""
    upstream_http = upstream_http.rstrip("/")
    upstream_ws = upstream_ws.rstrip("/")

    async def _proxy(request: Request, prefix: str, path: str):
        target = f"{upstream_http}{prefix}"
        if path:
            target += "/" + path

        # 无请求体时不要构造 chunked 流；普通请求则边读边转发，避免 200MB 附件双份占内存。
        content = None if request.method in ("GET", "HEAD") else request.stream()
        client = httpx.AsyncClient(
            timeout=httpx.Timeout(connect=10.0, read=None, write=None, pool=None)
        )
        try:
            upstream = await client.send(
                client.build_request(
                    request.method,
                    target,
                    params=request.query_params,
                    headers=_request_headers(request),
                    content=content,
                ),
                stream=True,
            )
        except httpx.HTTPError as exc:
            await client.aclose()
            return Response(
                content=f"AI 服务不可用: {exc}".encode("utf-8"),
                status_code=502,
                media_type="text/plain; charset=utf-8",
            )

        async def body():
            try:
                async for chunk in upstream.aiter_bytes():
                    yield chunk
            finally:
                await upstream.aclose()
                await client.aclose()

        return StreamingResponse(
            body(),
            status_code=upstream.status_code,
            headers=_response_headers(upstream),
        )

    for prefix in rest_prefixes:
        def _make(prefix_value):
            async def _exact(request: Request):
                return await _proxy(request, prefix_value, "")

            async def _nested(request: Request, path: str):
                return await _proxy(request, prefix_value, path)

            return _exact, _nested

        exact, nested = _make(prefix)
        app.add_api_route(
            prefix, exact,
            methods=["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
            include_in_schema=False,
        )
        app.add_api_route(
            prefix + "/{path:path}", nested,
            methods=["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
            include_in_schema=False,
        )

    if include_ws:
        @app.websocket("/api/agent_ws")
        async def _agent_ws(websocket: WebSocket):
            headers = [
                (key, value)
                for key, value in websocket.headers.items()
                if key.lower() not in HOP_HEADERS
            ]
            headers.append(
                (FORWARDED_HOST_HEADER, websocket.headers.get("host", ""))
            )
            try:
                upstream = await ws_connect(
                    upstream_ws + "/api/agent_ws",
                    additional_headers=headers,
                    max_size=None,
                    open_timeout=20,
                )
            except Exception:
                await websocket.close(code=1011)
                return

            await websocket.accept()

            async def client_to_upstream():
                try:
                    while True:
                        message = await websocket.receive()
                        if message["type"] == "websocket.disconnect":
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
                            await websocket.send_bytes(message)
                        else:
                            await websocket.send_text(message)
                except Exception:
                    pass
                finally:
                    with contextlib.suppress(Exception):
                        await websocket.close()

            await asyncio.gather(
                client_to_upstream(), upstream_to_client(), return_exceptions=True
            )
