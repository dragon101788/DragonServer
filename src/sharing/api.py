"""分享的公开接口与所有者管理接口。"""

from __future__ import annotations

import asyncio
import os
import threading
import time

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse

import src.vfs_service as vfs_service
import src.vfs_api as vfs_api
from src.sharing import access, bundle, config, files, store, tokens
from src.sharing.access import ShareContext, ShareError

public_router = APIRouter(prefix="/api/share", tags=["share-public"])
owner_router = APIRouter(prefix="/api/shares", tags=["share-owner"])
shell_router = APIRouter(tags=["share-shell"])

_RATE_LOCK = threading.Lock()
_RATE: dict[tuple[str, str], tuple[int, int]] = {}


def _raise(error: ShareError) -> None:
    raise HTTPException(
        status_code=error.status_code,
        detail={"code": error.code, "message": error.message},
    )


async def _json_body(request: Request) -> dict:
    try:
        data = await request.json()
    except Exception:
        raise HTTPException(status_code=400, detail="请求体必须是 JSON")
    if not isinstance(data, dict):
        raise HTTPException(status_code=400, detail="请求体必须是对象")
    return data


def _rate_limit(request: Request, share_key: str) -> None:
    now = int(time.time())
    window = now // 60
    host = ""
    try:
        host = str(request.client.host or "")
    except Exception:
        host = ""
    key = (host, share_key)
    limit = config.public_requests_per_minute()
    with _RATE_LOCK:
        if len(_RATE) > 4096:
            for old_key, (old_window, _count) in list(_RATE.items()):
                if old_window != window:
                    _RATE.pop(old_key, None)
        started, count = _RATE.get(key, (window, 0))
        if started != window:
            started, count = window, 0
        count += 1
        _RATE[key] = (started, count)
        if count > limit:
            raise ShareError("rate_limited", "访问过于频繁，请稍后再试", 429)


def _session_cookie(request: Request, share_id: str) -> ShareContext:
    secure = config.cookie_secure()
    name = tokens.cookie_name(share_id, secure)
    raw = request.cookies.get(name)
    parsed = tokens.parse_session_token(raw or "")
    if not parsed or parsed.get("share_id") != share_id:
        raise ShareError("session", "访问会话无效，请重新打开分享链接", 401)
    try:
        return access.load_for_session(share_id, int(parsed["version"]))
    except ShareError:
        raise


def _public_info(ctx: ShareContext) -> dict:
    resolved = access.resolve_path(ctx, "", must_exist=True)
    info = {
        "id": ctx.share_id,
        "kind": ctx.kind,
        "title": ctx.title or resolved.name,
        "name": resolved.name,
        "expires_at": ctx.record.get("expires_at"),
        "permissions": {
            "preview": ctx.allow_preview,
            "download": ctx.allow_download,
            "bundle": ctx.allow_bundle and ctx.kind == "dir",
        },
        "bundle_limits": {
            "files": config.max_bundle_files(),
            "bytes": config.max_bundle_bytes(),
        },
        "view_mode": access.normalize_view_mode(ctx.record.get("view_mode"), ctx.kind),
    }
    if ctx.kind == "file" and resolved.is_file:
        try:
            stat_result = os.stat(resolved.full, follow_symlinks=False)
            size = int(stat_result.st_size)
            mtime = int(stat_result.st_mtime)
        except OSError:
            raise access.invalid_share()
        info["file"] = {
            "name": resolved.name,
            "path": "",
            "size": size,
            "mtime": mtime,
            "preview_kind": files.classify(resolved.name)["preview_kind"],
        }
    return info


# ---------------- 公开接口 ----------------


@public_router.post("/session")
async def create_session(request: Request):
    body = await _json_body(request)
    raw_token = body.get("token")
    if not isinstance(raw_token, str) or not raw_token:
        _raise(access.invalid_share())
    try:
        _rate_limit(request, "session")
        ctx = await asyncio.to_thread(access.load_by_token, raw_token)
        info = await asyncio.to_thread(_public_info, ctx)
        ttl = config.session_seconds()
        expires_at = ctx.record.get("expires_at")
        if expires_at is not None:
            ttl = max(1, min(ttl, int(expires_at) - int(time.time())))
        session_token = tokens.make_session_token(ctx.share_id, int(ctx.record["link_version"]), ttl)
        await asyncio.to_thread(store.record_visit, ctx.share_id)
    except ShareError as exc:
        _raise(exc)
    secure = config.cookie_secure()
    response = JSONResponse(info, headers={"Cache-Control": "no-store"})
    response.set_cookie(
        key=tokens.cookie_name(ctx.share_id, secure),
        value=session_token,
        max_age=ttl,
        path="/",
        secure=secure,
        httponly=True,
        samesite="lax",
    )
    return response


@public_router.get("/{share_id}/info")
async def public_info(share_id: str, request: Request):
    try:
        _rate_limit(request, share_id)
        ctx = await asyncio.to_thread(_session_cookie, request, share_id)
        info = await asyncio.to_thread(_public_info, ctx)
    except ShareError as exc:
        _raise(exc)
    return JSONResponse(info, headers={"Cache-Control": "no-store"})


@public_router.get("/{share_id}/list")
async def public_list(share_id: str, request: Request, path: str = ""):
    try:
        _rate_limit(request, share_id)
        ctx = await asyncio.to_thread(_session_cookie, request, share_id)
        payload = await asyncio.to_thread(files.list_directory, ctx, path)
    except ShareError as exc:
        _raise(exc)
    return JSONResponse(payload, headers={"Cache-Control": "no-store"})


@public_router.api_route("/{share_id}/file", methods=["GET", "HEAD"])
async def public_file(
    share_id: str,
    request: Request,
    path: str = "",
    mode: str = "preview",
):
    try:
        _rate_limit(request, share_id)
        ctx = await asyncio.to_thread(_session_cookie, request, share_id)
        response = await asyncio.to_thread(files.file_response, ctx, path, mode, request.method)
        if str(mode).lower() == "download" and request.method == "GET":
            await asyncio.to_thread(store.record_download, ctx.share_id)
    except ShareError as exc:
        _raise(exc)
    return response


@public_router.api_route("/{share_id}/thumb", methods=["GET", "HEAD"])
async def public_thumb(
    share_id: str,
    request: Request,
    path: str = "",
    size: int = 320,
):
    try:
        _rate_limit(request, share_id)
        ctx = await asyncio.to_thread(_session_cookie, request, share_id)
        response = await files.thumb_response(
            ctx,
            path,
            request.method,
            size,
            request.headers.get("if-none-match"),
        )
    except ShareError as exc:
        _raise(exc)
    return response


@public_router.post("/{share_id}/bundle")
async def public_bundle(share_id: str, request: Request):
    body = await _json_body(request)
    try:
        _rate_limit(request, share_id)
        ctx = await asyncio.to_thread(_session_cookie, request, share_id)
        ticket = await asyncio.to_thread(bundle.create_ticket, ctx, body.get("paths"))
    except ShareError as exc:
        _raise(exc)
    except bundle.BundleError as exc:
        raise HTTPException(status_code=exc.status_code, detail={"code": "limit", "message": exc.message})
    payload = {
        "ticket": ticket,
        "url": f"/api/share/{share_id}/bundle/{ticket}",
    }
    return JSONResponse(payload, headers={"Cache-Control": "no-store"})


@public_router.get("/{share_id}/bundle/{ticket_id}")
async def public_bundle_download(share_id: str, ticket_id: str, request: Request):
    try:
        _rate_limit(request, share_id)
        ctx = await asyncio.to_thread(_session_cookie, request, share_id)
        files_list, filename, release = await asyncio.to_thread(bundle.prepare_download, ctx, ticket_id)
    except ShareError as exc:
        _raise(exc)
    except bundle.BundleError as exc:
        raise HTTPException(status_code=exc.status_code, detail={"code": "limit", "message": exc.message})
    return bundle.stream_zip(ctx, files_list, filename, release)


@shell_router.get("/s/{token}")
async def share_shell(token: str):
    index = os.path.join(_shareweb_dir(), "index.html")
    if not os.path.isfile(index):
        raise HTTPException(status_code=503, detail="分享页面尚未构建")
    headers = {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "X-Frame-Options": "DENY",
        "X-Robots-Tag": "noindex, nofollow",
        "Content-Security-Policy": (
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
            "img-src 'self' data: blob:; media-src 'self'; frame-src 'self'; "
            "connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; "
            "form-action 'none'; frame-ancestors 'none'"
        ),
    }
    return FileResponse(index, media_type="text/html; charset=utf-8", headers=headers)


def _shareweb_dir() -> str:
    try:
        import Resource

        if getattr(Resource.path, "src", None):
            return os.path.join(Resource.path.src, "shareweb")
    except Exception:
        pass
    root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    return os.path.join(root, "src", "shareweb")


# ---------------- 所有者接口 ----------------


async def _owner(request: Request) -> str:
    try:
        principal = await vfs_api._authenticate(request, allow_scoped=False)
    except HTTPException:
        raise
    return principal.username


def _bool_field(body: dict, key: str, default: bool) -> bool:
    if key not in body:
        return default
    value = body[key]
    if not isinstance(value, bool):
        raise HTTPException(status_code=400, detail=f"{key} 必须是布尔值")
    return value


def _validate_permissions(body: dict, kind: str, current: dict | None = None) -> dict:
    base_preview = bool(current.get("allow_preview")) if current else True
    base_download = bool(current.get("allow_download")) if current else False
    base_bundle = bool(current.get("allow_bundle")) if current else False
    allow_preview = _bool_field(body, "allow_preview", base_preview)
    allow_download = _bool_field(body, "allow_download", base_download)
    allow_bundle = _bool_field(body, "allow_bundle", base_bundle)
    if kind != "dir":
        allow_bundle = False
    if allow_bundle and not allow_download:
        raise HTTPException(status_code=400, detail="允许打包前必须先允许下载")
    return {
        "allow_preview": allow_preview,
        "allow_download": allow_download,
        "allow_bundle": allow_bundle,
    }


def _view_mode_field(body: dict, kind: str, default: str = "list") -> str:
    if "view_mode" not in body:
        return default if kind == "dir" else "list"
    value = body.get("view_mode")
    if kind != "dir":
        return "list"
    if not isinstance(value, str):
        raise HTTPException(status_code=400, detail="视图类型不正确")
    normalized = value.strip().lower()
    if normalized not in access.VIEW_MODES:
        raise HTTPException(status_code=400, detail="视图类型只能是 photos、grid、list 或 theater")
    return normalized


def _parse_expiry(body: dict) -> int | None:
    value = body.get("expires_at")
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise HTTPException(status_code=400, detail="失效时间格式不正确")
    timestamp = int(value)
    if timestamp <= int(time.time()):
        raise HTTPException(status_code=400, detail="失效时间必须晚于当前时间")
    if timestamp > 253402300799:
        raise HTTPException(status_code=400, detail="失效时间超出范围")
    return timestamp


def _owner_payload(record: dict) -> dict:
    token = tokens.make_link_token(str(record["link_id"]), int(record["link_version"]))
    payload = {
        "id": record["id"],
        "kind": record["kind"],
        "title": record.get("title") or "",
        "path": record["root_path"],
        "permissions": {
            "preview": bool(record.get("allow_preview")),
            "download": bool(record.get("allow_download")),
            "bundle": bool(record.get("allow_bundle")),
        },
        "view_mode": access.normalize_view_mode(record.get("view_mode"), str(record.get("kind") or "")),
        "expires_at": record.get("expires_at"),
        "enabled": bool(record.get("enabled")),
        "status": access.share_status(record),
        "created_at": record.get("created_at"),
        "updated_at": record.get("updated_at"),
        "visits": int(record.get("visits") or 0),
        "downloads": int(record.get("downloads") or 0),
        "last_access_at": record.get("last_access_at"),
        "url": config.public_url(token),
    }
    return payload


@owner_router.post("")
async def create_share(request: Request):
    owner = await _owner(request)
    if not config.public_host():
        raise HTTPException(status_code=503, detail="尚未配置分享域名，无法创建公开分享")
    body = await _json_body(request)
    webpath, full, kind = await asyncio.to_thread(access.validate_target, owner, body.get("path"))
    permissions = _validate_permissions(body, kind)
    view_mode = _view_mode_field(body, kind)
    if "expires_at" in body:
        expires_at = _parse_expiry(body)
    else:
        expires_at = int(time.time()) + 7 * 24 * 3600
    title = str(body.get("title") or "").strip()
    if len(title) > 120:
        raise HTTPException(status_code=400, detail="标题最多 120 个字符")
    if not title:
        title = "共享文件" if webpath == "/" else (os.path.basename(full.rstrip("\\/")) or "分享")
    record = await asyncio.to_thread(
        store.create_share,
        {
            "id": tokens.new_id(),
            "owner": owner,
            "root_path": webpath,
            "root_host": os.path.normcase(os.path.abspath(full)),
            "kind": kind,
            "title": title,
            "expires_at": expires_at,
            "allow_preview": permissions["allow_preview"],
            "allow_download": permissions["allow_download"],
            "allow_bundle": permissions["allow_bundle"],
            "view_mode": view_mode,
            "link_id": tokens.new_id(),
            "link_version": 1,
        },
    )
    return JSONResponse(_owner_payload(record), status_code=201, headers={"Cache-Control": "no-store"})


@owner_router.get("")
async def list_shares(request: Request):
    owner = await _owner(request)
    records = await asyncio.to_thread(store.list_by_owner, owner)
    payload = await asyncio.to_thread(lambda: [_owner_payload(item) for item in records])
    return JSONResponse({"shares": payload}, headers={"Cache-Control": "no-store"})


@owner_router.patch("/{share_id}")
async def update_share(share_id: str, request: Request):
    owner = await _owner(request)
    body = await _json_body(request)
    current = await asyncio.to_thread(store.get_share, share_id)
    if not current or current.get("owner") != owner:
        raise HTTPException(status_code=404, detail="分享不存在")
    fields: dict = {}
    if "allow_preview" in body or "allow_download" in body or "allow_bundle" in body:
        fields.update(_validate_permissions(body, str(current["kind"]), current))
    if "view_mode" in body:
        fields["view_mode"] = _view_mode_field(body, str(current["kind"]), str(current.get("view_mode") or "list"))
    if "title" in body:
        title = str(body.get("title") or "").strip()
        if not title or len(title) > 120:
            raise HTTPException(status_code=400, detail="标题需要 1 到 120 个字符")
        fields["title"] = title
    if "expires_at" in body:
        fields["expires_at"] = _parse_expiry(body)
    if "enabled" in body:
        fields["enabled"] = _bool_field(body, "enabled", True)
    updated = await asyncio.to_thread(store.update_share, share_id, owner, fields)
    if not updated:
        raise HTTPException(status_code=404, detail="分享不存在")
    return JSONResponse(_owner_payload(updated), headers={"Cache-Control": "no-store"})


@owner_router.post("/{share_id}/reset-link")
async def reset_link(share_id: str, request: Request):
    owner = await _owner(request)
    updated = await asyncio.to_thread(store.rotate_link, share_id, owner)
    if not updated:
        raise HTTPException(status_code=404, detail="分享不存在")
    return JSONResponse(_owner_payload(updated), headers={"Cache-Control": "no-store"})


@owner_router.delete("/{share_id}")
async def delete_share(share_id: str, request: Request):
    owner = await _owner(request)
    removed = await asyncio.to_thread(store.delete_share, share_id, owner)
    if not removed:
        raise HTTPException(status_code=404, detail="分享不存在")
    return JSONResponse({"deleted": share_id})
