"""性能监控查询 API（8804）。

GET /api/supervisor/monitor/stats?from=&to=&bucket=   曲线、峰值、实时卡片
GET /api/supervisor/monitor/profile?days=7            近 N 天 × 24 小时峰值矩阵

认证沿用监管 token（8804 页面直接携带，8800 由 supervisor_embed 代理注入）。
"""

from __future__ import annotations

import asyncio
import secrets
import time

from fastapi import APIRouter, HTTPException, Query, Request

from ..supervisor.token import TOKEN_HEADER, load_token
from .store import MINUTE_BUCKETS, MonitorStore

MAX_RANGE_SECONDS = 31 * 86400


def _require_token(request: Request, token: str) -> None:
    supplied = request.headers.get(TOKEN_HEADER) or ""
    if not supplied:
        authorization = request.headers.get("authorization") or ""
        if authorization.lower().startswith("bearer "):
            supplied = authorization[7:].strip()
    if not supplied or not secrets.compare_digest(supplied, token):
        raise HTTPException(status_code=401, detail="无效的监管 token")


def create_monitor_router(token: str | None = None, store: MonitorStore | None = None):
    token = token or load_token()
    store = store or MonitorStore()
    try:
        store.ensure_schema()
    except Exception:
        pass
    router = APIRouter(prefix="/api/supervisor/monitor")

    @router.get("/stats")
    async def monitor_stats(
        request: Request,
        from_ts: int | None = Query(default=None, alias="from"),
        to_ts: int | None = Query(default=None, alias="to"),
        bucket: int | None = Query(default=None),
    ):
        _require_token(request, token)
        now = int(time.time())
        to_value = int(to_ts) if to_ts is not None else now
        from_value = int(from_ts) if from_ts is not None else to_value - 86400
        if to_value <= from_value:
            raise HTTPException(status_code=400, detail="时间范围无效")
        if to_value - from_value > MAX_RANGE_SECONDS:
            raise HTTPException(status_code=400, detail="查询范围不能超过 31 天")
        if bucket is not None and bucket not in MINUTE_BUCKETS:
            raise HTTPException(status_code=400, detail="不支持的聚合粒度")
        try:
            return await asyncio.to_thread(
                store.query_stats, from_value, to_value, bucket
            )
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=500, detail=f"读取监控数据失败: {exc}")

    @router.get("/profile")
    async def monitor_profile(request: Request, days: int = Query(default=7)):
        _require_token(request, token)
        if days < 1 or days > 30:
            raise HTTPException(status_code=400, detail="天数范围为 1-30")
        try:
            return await asyncio.to_thread(store.query_profile, days)
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=500, detail=f"读取监控数据失败: {exc}")

    return router
