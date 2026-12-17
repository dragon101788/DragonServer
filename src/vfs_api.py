"""通用虚拟文件系统接口（/api/vfs）：主站路由与认证。

认证只读取 Authorization 请求头（不允许 cookie / URL token，避免写接口 CSRF）：
- Authorization: Bearer <账号 JWT> 或 Basic base64(user:pass) → 账号全部命名空间权限
- Authorization: Bearer dvfs.<b64user>.<id>.<secret> → 作用域令牌（限定根、权限、有效期）

站点子域的同名接口由 src/site_hosting.py 以站点所有者身份、只读权限分发。
"""

from __future__ import annotations

import asyncio
import base64
import os

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse

import src.account as account
import src.vfs_service as vfs_service
import src.vfs_tokens as vfs_tokens
from src.disk_audit import record_disk_event, record_download
from src.vfs_service import Principal

router = APIRouter(prefix="/api/vfs", tags=["vfs"])


def _unauthorized(detail: str = "未认证") -> HTTPException:
    return HTTPException(
        status_code=401,
        detail=detail,
        headers={"WWW-Authenticate": 'Bearer realm="VFS"'},
    )


async def _authenticate(request: Request, allow_scoped: bool = True) -> Principal:
    authorization = str(request.headers.get("authorization") or "").strip()
    if not authorization:
        raise _unauthorized()
    scheme, _sep, value = authorization.partition(" ")
    scheme = scheme.lower().strip()
    value = value.strip()
    if not scheme or not value:
        raise _unauthorized()

    if scheme == "bearer":
        if value.startswith("dvfs."):
            if not allow_scoped:
                raise HTTPException(status_code=403, detail="该操作仅支持账号认证")
            info = vfs_tokens.authenticate(value)
            if not info:
                raise _unauthorized("令牌无效或已过期")
            return Principal(
                username=info["username"],
                roots=set(info.get("roots") or []),
                permissions=set(info.get("permissions") or []),
                source="token",
                token_id=info.get("id"),
            )
        try:
            payload = await account.verfiy_by_token(f"Bearer {value}")
        except HTTPException:
            raise _unauthorized("令牌无效或已过期")
        username = str(payload.get("username") or "")
        if not username or username == "guest":
            raise _unauthorized("无效账号")
        try:
            username = account.validate_username(username)
        except ValueError:
            raise _unauthorized("无效账号")
        if not os.path.isdir(os.path.join(account.ACCOUNT_DIR, username)):
            raise _unauthorized("账号不存在")
        return Principal(username=username, roots=None, permissions=None, source="account")

    if scheme == "basic":
        try:
            decoded = base64.b64decode(value).decode("utf-8")
            username, _sep2, password = decoded.partition(":")
        except Exception:
            raise _unauthorized("无效的 Basic 认证")
        username = username.strip()
        if not username or not password or username == "guest":
            raise _unauthorized("无效账号或密码")
        try:
            username = account.validate_username(username)
        except ValueError:
            raise _unauthorized("无效账号或密码")
        try:
            ok = account.verfiy_by_userpassword(username, password)
        except HTTPException:
            ok = False
        if not ok:
            raise _unauthorized("无效账号或密码")
        return Principal(username=username, roots=None, permissions=None, source="account")

    raise _unauthorized()


async def _json_body(request: Request) -> dict:
    try:
        data = await request.json()
    except Exception:
        raise HTTPException(status_code=400, detail="请求体必须是 JSON")
    if not isinstance(data, dict):
        raise HTTPException(status_code=400, detail="请求体必须是对象")
    return data


# ---------------- 读取 ----------------

@router.get("/roots")
async def vfs_roots(request: Request):
    principal = await _authenticate(request)
    return JSONResponse(
        await asyncio.to_thread(vfs_service.roots_payload, principal),
        headers={"Cache-Control": "no-store"},
    )


@router.get("/list")
async def vfs_list(
    request: Request,
    path: str = "/",
    recursive: bool = False,
    offset: int = 0,
    limit: int = 500,
    include_hidden: bool = False,
    max_depth: int = 16,
):
    principal = await _authenticate(request)
    payload = await asyncio.to_thread(
        vfs_service.list_entries,
        principal, path, recursive, offset, limit, include_hidden, max_depth,
    )
    return JSONResponse(payload, headers={"Cache-Control": "no-store"})


@router.get("/stat")
async def vfs_stat(request: Request, path: str = "/"):
    principal = await _authenticate(request)
    payload = await asyncio.to_thread(vfs_service.stat_entry, principal, path)
    return JSONResponse(payload, headers={"Cache-Control": "no-store"})


@router.api_route("/file", methods=["GET", "HEAD"])
async def vfs_file(request: Request, path: str = "/", download: bool = False):
    principal = await _authenticate(request)
    response = await asyncio.to_thread(
        vfs_service.file_response, principal, path, request.method, download
    )
    if request.method == "GET":
        try:
            webpath, real_path = await asyncio.to_thread(
                vfs_service.resolve_audit_path, principal, path
            )
            size = None
            try:
                size = int(response.headers.get("content-length"))
            except (TypeError, ValueError):
                size = None
            record_download(
                username=principal.username,
                path=webpath,
                real_path=real_path,
                source="vfs",
                request=request,
                size=size,
                detail={"download": bool(download), "auth_source": principal.source},
            )
        except Exception:  # noqa: BLE001 - 日志失败不影响下载
            pass
    return response


@router.api_route("/thumb", methods=["GET", "HEAD"])
async def vfs_thumb(request: Request, path: str = "/", size: int = 320):
    principal = await _authenticate(request)
    response = await vfs_service.thumb_response(
        principal,
        path,
        request.method,
        size,
        request.headers.get("if-none-match"),
    )
    return response


# ---------------- 写入 ----------------

@router.put("/file")
async def vfs_upload(request: Request, path: str = "/"):
    principal = await _authenticate(request)
    payload, status_code = await vfs_service.upload_file(principal, path, request)
    try:
        webpath, real_path = vfs_service.resolve_audit_path(principal, path)
        record_disk_event(
            action="upload",
            path=webpath,
            username=principal.username,
            source="vfs",
            request=request,
            real_path=real_path,
            size=payload.get("size"),
            overwritten=(status_code == 200),
            detail={"auth_source": principal.source},
        )
    except Exception:  # noqa: BLE001
        pass
    return JSONResponse(payload, status_code=status_code)


@router.post("/mkdir")
async def vfs_mkdir(request: Request, path: str = "/", parents: bool = False):
    principal = await _authenticate(request)
    payload = await asyncio.to_thread(vfs_service.mkdir, principal, path, parents)
    try:
        webpath, real_path = vfs_service.resolve_audit_path(principal, path)
        record_disk_event(
            action="mkdir",
            path=webpath,
            username=principal.username,
            source="vfs",
            request=request,
            real_path=real_path,
            is_dir=True,
            detail={"auth_source": principal.source},
        )
    except Exception:  # noqa: BLE001
        pass
    return JSONResponse(payload, status_code=201)


@router.delete("/path")
async def vfs_delete(request: Request, path: str = "/", recursive: bool = False):
    principal = await _authenticate(request)
    webpath, real_path = "", ""
    try:
        webpath, real_path = await asyncio.to_thread(
            vfs_service.resolve_audit_path, principal, path
        )
        payload = await asyncio.to_thread(vfs_service.delete_path, principal, path, recursive)
    except Exception as exc:
        try:
            record_disk_event(
                action="delete",
                path=webpath or path,
                username=principal.username,
                source="vfs",
                request=request,
                real_path=real_path,
                result="failed",
                is_dir=os.path.isdir(real_path) if real_path else False,
                detail={"recursive": bool(recursive), "error": str(exc)[:300]},
            )
        except Exception:  # noqa: BLE001
            pass
        raise
    try:
        record_disk_event(
            action="delete",
            path=payload.get("deleted") or webpath,
            username=principal.username,
            source="vfs",
            request=request,
            real_path=real_path,
            is_dir=bool(payload.get("is_dir")),
            size=payload.get("size"),
            detail={"recursive": bool(recursive), "auth_source": principal.source},
        )
    except Exception:  # noqa: BLE001
        pass
    return JSONResponse(payload)


@router.post("/move")
async def vfs_move(request: Request):
    principal = await _authenticate(request)
    body = await _json_body(request)
    source = body.get("from")
    destination = body.get("to")
    if not isinstance(source, str) or not source.strip() or not isinstance(destination, str) or not destination.strip():
        raise HTTPException(status_code=400, detail="需要提供 from 和 to")
    overwrite = bool(body.get("overwrite", True))
    src_web, src_real = "", ""
    dst_web, dst_real = str(destination), ""
    try:
        src_web, src_real = await asyncio.to_thread(
            vfs_service.resolve_audit_path, principal, source
        )
        dst_web, dst_real = await asyncio.to_thread(
            vfs_service.resolve_audit_path, principal, destination
        )
        payload = await vfs_service.move_path(principal, source, destination, overwrite)
    except Exception as exc:
        try:
            if src_web != dst_web:
                record_disk_event(
                    action="move",
                    path=src_web or source,
                    username=principal.username,
                    source="vfs",
                    request=request,
                    real_path=src_real,
                    target_path=dst_web,
                    target_real_path=dst_real,
                    result="failed",
                    detail={"error": str(exc)[:300], "auth_source": principal.source},
                )
        except Exception:  # noqa: BLE001
            pass
        raise
    try:
        if src_web != dst_web:
            record_disk_event(
                action="move",
                path=src_web,
                username=principal.username,
                source="vfs",
                request=request,
                real_path=src_real,
                target_path=dst_web,
                target_real_path=dst_real,
                is_dir=bool(payload.get("is_dir")),
                overwritten=bool(payload.get("overwritten")),
                detail={"auth_source": principal.source},
            )
    except Exception:  # noqa: BLE001
        pass
    return JSONResponse(payload)


# ---------------- 作用域令牌管理 ----------------

@router.get("/tokens")
async def vfs_tokens_list(request: Request):
    principal = await _authenticate(request, allow_scoped=False)
    return JSONResponse(
        {"tokens": vfs_tokens.list_tokens(principal.username)},
        headers={"Cache-Control": "no-store"},
    )


@router.post("/tokens")
async def vfs_tokens_create(request: Request):
    principal = await _authenticate(request, allow_scoped=False)
    body = await _json_body(request)
    accessible = [root["path"] for root in vfs_service.accessible_roots(principal.username)]
    result = await asyncio.to_thread(
        vfs_tokens.create_token,
        principal.username,
        str(body.get("name") or ""),
        body.get("roots"),
        body.get("permissions"),
        body.get("expires_days", 365),
        accessible,
    )
    return JSONResponse(result, status_code=201)


@router.delete("/tokens/{token_id}")
async def vfs_tokens_revoke(request: Request, token_id: str):
    principal = await _authenticate(request, allow_scoped=False)
    ok = await asyncio.to_thread(vfs_tokens.revoke_token, principal.username, token_id)
    if not ok:
        raise HTTPException(status_code=404, detail="令牌不存在")
    return JSONResponse({"revoked": token_id})
