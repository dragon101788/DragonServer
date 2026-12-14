"""作用域访问令牌（dvfs_），用于外围服务只读/受限访问虚拟目录。

令牌只保存 SHA-256 哈希与元数据，存放于 account/<username>/vfs_tokens.json，
位于用户 WebDAV 主目录之外，不会通过 WebDAV/VFS 接口暴露。
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import threading
import time
from typing import Any, Iterable

from fastapi import HTTPException

import src.account as account

TOKEN_PREFIX = "dvfs"
ALLOWED_PERMISSIONS = ("list", "read", "thumb", "upload", "delete")
DEFAULT_PERMISSIONS = ("list", "read", "thumb")

_LOCK = threading.RLock()


def normalize_root_ref(value: Any) -> str:
    text = str(value or "").replace("\\", "/").strip()
    parts = [part for part in text.split("/") if part]
    if not parts:
        return "/"
    return "/" + "/".join(parts)


def _b64u_encode(text: str) -> str:
    return base64.urlsafe_b64encode(text.encode("utf-8")).decode("ascii").rstrip("=")


def _b64u_decode(text: str) -> str:
    padding = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode(text + padding).decode("utf-8")


def _safe_username(username: str) -> str:
    try:
        return account.validate_username(str(username or ""))
    except ValueError:
        raise HTTPException(status_code=400, detail="用户名包含非法字符")


def _tokens_path(username: str) -> str:
    name = _safe_username(username)
    return os.path.join(account.ACCOUNT_DIR, name, "vfs_tokens.json")


def _load_tokens(username: str) -> list[dict]:
    path = _tokens_path(username)
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return []
    tokens = data.get("tokens") if isinstance(data, dict) else data
    if not isinstance(tokens, list):
        return []
    return [item for item in tokens if isinstance(item, dict)]


def _save_tokens(username: str, tokens: list[dict]) -> None:
    path = _tokens_path(username)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    temp = f"{path}.{os.getpid()}.{threading.get_ident()}.tmp"
    with open(temp, "w", encoding="utf-8") as handle:
        json.dump({"tokens": tokens}, handle, ensure_ascii=False, indent=2)
    os.replace(temp, path)


def _public_meta(record: dict) -> dict:
    return {
        "id": record.get("id") or "",
        "name": record.get("name") or "",
        "roots": list(record.get("roots") or []),
        "permissions": list(record.get("permissions") or []),
        "created_at": int(record.get("created_at") or 0),
        "expires_at": int(record.get("expires_at") or 0),
    }


def _normalize_permissions(value: Any) -> list[str]:
    if value is None:
        return list(DEFAULT_PERMISSIONS)
    if not isinstance(value, (list, tuple)):
        raise HTTPException(status_code=400, detail="permissions 必须是数组")
    result: list[str] = []
    for item in value:
        text = str(item or "").strip().lower()
        if text not in ALLOWED_PERMISSIONS:
            raise HTTPException(status_code=400, detail=f"不支持的权限: {item}")
        if text not in result:
            result.append(text)
    if not result:
        raise HTTPException(status_code=400, detail="permissions 不能为空")
    return result


def create_token(
    username: str,
    name: str = "",
    roots: Iterable[str] | None = None,
    permissions: Iterable[str] | None = None,
    expires_days: Any = 365,
    accessible_roots: Iterable[str] | None = None,
) -> dict:
    username = _safe_username(username)
    user_dir = os.path.join(account.ACCOUNT_DIR, username)
    if not os.path.isdir(user_dir):
        raise HTTPException(status_code=404, detail="用户不存在")

    label = str(name or "").strip()
    if len(label) > 80:
        raise HTTPException(status_code=400, detail="令牌名称过长")

    if roots is None or not isinstance(roots, (list, tuple)):
        raise HTTPException(status_code=400, detail="roots 必须是非空数组")
    canonical_roots: list[str] = []
    for item in roots:
        ref = normalize_root_ref(item)
        if ref not in canonical_roots:
            canonical_roots.append(ref)
    if not canonical_roots:
        raise HTTPException(status_code=400, detail="必须至少指定一个允许的根")
    if accessible_roots is not None:
        available = {normalize_root_ref(item) for item in accessible_roots}
        for ref in canonical_roots:
            if ref not in available:
                raise HTTPException(status_code=400, detail=f"根目录不存在或不可访问: {ref}")

    perms = _normalize_permissions(permissions)

    if expires_days is None:
        expires_days = 365
    try:
        days = float(expires_days)
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="expires_days 必须是数字")
    if days < 0:
        raise HTTPException(status_code=400, detail="expires_days 不能为负数")

    now = int(time.time())
    expires_at = int(now + days * 86400) if days > 0 else 0
    token_id = secrets.token_hex(8)
    secret = secrets.token_urlsafe(32)
    token = f"{TOKEN_PREFIX}.{_b64u_encode(username)}.{token_id}.{secret}"
    record = {
        "id": token_id,
        "name": label,
        "hash": hashlib.sha256(token.encode("utf-8")).hexdigest(),
        "roots": canonical_roots,
        "permissions": perms,
        "created_at": now,
        "expires_at": expires_at,
    }
    with _LOCK:
        tokens = _load_tokens(username)
        tokens.append(record)
        _save_tokens(username, tokens)
    return {"token": token, "meta": _public_meta(record)}


def list_tokens(username: str) -> list[dict]:
    username = _safe_username(username)
    with _LOCK:
        tokens = _load_tokens(username)
    result = [_public_meta(item) for item in tokens]
    result.sort(key=lambda item: item.get("created_at", 0), reverse=True)
    return result


def revoke_token(username: str, token_id: str) -> bool:
    username = _safe_username(username)
    target = str(token_id or "").strip()
    if not target:
        return False
    with _LOCK:
        tokens = _load_tokens(username)
        kept = [item for item in tokens if str(item.get("id") or "") != target]
        if len(kept) == len(tokens):
            return False
        _save_tokens(username, kept)
    return True


def authenticate(token: str) -> dict | None:
    """校验 dvfs_ 作用域令牌，成功返回身份与权限信息，失败返回 None。"""
    raw = str(token or "").strip()
    parts = raw.split(".")
    if len(parts) != 4 or parts[0] != TOKEN_PREFIX:
        return None
    try:
        username = account.validate_username(_b64u_decode(parts[1]))
    except Exception:
        return None
    token_id = parts[2]
    if not token_id:
        return None
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()
    with _LOCK:
        tokens = _load_tokens(username)
    for record in tokens:
        if str(record.get("id") or "") != token_id:
            continue
        stored_hash = str(record.get("hash") or "")
        if not hmac.compare_digest(stored_hash, digest):
            continue
        expires_at = int(record.get("expires_at") or 0)
        if expires_at > 0 and time.time() > expires_at:
            return None
        return {
            "id": token_id,
            "username": username,
            "name": str(record.get("name") or ""),
            "roots": list(record.get("roots") or []),
            "permissions": list(record.get("permissions") or []),
        }
    return None
