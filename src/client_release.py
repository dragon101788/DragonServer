"""客户端本体发布清单与下载接口。

扫描项目根目录 ``release/`` 下的安装包（桌面 zip / Android APK），
向客户端提供最新版本信息与受白名单限制的文件下载，无需登录：
``/client_release/latest.json`` 与 ``/client_release/<文件名>``。

构建脚本会在发布时写入 ``release/client-release.json`` 提供
``versionCode`` / ``sha256`` 等元数据；缺失或与文件不一致时自动回退到
按文件名解析版本并现场计算摘要。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import threading
import time
from typing import Any, Dict, Optional, Tuple

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse, JSONResponse

router = APIRouter(prefix="/client_release", tags=["client_release"])

_ROOT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
_RELEASE_DIR = os.environ.get("DRAGON_RELEASE_DIR") or os.path.join(_ROOT_DIR, "release")
_META_FILE = "client-release.json"

_PATTERNS = {
    "android": re.compile(r"^DragonFiles-(\d+(?:\.\d+)*)-debug\.apk$"),
    "desktop": re.compile(r"^DragonClient-(\d+(?:\.\d+)*)-win-x64\.zip$"),
}

_HASH_CACHE: Dict[Tuple[str, int, int], str] = {}
_HASH_LOCK = threading.Lock()


def _release_dir() -> str:
    return _RELEASE_DIR


def _version_key(version: str) -> Tuple[int, ...]:
    parts = [int(part) for part in str(version).split(".") if part.isdigit()]
    while len(parts) > 1 and parts[-1] == 0:
        parts.pop()
    return tuple(parts)


def _compare_version(a: str, b: str) -> int:
    left = list(_version_key(a))
    right = list(_version_key(b))
    length = max(len(left), len(right))
    left.extend([0] * (length - len(left)))
    right.extend([0] * (length - len(right)))
    if left > right:
        return 1
    if left < right:
        return -1
    return 0


def _sha256(path: str) -> str:
    try:
        stat = os.stat(path)
    except OSError:
        return ""
    key = (os.path.abspath(path), int(stat.st_size), int(stat.st_mtime_ns))
    with _HASH_LOCK:
        cached = _HASH_CACHE.get(key)
    if cached:
        return cached
    digest = hashlib.sha256()
    try:
        with open(path, "rb") as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(chunk)
    except OSError:
        return ""
    value = digest.hexdigest()
    with _HASH_LOCK:
        # 只保留当前文件的最新缓存，避免文件更新后缓存无限增长。
        for old in [k for k in _HASH_CACHE if k[0] == key[0]]:
            _HASH_CACHE.pop(old, None)
        _HASH_CACHE[key] = value
    return value


def _read_meta(release_dir: str) -> Dict[str, Any]:
    path = os.path.join(release_dir, _META_FILE)
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _platform_entry(release_dir: str, platform: str, meta: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    pattern = _PATTERNS[platform]
    try:
        names = os.listdir(release_dir)
    except OSError:
        return None

    best_name = ""
    best_version = ""
    for name in names:
        if not os.path.isfile(os.path.join(release_dir, name)):
            continue
        match = pattern.match(name)
        if not match:
            continue
        version = match.group(1)
        if not best_version or _compare_version(version, best_version) > 0:
            best_version = version
            best_name = name
    if not best_name:
        return None

    path = os.path.join(release_dir, best_name)
    try:
        stat = os.stat(path)
        size = int(stat.st_size)
        mtime = int(stat.st_mtime)
    except OSError:
        return None

    entry: Dict[str, Any] = {
        "version": best_version,
        "file": best_name,
        "url": f"/client_release/{best_name}",
        "size": size,
        "sha256": _sha256(path),
        "builtAt": mtime,
    }

    meta_entry = meta.get(platform)
    if isinstance(meta_entry, dict) and meta_entry.get("file") == best_name:
        if isinstance(meta_entry.get("versionCode"), int):
            entry["versionCode"] = meta_entry["versionCode"]
        if isinstance(meta_entry.get("builtAt"), (int, float)):
            entry["builtAt"] = int(meta_entry["builtAt"])
        # 元数据里的摘要只在文件大小一致时采信，避免文件被替换后沿用旧 hash。
        if (
            isinstance(meta_entry.get("sha256"), str)
            and len(meta_entry["sha256"]) == 64
            and meta_entry.get("size") == size
        ):
            entry["sha256"] = meta_entry["sha256"]
        if isinstance(meta_entry.get("version"), str) and meta_entry["version"]:
            entry["version"] = meta_entry["version"]
        notes = _normalize_notes(meta_entry.get("notes"))
        if notes:
            entry["notes"] = notes
    return entry


def _normalize_notes(value: Any) -> list:
    if isinstance(value, str):
        items = value.splitlines()
    elif isinstance(value, (list, tuple)):
        items = value
    else:
        return []
    notes = []
    for item in items:
        text = re.sub(r"^\s*(?:[-*+]|\d+[.)])\s*", "", str(item or "")).strip()
        if text:
            notes.append(text)
        if len(notes) >= 20:
            break
    return notes


@router.get("/latest.json")
async def latest_release():
    release_dir = _release_dir()
    meta = _read_meta(release_dir) if os.path.isdir(release_dir) else {}
    payload = {
        "android": _platform_entry(release_dir, "android", meta),
        "desktop": _platform_entry(release_dir, "desktop", meta),
        "generatedAt": int(time.time() * 1000),
    }
    return JSONResponse(payload, headers={"Cache-Control": "no-store"})


def _allowed_file(name: str) -> bool:
    if not name or name != os.path.basename(name) or "/" in name or "\\" in name:
        return False
    if name in (".", "..") or ".." in name:
        return False
    return any(pattern.match(name) for pattern in _PATTERNS.values())


@router.get("/{filename}")
async def download_release(filename: str):
    if not _allowed_file(filename):
        raise HTTPException(status_code=404, detail="File not found")
    release_dir = _release_dir()
    path = os.path.join(release_dir, filename)
    if not os.path.isfile(path) or os.path.commonpath([os.path.abspath(path), os.path.abspath(release_dir)]) != os.path.abspath(release_dir):
        raise HTTPException(status_code=404, detail="File not found")
    media_type = (
        "application/vnd.android.package-archive"
        if filename.endswith(".apk")
        else "application/zip"
    )
    return FileResponse(
        path,
        media_type=media_type,
        filename=filename,
        headers={"Cache-Control": "no-cache"},
    )
