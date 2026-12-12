"""用户管理 API：个人设置与 SuperAdmin 用户管理。

普通用户：
- GET  /api/my/webdav      自己的 WebDAV 目录（隐藏主机路径）
- POST /api/my/password    修改自己的密码（要求旧密码）

SuperAdmin：
- GET  /api/admin/users
- POST /api/admin/users
- GET  /api/admin/users/{username}
- PUT  /api/admin/users/{username}/webdav
- POST /api/admin/users/{username}/password
"""

from __future__ import annotations

import json
import os
import time

from fastapi import APIRouter, HTTPException, Request

import src.account as account
import src.webdav.WebdavService as WebdavService
from src.webdav.config_validation import normalize_webdav_config, public_webdav_config

router = APIRouter()

ALLOWED_ROLES = ("User", "Admin", "SuperAdmin")


def _audit(actor: str, action: str, target: str, details: dict = None) -> None:
    try:
        root = os.path.dirname(os.path.abspath(__file__))
        path = os.path.join(root, "..", "log", "account", "audit.jsonl")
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


async def _superadmin(request: Request) -> str:
    await account.verfiy_by_request(request)
    actor = getattr(request, "username", None)
    if not actor or not account.is_superadmin(actor):
        raise HTTPException(status_code=403, detail="仅 SuperAdmin 可操作")
    return actor


def _user_dir(username: str) -> str:
    return os.path.join(account.ACCOUNT_DIR, username)


def _validate_role(role) -> list[str]:
    if role is None:
        return []
    if isinstance(role, str):
        role = [role]
    if not isinstance(role, (list, tuple)):
        raise HTTPException(status_code=400, detail="角色格式错误")
    result = []
    for item in role:
        text = str(item).strip()
        if text not in ALLOWED_ROLES:
            raise HTTPException(status_code=400, detail=f"不支持的角色: {text}")
        if text not in result:
            result.append(text)
    return result


def _summary(username: str, profile: dict = None) -> dict:
    if profile is None:
        try:
            profile = account.get_profile(username)
        except Exception:
            profile = {}
    roles = account.get_roles(username)
    return {
        "username": username,
        "nickname": profile.get("nickname") or username,
        "description": profile.get("description") or "",
        "role": roles,
        "has_webdav": os.path.exists(os.path.join(_user_dir(username), "webdav.py")),
    }


@router.get("/api/admin/users")
async def list_users(request: Request):
    actor = await _superadmin(request)
    users = []
    try:
        names = os.listdir(account.ACCOUNT_DIR)
    except OSError:
        names = []
    for name in names:
        if not os.path.isdir(_user_dir(name)):
            continue
        try:
            name = account.validate_username(name)
        except ValueError:
            continue
        users.append(_summary(name))
    users.sort(key=lambda item: item["username"].lower())
    return {"users": users}


@router.post("/api/admin/users")
async def create_user(request: Request):
    actor = await _superadmin(request)
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="请求格式错误")
    username = str(body.get("username") or "").strip()
    password = str(body.get("password") or "")
    nickname = str(body.get("nickname") or "").strip() or username
    try:
        username = account.validate_username(username)
    except ValueError:
        raise HTTPException(status_code=400, detail="用户名包含非法字符")
    if len(password) < 6:
        raise HTTPException(status_code=400, detail="密码至少 6 位")
    if os.path.exists(_user_dir(username)):
        raise HTTPException(status_code=409, detail="用户已存在")
    role = _validate_role(body.get("role")) or ["User"]
    create_webdav = bool(body.get("create_webdav", True))

    account.create_user(username, password, nickname, role=role)
    if create_webdav:
        WebdavService.create_user_dav_config(username)
    _audit(actor, "create_user", username, {"create_webdav": create_webdav, "role": role})
    return _summary(username)


@router.get("/api/admin/users/{username}")
async def get_user(request: Request, username: str):
    await _superadmin(request)
    try:
        username = account.validate_username(username)
    except ValueError:
        raise HTTPException(status_code=400, detail="用户名包含非法字符")
    try:
        profile = account.get_profile(username)
    except Exception:
        raise HTTPException(status_code=404, detail="用户不存在")
    config = WebdavService.get_user_config(username)
    return {
        "profile": profile,
        "webdav": config.to_dict() if config else None,
    }


@router.put("/api/admin/users/{username}/webdav")
async def update_webdav(request: Request, username: str):
    actor = await _superadmin(request)
    try:
        username = account.validate_username(username)
    except ValueError:
        raise HTTPException(status_code=400, detail="用户名包含非法字符")
    config = WebdavService.get_user_config(username)
    if config is None:
        # 管理员可以为已有用户补建 WebDAV 配置。
        try:
            WebdavService.create_user_dav_config(username)
            config = WebdavService.get_user_config(username)
        except Exception as exc:
            raise HTTPException(status_code=500, detail=f"创建 WebDAV 配置失败: {exc}")
    if config is None:
        raise HTTPException(status_code=500, detail="创建 WebDAV 配置失败")
    body = await request.json()
    try:
        normalized, warnings = normalize_webdav_config(body, config.to_dict())
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    config.update(normalized)
    _audit(actor, "update_webdav", username, {"warnings": warnings})
    return {"webdav": normalized, "warnings": warnings}


@router.post("/api/admin/users/{username}/password")
async def admin_change_password(request: Request, username: str):
    actor = await _superadmin(request)
    try:
        username = account.validate_username(username)
    except ValueError:
        raise HTTPException(status_code=400, detail="用户名包含非法字符")
    body = await request.json()
    new_password = str(body.get("new_password") or "")
    if len(new_password) < 6:
        raise HTTPException(status_code=400, detail="密码至少 6 位")
    try:
        account.change_password(username, new_password)
    except Exception:
        raise HTTPException(status_code=404, detail="用户不存在")
    _audit(actor, "reset_password", username)
    return {"message": "密码已重置"}


@router.get("/api/my/webdav")
async def my_webdav(request: Request):
    await account.verfiy_by_request(request)
    username = getattr(request, "username", None)
    if not username:
        raise HTTPException(status_code=401, detail="未登录")
    config = WebdavService.get_user_config(username)
    if config is None:
        return {"webdav": None}
    return {"webdav": public_webdav_config(config.to_dict())}


@router.post("/api/my/password")
async def my_password(request: Request):
    await account.verfiy_by_request(request)
    username = getattr(request, "username", None)
    if not username:
        raise HTTPException(status_code=401, detail="未登录")
    body = await request.json()
    current = str(body.get("current_password") or "")
    new_password = str(body.get("new_password") or "")
    if len(new_password) < 6:
        raise HTTPException(status_code=400, detail="新密码至少 6 位")
    try:
        ok = account.verfiy_by_userpassword(username, current)
    except HTTPException:
        ok = False
    if not ok:
        raise HTTPException(status_code=400, detail="当前密码错误")
    account.change_password(username, new_password)
    _audit(username, "change_own_password", username)
    return {"message": "密码修改成功"}
