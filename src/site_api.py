"""个人站点设置 API。"""

from __future__ import annotations

import json
import os
import time

from fastapi import APIRouter, HTTPException, Request

import src.account as account
import src.site_hosting as site_hosting

router = APIRouter()


def _audit(actor: str, action: str, target: str, details: dict | None = None) -> None:
    try:
        path = os.path.join(
            os.path.dirname(os.path.abspath(__file__)), "..", "log", "account", "audit.jsonl"
        )
        os.makedirs(os.path.dirname(path), exist_ok=True)
        record = {
            "ts": int(time.time()),
            "time": time.strftime("%Y-%m-%d %H:%M:%S"),
            "actor": actor,
            "action": action,
            "target": target,
            "details": details or {},
        }
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(record, ensure_ascii=False) + "\n")
    except OSError:
        pass


async def _current(request: Request) -> str:
    await account.verfiy_by_request(request)
    username = getattr(request, "username", None)
    if not username:
        raise HTTPException(status_code=401, detail="未登录")
    return username


async def _superadmin(request: Request) -> str:
    username = await _current(request)
    if not account.is_superadmin(username):
        raise HTTPException(status_code=403, detail="仅 SuperAdmin 可操作")
    return username


async def _body(request: Request) -> dict:
    try:
        data = await request.json()
    except Exception:
        raise HTTPException(status_code=400, detail="请求体必须是 JSON")
    if not isinstance(data, dict):
        raise HTTPException(status_code=400, detail="请求体必须是对象")
    return data


@router.get("/api/site/me")
async def get_my_site(request: Request):
    username = await _current(request)
    return site_hosting.public_site(username)


@router.put("/api/site/me")
async def update_my_site(request: Request):
    username = await _current(request)
    result = site_hosting.update_site(username, await _body(request), admin=False)
    _audit(username, "site_update", username, {"source": result.get("source")})
    return result


@router.get("/api/site/admin/{username}")
async def get_user_site(username: str, request: Request):
    await _superadmin(request)
    if not site_hosting.user_exists(username):
        raise HTTPException(status_code=404, detail="用户不存在")
    return site_hosting.public_site(username)


@router.put("/api/site/admin/{username}")
async def update_user_site(username: str, request: Request):
    actor = await _superadmin(request)
    result = site_hosting.update_site(username, await _body(request), admin=True)
    _audit(actor, "site_admin_update", username, {"source": result.get("source")})
    return result


@router.get("/api/site/admin")
async def list_sites(request: Request):
    await _superadmin(request)
    return {"sites": site_hosting.list_sites()}
