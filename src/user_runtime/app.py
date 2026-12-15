"""用户轻服务运行时（8806）的 FastAPI 应用。

只监听本机 127.0.0.1，仅供 8800/8900 通过内部 token 调用；
用户的 JS 代码在独立的沙箱子进程里执行，本进程只负责任务分发与回收。
"""

from __future__ import annotations

import asyncio
import base64
import json
import secrets
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request, WebSocket
from fastapi.responses import JSONResponse

from src.user_runtime import config as runtime_config
from src.user_runtime.gateway import RoomGateway
from src.user_runtime.manager import UserRuntimeManager
from src.user_runtime.token import TOKEN_HEADER, load_token

ALLOWED_METHODS = {"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"}
MAX_HEADERS = 100


def _bad_request(detail: str, status: int = 400) -> JSONResponse:
    return JSONResponse({"detail": detail}, status_code=status)


async def _handle_room_ws(websocket: WebSocket, gateway: RoomGateway, token: str, room_id: str):
    supplied = websocket.headers.get(TOKEN_HEADER) or ""
    if not supplied or not secrets.compare_digest(supplied, token):
        await websocket.close(code=1008)
        return
    username = (websocket.headers.get("x-dragon-user") or "").strip()
    await gateway.handle(websocket, username, room_id)


def create_app() -> FastAPI:
    manager = UserRuntimeManager()
    gateway = RoomGateway(manager)
    token = load_token()

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        try:
            yield
        finally:
            await gateway.shutdown()
            manager.shutdown()

    app = FastAPI(title="DragonServer User Service Runtime", lifespan=lifespan)
    app.state.manager = manager
    app.state.gateway = gateway

    @app.get("/health")
    async def health():
        return {"status": "ok", "service": "user-runtime", "rooms": len(gateway.rooms)}

    @app.websocket("/ws/room")
    async def room_ws_root(websocket: WebSocket):
        await _handle_room_ws(websocket, gateway, token, "")

    @app.websocket("/ws/room/{room_id}")
    async def room_ws(websocket: WebSocket, room_id: str):
        await _handle_room_ws(websocket, gateway, token, room_id)

    @app.get("/internal/logs")
    async def logs(request: Request):
        supplied = request.headers.get(TOKEN_HEADER) or ""
        if not supplied or not secrets.compare_digest(supplied, token):
            return JSONResponse({"detail": "无效的运行时 token"}, status_code=401)
        username = (request.query_params.get("user") or "").strip()
        if not username:
            return _bad_request("缺少用户")
        try:
            limit = int(request.query_params.get("limit") or 100)
        except ValueError:
            limit = 100
        limit = max(1, min(limit, manager.LOG_BUFFER_LINES))
        return JSONResponse(
            {"user": username, "lines": manager.logs(username, limit)},
            headers={"Cache-Control": "no-store"},
        )

    @app.post("/internal/invoke")
    async def invoke(request: Request):
        supplied = request.headers.get(TOKEN_HEADER) or ""
        if not supplied or not secrets.compare_digest(supplied, token):
            return JSONResponse({"detail": "无效的运行时 token"}, status_code=401)
        try:
            body = await request.json()
        except Exception:
            return _bad_request("请求体必须是 JSON")
        if not isinstance(body, dict):
            return _bad_request("请求体必须是对象")
        user = body.get("user")
        payload = body.get("request")
        if not isinstance(user, str) or not user.strip():
            return _bad_request("缺少用户")
        if not isinstance(payload, dict):
            return _bad_request("缺少请求数据")

        method = str(payload.get("method") or "GET").upper()
        if method not in ALLOWED_METHODS:
            return _bad_request("不支持的请求方法", 405)
        path = payload.get("path")
        if not isinstance(path, str) or not path.startswith("/"):
            return _bad_request("非法路径")
        query = payload.get("query")
        if query is None:
            query = {}
        if not isinstance(query, dict) or len(query) > 100:
            return _bad_request("非法查询参数")
        clean_query = {}
        for key, value in query.items():
            if not isinstance(key, str) or not isinstance(value, str):
                return _bad_request("非法查询参数")
            clean_query[key[:200]] = value[:2000]
        headers = payload.get("headers")
        if headers is None:
            headers = {}
        if not isinstance(headers, dict) or len(headers) > MAX_HEADERS:
            return _bad_request("非法请求头")
        clean_headers = {}
        for key, value in headers.items():
            if isinstance(key, str) and isinstance(value, str):
                clean_headers[key.lower()[:200]] = value[:4000]
        text_body = payload.get("body")
        if text_body is None:
            text_body = ""
        if not isinstance(text_body, str):
            return _bad_request("请求体必须是文本")
        max_body = runtime_config.as_int(runtime_config.get("max_body_bytes"), 65536)
        if len(text_body.encode("utf-8")) > max_body:
            return _bad_request("请求体过大", 413)

        clean_request = {
            "method": method,
            "path": path[:2000],
            "url": str(payload.get("url") or "")[:4000],
            "query": clean_query,
            "headers": clean_headers,
            "body": text_body,
            "client_ip": str(payload.get("client_ip") or "")[:100],
        }
        try:
            status, response_headers, response_body = await asyncio.to_thread(
                manager.invoke, user.strip(), clean_request
            )
        except Exception:
            return JSONResponse({"detail": "用户服务运行时内部错误"}, status_code=500)
        return JSONResponse(
            {
                "status": int(status),
                "headers": {str(k): str(v) for k, v in (response_headers or {}).items()},
                "body_b64": base64.b64encode(response_body or b"").decode("ascii"),
            },
            headers={"Cache-Control": "no-store"},
        )

    return app
