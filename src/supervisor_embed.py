"""8800/8900 同源代理 8804 监管 API。

服务器设置里的「服务与任务」通过主站同源接口访问 8804，避免浏览器/打包客户端
直接访问 8804 端口，也避免 iframe 在 Android/桌面客户端里因页面 origin 不同而空白。
页面本身不再代理；前端使用原生 React 面板。
"""

from __future__ import annotations

import os

import httpx
from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import StreamingResponse

import src.account as account
from src.supervisor.token import load_token

UPSTREAM = (
    os.environ.get("DRAGON_SUPERVISOR_URL")
    or os.environ.get("DAEMON_SUPERVISOR_URL")
    or "http://127.0.0.1:8804"
).rstrip("/")

HOP_HEADERS = {
    "host", "content-length", "connection", "keep-alive",
    "proxy-authenticate", "proxy-authorization", "te", "trailers",
    "transfer-encoding", "upgrade", "accept-encoding",
    "cookie", "origin", "referer", "set-cookie",
}

router = APIRouter()


async def _require_superadmin(request: Request):
    """主站账号鉴权；8804 的监管 token 由本代理注入，前端不再接触。"""
    await account.verfiy_by_request(request)
    username = getattr(request, "username", None)
    if not username or not account.is_superadmin(username):
        raise HTTPException(status_code=403, detail="仅 SuperAdmin 可访问监管接口")
    return username


def _proxy_headers(request: Request) -> dict:
    headers = {
        key: value
        for key, value in request.headers.items()
        if key.lower() not in HOP_HEADERS
    }
    # 覆盖客户端可能带的旧 token，始终使用本机当前监管 token。
    headers["x-supervisor-token"] = load_token()
    return headers


def _response_headers(upstream: httpx.Response) -> dict:
    return {
        key: value
        for key, value in upstream.headers.items()
        if key.lower() not in HOP_HEADERS
        and key.lower() not in ("content-length", "content-encoding")
    }


async def _proxy_api(request: Request, path: str = ""):
    await _require_superadmin(request)
    target = f"{UPSTREAM}/api/supervisor"
    if path:
        target += "/" + path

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
                headers=_proxy_headers(request),
                content=content,
            ),
            stream=True,
        )
    except httpx.HTTPError as exc:
        await client.aclose()
        return Response(
            content=f"8804 监管服务不可用: {exc}".encode("utf-8"),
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


_API_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]


@router.api_route("/api/supervisor", methods=_API_METHODS, include_in_schema=False)
async def supervisor_api_root(request: Request):
    return await _proxy_api(request, "")


@router.api_route("/api/supervisor/{path:path}", methods=_API_METHODS, include_in_schema=False)
async def supervisor_api_path(request: Request, path: str):
    return await _proxy_api(request, path)
