"""分享范围与权限校验。

所有公开请求都从分享记录取出所有者与根路径，客户端只能给出根目录内的
相对路径。解析后同时做三层检查：
1. 所有者账号仍存在，分享未停用、未过期、链接版本一致；
2. 根路径当前仍可解析，且类型与创建时一致；
3. 目标真实路径仍在根的真实路径内，路径上没有任何符号链接/目录联接。
"""

from __future__ import annotations

import os
import re
import stat
import time
from dataclasses import dataclass

from fastapi import HTTPException

import src.account as account
import src.vfs_service as vfs_service
import src.webdav.WebdavService as WebdavService
from src.sharing import store, tokens

_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")


class ShareError(Exception):
    def __init__(self, code: str, message: str, status_code: int):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


def invalid_share() -> ShareError:
    return ShareError("invalid", "链接无效或已失效", 404)


def expired_share() -> ShareError:
    return ShareError("expired", "分享已过期", 410)


def not_found() -> ShareError:
    return ShareError("not_found", "文件不存在", 404)


def forbidden(message: str = "当前分享不允许此操作") -> ShareError:
    return ShareError("forbidden", message, 403)


@dataclass
class ShareContext:
    record: dict
    owner: str
    root_web: str
    root_full: str
    kind: str

    @property
    def share_id(self) -> str:
        return str(self.record["id"])

    @property
    def allow_preview(self) -> bool:
        return bool(self.record.get("allow_preview"))

    @property
    def allow_download(self) -> bool:
        return bool(self.record.get("allow_download"))

    @property
    def allow_bundle(self) -> bool:
        return bool(self.record.get("allow_bundle"))

    @property
    def title(self) -> str:
        return str(self.record.get("title") or "")

    @property
    def view_mode(self) -> str:
        return normalize_view_mode(self.record.get("view_mode"), self.kind)


@dataclass
class ResolvedPath:
    rel: str
    webpath: str
    full: str
    name: str
    is_dir: bool
    is_file: bool


def _within(base: str, target: str) -> bool:
    base_norm = os.path.normcase(os.path.abspath(base))
    target_norm = os.path.normcase(os.path.abspath(target))
    prefix = base_norm if base_norm.endswith(os.sep) else base_norm + os.sep
    return target_norm == base_norm or target_norm.startswith(prefix)


def _is_reparse(path: str) -> bool:
    return vfs_service._is_reparse_point(path)


def owner_active(owner: str) -> bool:
    try:
        name = account.validate_username(str(owner or ""))
    except (ValueError, HTTPException):
        return False
    return name == owner and os.path.isdir(os.path.join(account.ACCOUNT_DIR, name))


def normalize_relative(value: object) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise HTTPException(status_code=400, detail="非法路径")
    if len(value) > 4096 or _CONTROL_RE.search(value) or "\\" in value:
        raise HTTPException(status_code=400, detail="非法路径")
    if value in ("", "/"):
        return ""
    if value.startswith("/") or value.endswith("/"):
        raise HTTPException(status_code=400, detail="非法路径")
    parts = value.split("/")
    if len(parts) > 64:
        raise HTTPException(status_code=400, detail="路径层级过深")
    for part in parts:
        if not part or part in (".", "..") or ":" in part:
            raise HTTPException(status_code=400, detail="非法路径")
        if part != part.rstrip(" ."):
            raise HTTPException(status_code=400, detail="非法路径")
        if part.startswith("."):
            raise HTTPException(status_code=404, detail="文件不存在")
        if not vfs_service._visible_name(part, False):
            raise HTTPException(status_code=404, detail="文件不存在")
    return "/".join(parts)


def _owner_full_path(owner: str, webpath: str) -> str:
    if not owner_active(owner):
        raise invalid_share()
    try:
        return WebdavService.get_full_path_for_user(owner, webpath)
    except HTTPException as exc:
        raise ShareError("invalid", "链接无效或已失效", exc.status_code if exc.status_code in (404, 403) else 404)
    except Exception:
        raise invalid_share()


def validate_target(owner: str, raw_path: object) -> tuple[str, str, str]:
    """校验创建分享时选择的目标，返回 (规范化虚拟路径, 主机路径, kind)。"""
    if not owner_active(owner):
        raise HTTPException(status_code=401, detail="账号不存在")
    webpath = vfs_service.normalize_webpath(raw_path)
    if webpath != "/" and webpath.endswith("/"):
        webpath = webpath.rstrip("/")
    try:
        full = WebdavService.get_full_path_for_user(owner, webpath)
    except HTTPException:
        raise
    if not os.path.lexists(full):
        raise HTTPException(status_code=404, detail="文件不存在")
    if _is_reparse(full):
        raise HTTPException(status_code=400, detail="不能分享快捷方式或目录联接")
    try:
        info = os.stat(full, follow_symlinks=False)
    except OSError:
        raise HTTPException(status_code=404, detail="文件不存在")
    if stat.S_ISDIR(info.st_mode):
        kind = "dir"
    elif stat.S_ISREG(info.st_mode):
        kind = "file"
    else:
        raise HTTPException(status_code=400, detail="不支持分享该类型的文件")
    return webpath, full, kind


def _check_reparse_chain(root_full: str, target_full: str) -> None:
    if _is_reparse(root_full):
        raise invalid_share()
    try:
        relative = os.path.relpath(target_full, root_full)
    except ValueError:
        raise invalid_share()
    if relative == ".":
        return
    if relative.startswith("..") or os.path.isabs(relative):
        raise invalid_share()
    current = root_full
    for part in relative.split(os.sep):
        if part in ("", "."):
            continue
        current = os.path.join(current, part)
        if os.path.lexists(current) and _is_reparse(current):
            raise invalid_share()


def _resolve_root(record: dict) -> tuple[str, str, str]:
    owner = str(record.get("owner") or "")
    root_web = str(record.get("root_path") or "")
    kind = str(record.get("kind") or "")
    if not owner_active(owner) or kind not in ("file", "dir"):
        raise invalid_share()
    root_full = _owner_full_path(owner, root_web)
    stored_root = str(record.get("root_host") or "")
    if stored_root and os.path.normcase(os.path.abspath(root_full)) != stored_root:
        # 虚拟目录或主目录改挂到了别的磁盘目录，旧分享不能跟着指向新内容。
        raise invalid_share()
    if not os.path.lexists(root_full) or _is_reparse(root_full):
        raise invalid_share()
    try:
        info = os.stat(root_full, follow_symlinks=False)
    except OSError:
        raise invalid_share()
    if kind == "dir" and not stat.S_ISDIR(info.st_mode):
        raise invalid_share()
    if kind == "file" and not stat.S_ISREG(info.st_mode):
        raise invalid_share()
    return owner, root_full, root_web


def _validate_record(record: dict | None, version: int | None = None) -> ShareContext:
    if not record:
        raise invalid_share()
    if not record.get("enabled"):
        raise invalid_share()
    expires_at = record.get("expires_at")
    if expires_at is not None and int(time.time()) >= int(expires_at):
        raise expired_share()
    if version is not None and int(version) != int(record.get("link_version") or 0):
        raise invalid_share()
    owner, root_full, root_web = _resolve_root(record)
    return ShareContext(
        record=record,
        owner=owner,
        root_web=root_web,
        root_full=root_full,
        kind=str(record["kind"]),
    )


def load_by_token(token: str) -> ShareContext:
    link_id = tokens.parse_link_token(token)
    if not link_id:
        raise invalid_share()
    record = store.get_by_link_id(link_id)
    if not record:
        raise invalid_share()
    if not tokens.verify_link_token(token, str(record["link_id"]), int(record["link_version"])):
        raise invalid_share()
    return _validate_record(record)


def load_for_session(share_id: str, version: int) -> ShareContext:
    record = store.get_share(share_id)
    return _validate_record(record, version=version)


def resolve_path(ctx: ShareContext, rel_value: object, must_exist: bool = True) -> ResolvedPath:
    rel = normalize_relative(rel_value)
    if rel and ctx.kind == "file":
        raise not_found()
    if not rel:
        target_web = ctx.root_web
        target_full = ctx.root_full
        name = "共享文件" if ctx.root_web == "/" else (os.path.basename(ctx.root_full.rstrip("\\/")) or "共享文件")
    else:
        if ctx.root_web == "/":
            target_web = "/" + rel
        else:
            target_web = ctx.root_web.rstrip("/") + "/" + rel
        target_full = _owner_full_path(ctx.owner, target_web)
        root_real = os.path.realpath(ctx.root_full)
        target_real = os.path.realpath(target_full)
        if not _within(root_real, target_real):
            raise not_found()
        _check_reparse_chain(ctx.root_full, target_full)
        name = rel.rsplit("/", 1)[-1]
    exists = os.path.lexists(target_full)
    if not exists:
        if must_exist:
            raise not_found()
        return ResolvedPath(rel=rel, webpath=target_web, full=target_full, name=name, is_dir=False, is_file=False)
    if _is_reparse(target_full):
        raise not_found()
    try:
        info = os.stat(target_full, follow_symlinks=False)
    except OSError:
        raise not_found()
    is_dir = stat.S_ISDIR(info.st_mode)
    is_file = stat.S_ISREG(info.st_mode)
    if not is_dir and not is_file:
        raise not_found()
    if not rel:
        if ctx.kind == "dir" and not is_dir:
            raise invalid_share()
        if ctx.kind == "file" and not is_file:
            raise invalid_share()
    return ResolvedPath(
        rel=rel,
        webpath=target_web,
        full=target_full,
        name=name,
        is_dir=is_dir,
        is_file=is_file,
    )


def share_status(record: dict) -> str:
    if not record.get("enabled"):
        return "disabled"
    expires_at = record.get("expires_at")
    if expires_at is not None and int(time.time()) >= int(expires_at):
        return "expired"
    try:
        _resolve_root(record)
    except Exception:
        return "missing"
    return "active"


VIEW_MODES = ("photos", "grid", "list", "theater")


def normalize_view_mode(value: object, kind: str) -> str:
    """目录分享的展示视图；文件分享固定为 list。"""
    if kind != "dir":
        return "list"
    text = str(value or "").strip().lower()
    return text if text in VIEW_MODES else "list"
