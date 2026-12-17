"""通用虚拟文件系统（/api/vfs）核心逻辑。

统一使用 WebDAV 的虚拟路径命名空间：
- 主目录："/"（用户 webdav.py 的 path）
- 虚拟目录："/<虚拟目录名>/..."（virtual_paths 映射）

同时复用于主站 API（账号/作用域令牌认证）和用户站点的只读接口。
所有路径解析、readonly/limits 校验和配额检查均复用 WebdavService。
"""

from __future__ import annotations

import asyncio
import mimetypes
import os
import re
import shutil
import stat
import tempfile
import time
from dataclasses import dataclass, field
from typing import Any, Iterable, Optional

from fastapi import HTTPException
from fastapi.responses import FileResponse, Response

import src.webdav.WebdavService as WebdavService
from src.webdav.Thumb import ResponseThumb, remove_cache, thumb_etag

PERMISSIONS = ("list", "read", "thumb", "upload", "delete")
READ_PERMISSIONS = ("list", "read", "thumb")

VIDEO_MIME = {
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".mkv": "video/x-matroska",
    ".avi": "video/x-msvideo",
    ".ts": "video/mp2t",
    ".flv": "video/x-flv",
    ".wmv": "video/x-ms-wmv",
}

BLOCKED_NAMES = {
    ".git", ".env", ".dragon.json", "webdav.py", "profile.json",
    "agent.db", "agent.db-wal", "agent.db-shm", "site.json", "vfs_tokens.json",
}
BLOCKED_SUFFIXES = (".db-wal", ".db-shm")
RESERVED_NAME_RE = re.compile(r"^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$", re.I)
MAX_SCAN_ENTRIES = 50000
MAX_LIST_LIMIT = 5000
DISK_CHECK_STEP = 32 * 1024 * 1024


@dataclass
class Principal:
    username: str
    roots: Optional[set[str]] = None
    permissions: Optional[set[str]] = None
    source: str = "api"
    token_id: Optional[str] = None


@dataclass
class _VfsRequest:
    username: str


def _project_root() -> str:
    return os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def normalize_root_ref(value: Any) -> str:
    text = str(value or "").replace("\\", "/").strip()
    parts = [part for part in text.split("/") if part]
    if not parts:
        return "/"
    return "/" + "/".join(parts)


def normalize_webpath(value: Any) -> str:
    raw = str(value or "").replace("\\", "/")
    if "\x00" in raw:
        raise HTTPException(status_code=400, detail="非法路径")
    try:
        safe = WebdavService._safe_webpath(raw)
    except HTTPException:
        raise
    webpath = "/" + safe if safe else "/"
    for part in webpath.split("/"):
        if not part:
            continue
        low = part.lower()
        if low in BLOCKED_NAMES or low.endswith(BLOCKED_SUFFIXES):
            raise HTTPException(status_code=404, detail="Not Found")
    return webpath


def _root_of_path(username: str, webpath: str) -> str:
    """返回 webpath 所属的根前缀（"/" 或 "/<虚拟目录名>"），与 _split_webpath 一致。"""
    raw = str(webpath or "").lstrip("/")
    try:
        config = WebdavService.get_user_config(username)
        virtuals = (config.get("virtual_paths") or {}) if config is not None else {}
    except Exception:
        virtuals = {}
    if not isinstance(virtuals, dict):
        return "/"
    for virtual_path in sorted(virtuals.keys(), key=lambda item: len(str(item or "")), reverse=True):
        prefix = str(virtual_path or "").replace("\\", "/").strip("/")
        if not prefix:
            continue
        if raw == prefix or raw.startswith(prefix + "/"):
            return "/" + prefix
    return "/"


def _is_root_path(username: str, webpath: str) -> bool:
    if webpath == "/":
        return True
    return _root_of_path(username, webpath) == webpath


def accessible_roots(username: str) -> list[dict]:
    """返回用户可访问的根（仅公开字段，不暴露主机绝对路径）。"""
    try:
        config = WebdavService.get_user_config(username)
    except Exception:
        return []
    if config is None:
        return []
    data = config.to_dict() if hasattr(config, "to_dict") else dict(config)
    roots: list[dict] = []
    primary_path = data.get("path")
    if primary_path:
        readonly = bool(data.get("readonly", False))
        roots.append({
            "name": "主目录",
            "path": "/",
            "primary": True,
            "readonly": readonly,
            "limits": ["download"] if readonly else ["download", "upload", "delete", "shared"],
        })
    virtuals = data.get("virtual_paths") or {}
    if isinstance(virtuals, dict):
        seen: set[str] = set()
        for raw_name, item in virtuals.items():
            if not isinstance(item, dict):
                continue
            name = str(raw_name or "").replace("\\", "/").strip("/")
            if not name:
                continue
            root_path = "/" + name
            if root_path in seen:
                continue
            base = item.get("path")
            if not isinstance(base, str) or not base.strip():
                continue
            try:
                base_abs = base if os.path.isabs(base) else os.path.join(_project_root(), base)
                exists = os.path.isdir(base_abs)
            except OSError:
                exists = False
            if not exists:
                continue
            raw_limits = item.get("limits")
            limits = [str(x) for x in raw_limits] if isinstance(raw_limits, (list, tuple)) else []
            seen.add(root_path)
            roots.append({
                "name": name,
                "path": root_path,
                "primary": False,
                "readonly": bool(item.get("readonly", False)),
                "limits": limits,
            })
    return roots


def site_allowed_roots(username: str, raw_vfs_roots: Any) -> list[str]:
    """站点子域允许访问的根列表：显式 vfs_roots 白名单，缺省为只读虚拟目录。"""
    roots = accessible_roots(username)
    available = {root["path"]: root for root in roots}
    if isinstance(raw_vfs_roots, (list, tuple)) and len(raw_vfs_roots) > 0:
        result: list[str] = []
        for item in raw_vfs_roots:
            if not isinstance(item, str):
                continue
            ref = normalize_root_ref(item)
            if ref in available and ref not in result:
                result.append(ref)
        return result
    return [
        root["path"] for root in roots
        if not root.get("primary") and bool(root.get("readonly"))
    ]


def roots_payload(principal: Principal) -> dict:
    roots = accessible_roots(principal.username)
    if principal.roots is not None:
        allowed = {normalize_root_ref(item) for item in principal.roots}
        roots = [root for root in roots if root["path"] in allowed]
    return {
        "roots": [
            {
                "name": root["name"],
                "path": root["path"],
                "primary": bool(root.get("primary")),
                "readonly": bool(root["readonly"]),
                "limits": list(root["limits"]),
            }
            for root in roots
        ]
    }


def _require_perm(principal: Principal, *needed: str) -> None:
    if principal.permissions is None:
        return
    if not any(perm in principal.permissions for perm in needed):
        raise HTTPException(status_code=403, detail="当前凭据没有该操作权限")


def _check_root_access(principal: Principal, webpath: str) -> None:
    if principal.roots is None:
        return
    allowed = {normalize_root_ref(item) for item in principal.roots}
    root_path = _root_of_path(principal.username, webpath)
    if root_path not in allowed:
        raise HTTPException(status_code=403, detail="无权访问该目录")


def _resolve(principal: Principal, raw_path: Any) -> tuple[str, str]:
    webpath = normalize_webpath(raw_path)
    _check_root_access(principal, webpath)
    req = _VfsRequest(principal.username)
    full = WebdavService.get_full_path(req, webpath)
    return webpath, full


def resolve_audit_path(principal: Principal, raw_path: Any) -> tuple[str, str]:
    """返回 (虚拟路径, 主机路径)，供审计日志定位真实文件。"""
    return _resolve(principal, raw_path)


def _content_type(name: str) -> str:
    ext = os.path.splitext(str(name or ""))[1].lower()
    if ext in VIDEO_MIME:
        return VIDEO_MIME[ext]
    guessed, _encoding = mimetypes.guess_type(str(name or ""))
    return guessed or ""


def _is_reparse_point(path: str) -> bool:
    if os.name != "nt":
        return os.path.islink(path)
    try:
        info = os.stat(path, follow_symlinks=False)
        return bool(
            getattr(info, "st_file_attributes", 0)
            & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
        )
    except OSError:
        return True


def _is_blocked_name(name: str) -> bool:
    low = str(name or "").lower()
    return low in BLOCKED_NAMES or low.endswith(BLOCKED_SUFFIXES) or bool(RESERVED_NAME_RE.match(low))


def _visible_name(name: str, include_hidden: bool) -> bool:
    if not name or _is_blocked_name(name):
        return False
    if not include_hidden and name.startswith("."):
        return False
    return True


def _entry_payload(full_path: str, webpath: str, name: str, info: os.stat_result, is_dir: bool) -> dict:
    return {
        "name": name,
        "path": webpath,
        "is_dir": bool(is_dir),
        "size": 0 if is_dir else int(getattr(info, "st_size", 0)),
        "mtime": int(getattr(info, "st_mtime", 0) or 0),
        "content_type": "application/directory" if is_dir else _content_type(name),
    }


def _scandir_entries(directory: str, parent_webpath: str, include_hidden: bool) -> list[dict]:
    try:
        raw_entries = list(os.scandir(directory))
    except OSError:
        return []
    entries: list[dict] = []
    for entry in raw_entries:
        name = entry.name
        if not _visible_name(name, include_hidden):
            continue
        try:
            if _is_reparse_point(entry.path):
                continue
            if entry.is_dir(follow_symlinks=False):
                is_dir = True
            elif entry.is_file(follow_symlinks=False):
                is_dir = False
            else:
                continue
            info = entry.stat(follow_symlinks=False)
        except OSError:
            continue
        child_path = f"/{name}" if parent_webpath == "/" else f"{parent_webpath}/{name}"
        entries.append(_entry_payload(entry.path, child_path, name, info, is_dir))
    entries.sort(key=lambda item: (not item["is_dir"], str(item["name"]).lower()))
    return entries


def list_entries(
    principal: Principal,
    path: str = "/",
    recursive: bool = False,
    offset: int = 0,
    limit: int = 500,
    include_hidden: bool = False,
    max_depth: int = 16,
) -> dict:
    _require_perm(principal, "list")
    webpath, full = _resolve(principal, path)
    if not os.path.exists(full):
        raise HTTPException(status_code=404, detail="目录不存在")
    if not os.path.isdir(full):
        raise HTTPException(status_code=400, detail="路径不是目录")
    try:
        offset = max(0, int(offset))
    except (TypeError, ValueError):
        offset = 0
    try:
        limit = int(limit)
    except (TypeError, ValueError):
        limit = 500
    limit = max(1, min(limit, MAX_LIST_LIMIT))
    try:
        max_depth = max(1, min(int(max_depth), 32))
    except (TypeError, ValueError):
        max_depth = 16

    truncated = False
    if not recursive:
        entries = _scandir_entries(full, webpath, include_hidden)
    else:
        entries = []
        stack: list[tuple[str, str, int]] = [(full, webpath, 1)]
        while stack:
            current_dir, current_web, depth = stack.pop()
            children = _scandir_entries(current_dir, current_web, include_hidden)
            for child in children:
                entries.append(child)
                if len(entries) >= MAX_SCAN_ENTRIES:
                    truncated = True
                    break
                if child["is_dir"] and depth < max_depth:
                    stack.append((
                        os.path.join(current_dir, child["name"]),
                        child["path"],
                        depth + 1,
                    ))
            if truncated:
                break
        entries.sort(key=lambda item: str(item.get("path") or "").lower())

    total = len(entries)
    page = entries[offset:offset + limit]
    next_offset = offset + len(page)
    return {
        "path": webpath,
        "recursive": bool(recursive),
        "offset": offset,
        "limit": limit,
        "entries": page,
        "total": total,
        "next_offset": next_offset if next_offset < total else None,
        "truncated": truncated,
    }


def stat_entry(principal: Principal, path: str) -> dict:
    _require_perm(principal, "list", "read")
    webpath, full = _resolve(principal, path)
    if not os.path.exists(full):
        raise HTTPException(status_code=404, detail="Not Found")
    try:
        info = os.stat(full)
    except OSError:
        raise HTTPException(status_code=404, detail="Not Found")
    is_dir = os.path.isdir(full)
    name = os.path.basename(full) if webpath != "/" else "主目录"
    payload = _entry_payload(full, webpath, name, info, is_dir)
    payload["root"] = _root_of_path(principal.username, webpath)
    req = _VfsRequest(principal.username)
    effective: dict[str, bool] = {}
    for perm in PERMISSIONS:
        allowed = principal.permissions is None or perm in principal.permissions
        if allowed and perm in ("upload", "delete"):
            if WebdavService.path_is_readonly(req, webpath):
                allowed = False
            elif not WebdavService.path_has_limit(req, webpath, perm):
                allowed = False
        effective[perm] = bool(allowed)
    payload["permissions"] = effective
    return payload


def file_response(principal: Principal, path: str, method: str = "GET", download: bool = False) -> Response:
    _require_perm(principal, "read")
    webpath, full = _resolve(principal, path)
    if not os.path.isfile(full):
        raise HTTPException(status_code=404, detail="Not Found")
    try:
        info = os.stat(full)
    except OSError:
        raise HTTPException(status_code=404, detail="Not Found")
    media_type = _content_type(os.path.basename(full)) or "application/octet-stream"
    headers = {
        "Accept-Ranges": "bytes",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "private, max-age=3600",
    }
    if str(method).upper() == "HEAD":
        headers.update({
            "Content-Type": media_type,
            "Content-Length": str(info.st_size),
            "Last-Modified": time.strftime(
                "%a, %d %b %Y %H:%M:%S GMT", time.gmtime(info.st_mtime)
            ),
        })
        return Response(status_code=200, headers=headers)
    return FileResponse(
        full,
        media_type=media_type,
        headers=headers,
        filename=os.path.basename(full),
        content_disposition_type="attachment" if download else "inline",
    )


async def thumb_response(
    principal: Principal,
    path: str,
    method: str = "GET",
    size: Any = 320,
    if_none_match: str | None = None,
) -> Response:
    _require_perm(principal, "thumb")
    webpath, full = _resolve(principal, path)
    if not os.path.exists(full):
        raise HTTPException(status_code=404, detail="Not Found")
    try:
        size_value = int(size)
    except (TypeError, ValueError):
        size_value = 320
    size_value = max(64, min(size_value, 1024))
    etag = thumb_etag(full, size_value)
    cache_control = "private, max-age=86400"
    if if_none_match and if_none_match == etag:
        return Response(status_code=304, headers={"ETag": etag, "Cache-Control": cache_control})
    media_type = _content_type(os.path.basename(full)) or None
    try:
        response = await asyncio.to_thread(ResponseThumb, full, size_value, media_type, False)
    except HTTPException as error:
        status = error.status_code if error.status_code in (403, 404) else 404
        raise HTTPException(status_code=status, detail="缩略图不可用")
    except Exception:
        raise HTTPException(status_code=404, detail="缩略图不可用")
    response.headers["ETag"] = etag
    response.headers["Cache-Control"] = cache_control
    if str(method).upper() == "HEAD":
        return Response(status_code=response.status_code, headers=dict(response.headers))
    return response


def _ensure_write_allowed(principal: Principal, req: _VfsRequest, webpath: str, capability: str) -> None:
    _require_perm(principal, capability)
    if WebdavService.path_is_readonly(req, webpath):
        raise HTTPException(status_code=405, detail="该目录为只读")
    if not WebdavService.path_has_limit(req, webpath, capability):
        raise HTTPException(status_code=405, detail="该目录不允许此操作")


def mkdir(principal: Principal, path: str, parents: bool = False) -> dict:
    _require_perm(principal, "upload")
    webpath, full = _resolve(principal, path)
    req = _VfsRequest(principal.username)
    _ensure_write_allowed(principal, req, webpath, "upload")
    if _is_root_path(principal.username, webpath):
        raise HTTPException(status_code=409, detail="目录已存在")
    if os.path.exists(full):
        raise HTTPException(status_code=409, detail="目录已存在")
    parent = os.path.dirname(full)
    if not parents and not os.path.isdir(parent):
        raise HTTPException(status_code=404, detail="父目录不存在")
    try:
        os.makedirs(full, exist_ok=bool(parents))
    except FileExistsError:
        raise HTTPException(status_code=409, detail="目录已存在")
    except OSError:
        raise HTTPException(status_code=500, detail="创建目录失败")
    WebdavService.invalidate_size_cache()
    return {"path": webpath, "is_dir": True}


async def upload_file(principal: Principal, path: str, request: Any) -> tuple[dict, int]:
    _require_perm(principal, "upload")
    webpath, full = _resolve(principal, path)
    req = _VfsRequest(principal.username)
    _ensure_write_allowed(principal, req, webpath, "upload")
    if _is_root_path(principal.username, webpath):
        raise HTTPException(status_code=405, detail="不能覆盖根目录")
    if os.path.isdir(full):
        raise HTTPException(status_code=409, detail="目标是一个目录")
    parent = os.path.dirname(full)
    if not os.path.isdir(parent):
        raise HTTPException(status_code=404, detail="父目录不存在")
    existed = os.path.isfile(full)
    existing_size = os.path.getsize(full) if existed else 0
    content_length = None
    raw_length = request.headers.get("content-length") if hasattr(request, "headers") else None
    if raw_length is not None:
        try:
            content_length = max(0, int(raw_length))
        except (TypeError, ValueError):
            content_length = None
    if content_length is not None:
        await WebdavService.check_write_capacity(req, webpath, full, content_length, existing_size)
    else:
        await WebdavService.check_write_capacity(req, webpath, full, 0, 0)

    fd, temp_path = tempfile.mkstemp(prefix=".vfs-upload-", suffix=".tmp", dir=parent)
    written = 0
    next_check = DISK_CHECK_STEP
    try:
        try:
            with os.fdopen(fd, "wb") as handle:
                async for chunk in request.stream():
                    if not chunk:
                        continue
                    written += len(chunk)
                    if written >= next_check:
                        await WebdavService.check_write_capacity(
                            req, webpath, full, written, existing_size
                        )
                        next_check += DISK_CHECK_STEP
                    handle.write(chunk)
        except HTTPException:
            raise
        except Exception:
            raise HTTPException(status_code=500, detail="保存文件失败")
        if content_length is not None and written != content_length:
            raise HTTPException(status_code=400, detail="请求体长度与 Content-Length 不一致")
        await WebdavService.check_write_capacity(req, webpath, full, written, existing_size)
        os.replace(temp_path, full)
    except HTTPException:
        try:
            if os.path.exists(temp_path):
                os.remove(temp_path)
        except OSError:
            pass
        raise
    except Exception:
        try:
            if os.path.exists(temp_path):
                os.remove(temp_path)
        except OSError:
            pass
        raise HTTPException(status_code=500, detail="保存文件失败")

    try:
        remove_cache(full)
    except Exception:
        pass
    WebdavService.invalidate_size_cache()
    try:
        info = os.stat(full)
    except OSError:
        raise HTTPException(status_code=500, detail="保存文件失败")
    return {
        "path": webpath,
        "size": int(info.st_size),
        "mtime": int(info.st_mtime),
    }, (200 if existed else 201)


def delete_path(principal: Principal, path: str, recursive: bool = False) -> dict:
    _require_perm(principal, "delete")
    webpath, full = _resolve(principal, path)
    req = _VfsRequest(principal.username)
    if _is_root_path(principal.username, webpath):
        raise HTTPException(status_code=405, detail="不能删除根目录或虚拟目录挂载点")
    _ensure_write_allowed(principal, req, webpath, "delete")
    if not os.path.exists(full):
        raise HTTPException(status_code=404, detail="Not Found")
    is_dir = os.path.isdir(full)
    size = None
    if not is_dir:
        try:
            size = os.path.getsize(full)
        except OSError:
            size = None
    try:
        if is_dir:
            try:
                empty = not any(True for _ in os.scandir(full))
            except OSError:
                empty = False
            if not empty and not recursive:
                raise HTTPException(status_code=409, detail="目录非空，需 recursive=1")
            shutil.rmtree(full)
        else:
            os.remove(full)
    except HTTPException:
        raise
    except OSError:
        raise HTTPException(status_code=500, detail="删除失败")
    try:
        remove_cache(full)
    except Exception:
        pass
    WebdavService.invalidate_size_cache()
    return {"deleted": webpath, "is_dir": is_dir, "size": size}


def _within(base: str, target: str) -> bool:
    base_norm = os.path.normcase(os.path.abspath(base))
    target_norm = os.path.normcase(os.path.abspath(target))
    prefix = base_norm if base_norm.endswith(os.sep) else base_norm + os.sep
    return target_norm == base_norm or target_norm.startswith(prefix)


async def move_path(
    principal: Principal,
    source_path: str,
    destination_path: str,
    overwrite: bool = True,
) -> dict:
    _require_perm(principal, "delete")
    _require_perm(principal, "upload")
    src_web, src_full = _resolve(principal, source_path)
    dst_web, dst_full = _resolve(principal, destination_path)
    req = _VfsRequest(principal.username)
    if _is_root_path(principal.username, src_web) or _is_root_path(principal.username, dst_web):
        raise HTTPException(status_code=405, detail="不能移动根目录或虚拟目录挂载点")
    _ensure_write_allowed(principal, req, src_web, "delete")
    _ensure_write_allowed(principal, req, dst_web, "upload")
    if not os.path.exists(src_full):
        raise HTTPException(status_code=404, detail="源路径不存在")
    if os.path.normcase(os.path.abspath(src_full)) == os.path.normcase(os.path.abspath(dst_full)):
        return {"from": src_web, "to": dst_web, "is_dir": os.path.isdir(src_full), "overwritten": False}
    dest_existed = os.path.exists(dst_full)
    if dest_existed and not overwrite:
        raise HTTPException(status_code=409, detail="目标已存在")
    src_is_dir = os.path.isdir(src_full)
    if src_is_dir:
        if _within(src_full, dst_full) or _within(os.path.realpath(src_full), os.path.realpath(dst_full)):
            raise HTTPException(status_code=409, detail="不能把目录移动到自身或其子目录")
    parent = os.path.dirname(dst_full)
    if not os.path.isdir(parent):
        raise HTTPException(status_code=404, detail="目标父目录不存在")

    src_drive = os.path.splitdrive(os.path.abspath(src_full))[0].lower()
    dst_drive = os.path.splitdrive(os.path.abspath(dst_full))[0].lower()
    if src_drive != dst_drive:
        src_size = await asyncio.to_thread(WebdavService._path_size, src_full)
        replacing = os.path.getsize(dst_full) if os.path.isfile(dst_full) else 0
        await WebdavService.check_write_capacity(req, dst_web, dst_full, src_size, replacing)

    try:
        if os.path.exists(dst_full):
            if os.path.isdir(dst_full):
                shutil.rmtree(dst_full)
            else:
                os.remove(dst_full)
        shutil.move(src_full, dst_full)
    except OSError:
        raise HTTPException(status_code=500, detail="移动失败")
    try:
        remove_cache(src_full)
        remove_cache(dst_full)
    except Exception:
        pass
    WebdavService.invalidate_size_cache()
    return {"from": src_web, "to": dst_web, "is_dir": src_is_dir, "overwritten": dest_existed}
