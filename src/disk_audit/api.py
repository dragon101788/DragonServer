"""磁盘操作日志管理 API（仅 SuperAdmin）。

- GET  /api/admin/server/disk-log           条件查询（游标分页）
- GET  /api/admin/server/disk-log/meta      用户、动作与当前设置
- GET  /api/admin/server/disk-log/config    读取日志设置
- PUT  /api/admin/server/disk-log/config    保存保留天数 / 下载记录开关
- GET  /api/admin/server/disk-log/export    按筛选导出 CSV
"""

from __future__ import annotations

import asyncio
import csv
import io
import json
import os
import time

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import StreamingResponse

import src.account as account
from . import ACTIONS, LEVELS, get_audit_store, load_config, update_config

router = APIRouter()

DEFAULT_RANGE_SECONDS = 7 * 86400
MAX_RANGE_SECONDS = 3660 * 86400
MAX_LIMIT = 200


async def _superadmin(request: Request) -> str:
    await account.verfiy_by_request(request)
    actor = getattr(request, "username", None)
    if not actor or not account.is_superadmin(actor):
        raise HTTPException(status_code=403, detail="仅 SuperAdmin 可操作")
    return actor


async def _json_body(request: Request) -> dict:
    raw = await request.body()
    if not raw:
        return {}
    try:
        value = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise HTTPException(status_code=400, detail="请求体必须是有效的 UTF-8 JSON")
    if not isinstance(value, dict):
        raise HTTPException(status_code=400, detail="请求体必须是 JSON 对象")
    return value


def _range(from_ts: int | None, to_ts: int | None) -> tuple[int, int]:
    now = int(time.time())
    end = int(to_ts) if to_ts is not None else now
    start = int(from_ts) if from_ts is not None else end - DEFAULT_RANGE_SECONDS
    if end <= start:
        raise HTTPException(status_code=400, detail="时间范围无效")
    if end - start > MAX_RANGE_SECONDS:
        raise HTTPException(status_code=400, detail="查询范围过大")
    return start, end


def _build_filters(
    from_ts: int | None,
    to_ts: int | None,
    username: str | None = None,
    level: str | None = None,
    action: str | None = None,
    result: str | None = None,
    keyword: str | None = None,
    source: str | None = None,
) -> dict:
    start, end = _range(from_ts, to_ts)
    level_value = str(level or "").strip()
    if level_value and level_value not in LEVELS:
        raise HTTPException(status_code=400, detail="不支持的日志级别")
    action_value = str(action or "").strip()
    if action_value and action_value not in ACTIONS:
        raise HTTPException(status_code=400, detail="不支持的操作类型")
    result_value = str(result or "").strip()
    if result_value and result_value not in ("ok", "failed"):
        raise HTTPException(status_code=400, detail="不支持的结果类型")
    return {
        "from_ts": start,
        "to_ts": end,
        "username": str(username or "").strip()[:128],
        "level": level_value,
        "action": action_value,
        "result": result_value,
        "keyword": str(keyword or "").strip()[:200],
        "source": str(source or "").strip()[:32],
    }


def _users() -> list[str]:
    names = []
    try:
        with os.scandir(account.ACCOUNT_DIR) as entries:
            for entry in entries:
                if not entry.is_dir() or entry.name.startswith("."):
                    continue
                names.append(entry.name)
    except OSError:
        pass
    return sorted(set(names), key=lambda item: item.lower())


@router.get("/api/admin/server/disk-log")
async def list_disk_logs(
    request: Request,
    from_ts: int | None = Query(default=None, alias="from"),
    to_ts: int | None = Query(default=None, alias="to"),
    username: str | None = Query(default=None),
    level: str | None = Query(default=None),
    action: str | None = Query(default=None),
    result: str | None = Query(default=None),
    keyword: str | None = Query(default=None),
    source: str | None = Query(default=None),
    cursor: str | None = Query(default=None),
    limit: int = Query(default=50),
):
    await _superadmin(request)
    filters = _build_filters(from_ts, to_ts, username, level, action, result, keyword, source)
    limit_value = max(1, min(int(limit or 50), MAX_LIMIT))
    try:
        payload = await asyncio.to_thread(
            get_audit_store().query, filters, limit_value, cursor
        )
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=f"读取磁盘操作日志失败: {exc}")
    payload["filters"] = {
        "from": filters["from_ts"],
        "to": filters["to_ts"],
    }
    return payload


@router.get("/api/admin/server/disk-log/meta")
async def disk_log_meta(request: Request):
    await _superadmin(request)
    return {
        "users": await asyncio.to_thread(_users),
        "actions": list(ACTIONS),
        "levels": list(LEVELS),
        "config": load_config(),
    }


@router.get("/api/admin/server/disk-log/config")
async def get_disk_log_config(request: Request):
    await _superadmin(request)
    return {"config": load_config()}


@router.put("/api/admin/server/disk-log/config")
async def save_disk_log_config(request: Request):
    await _superadmin(request)
    body = await _json_body(request)
    try:
        saved = await asyncio.to_thread(update_config, body)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail=str(exc))
    return {"config": saved}


_CSV_HEADERS = [
    "时间", "级别", "操作", "结果", "用户", "来源", "虚拟路径",
    "真实路径", "目标路径", "类型", "大小(字节)", "覆盖", "IP", "客户端", "详情",
]


def _csv_safe(value) -> str:
    text = "" if value is None else str(value)
    if text[:1] in ("=", "+", "-", "@"):
        return "'" + text
    return text


def _csv_rows(filters: dict):
    buffer = io.StringIO()
    writer = csv.writer(buffer)
    writer.writerow(_CSV_HEADERS)
    yield "﻿" + buffer.getvalue()
    for item in get_audit_store().iter_export(filters):
        buffer.seek(0)
        buffer.truncate(0)
        writer.writerow([
            time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(item["ts"])),
            item["level"],
            item["action"],
            item["result"],
            _csv_safe(item["username"]),
            _csv_safe(item["source"]),
            _csv_safe(item["path"]),
            _csv_safe(item["real_path"]),
            _csv_safe(item["target_path"]),
            "目录" if item["is_dir"] else "文件",
            "" if item["size"] is None else item["size"],
            "是" if item["overwritten"] else "否",
            _csv_safe(item["ip"]),
            _csv_safe(item["user_agent"]),
            _csv_safe(json.dumps(item["detail"], ensure_ascii=False)),
        ])
        yield buffer.getvalue()


@router.get("/api/admin/server/disk-log/export")
async def export_disk_logs(
    request: Request,
    from_ts: int | None = Query(default=None, alias="from"),
    to_ts: int | None = Query(default=None, alias="to"),
    username: str | None = Query(default=None),
    level: str | None = Query(default=None),
    action: str | None = Query(default=None),
    result: str | None = Query(default=None),
    keyword: str | None = Query(default=None),
    source: str | None = Query(default=None),
):
    await _superadmin(request)
    filters = _build_filters(from_ts, to_ts, username, level, action, result, keyword, source)
    filename = time.strftime("disk-ops-%Y%m%d-%H%M%S.csv", time.localtime())
    headers = {"Content-Disposition": f'attachment; filename="{filename}"'}
    return StreamingResponse(
        _csv_rows(filters),
        media_type="text/csv; charset=utf-8",
        headers=headers,
    )
