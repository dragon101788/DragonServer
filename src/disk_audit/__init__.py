"""磁盘操作日志：请求线程只入队，后台批量写 SQLite。

对外主要接口：
- record_disk_event(...)   记录一次磁盘操作（增删改移、上传、压缩解压等）
- record_download(...)     记录下载/读取（低级别，10 分钟窗口内合并）
- start_writer()/stop_writer()  在 8800 进程生命周期中启停写入线程
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
from collections import OrderedDict

from .config import (
    LEVELS,
    downloads_enabled,
    get_retention_days,
    load_config,
    update_config,
)
from .store import AuditWriter, DiskAuditStore, default_db_path

ACTIONS = (
    "delete", "move", "copy", "upload", "mkdir",
    "compress", "extract", "edit", "download",
)

DOWNLOAD_WINDOW_SECONDS = 600
_DOWNLOAD_CACHE_MAX = 4096
_download_lock = threading.Lock()
_download_seen: "OrderedDict[tuple, float]" = OrderedDict()

_writer_lock = threading.Lock()
_store: DiskAuditStore | None = None
_writer: AuditWriter | None = None

_SENSITIVE_KEY_RE = re.compile(
    r"(^|_)(password|passwd|pwd|token|secret|cookie|authorization|credential|access_key|secret_key)($|_)",
    re.I,
)


def _get_writer() -> AuditWriter:
    global _store, _writer
    writer = _writer
    if writer is not None:
        return writer
    with _writer_lock:
        if _writer is None:
            store = DiskAuditStore()
            try:
                store.ensure_schema()
            except Exception as exc:  # noqa: BLE001
                print(f"[disk-audit] 初始化数据库失败: {exc}")
            writer = AuditWriter(store, retention_provider=get_retention_days)
            writer.start()
            _store = store
            _writer = writer
    return _writer


def _get_store() -> DiskAuditStore:
    global _store
    if _store is not None:
        return _store
    with _writer_lock:
        if _store is None:
            _store = DiskAuditStore()
    return _store


def start_writer() -> None:
    _get_writer()


def stop_writer(timeout: float = 5.0) -> None:
    global _store, _writer
    with _writer_lock:
        writer = _writer
        _writer = None
        _store = None
    if writer is not None:
        writer.stop(timeout)


def get_audit_store() -> DiskAuditStore:
    return _get_store()


def _clean_text(value, limit: int, single_line: bool = False) -> str:
    if value is None:
        return ""
    text = str(value).replace("\x00", "")
    if single_line:
        text = " ".join(text.split())
    return text[:limit]


def _virtual_path(value) -> str:
    text = str(value or "").replace("\\", "/").strip()
    if not text:
        return "/"
    return text if text.startswith("/") else "/" + text


def _request_meta(request) -> tuple[str, str]:
    if request is None:
        return "", ""
    ip = ""
    try:
        client = getattr(request, "client", None)
        ip = str(getattr(client, "host", "") or "")
        headers = request.headers
        if ip in ("127.0.0.1", "::1", "localhost"):
            forwarded = headers.get("x-forwarded-for") or headers.get("x-real-ip") or ""
            if forwarded:
                ip = forwarded.split(",", 1)[0].strip() or ip
        user_agent = str(headers.get("user-agent") or "")
    except Exception:  # noqa: BLE001
        user_agent = ""
    return _clean_text(ip, 64), _clean_text(user_agent, 256, single_line=True)


def _sanitize_detail(detail) -> str:
    if not isinstance(detail, dict) or not detail:
        return "{}"

    def clean(value, depth: int = 0):
        if depth > 3:
            return _clean_text(value, 200, single_line=True)
        if isinstance(value, dict):
            result = {}
            for key, item in list(value.items())[:50]:
                name = str(key)[:64]
                if _SENSITIVE_KEY_RE.search(name):
                    continue
                result[name] = clean(item, depth + 1)
            return result
        if isinstance(value, (list, tuple)):
            return [clean(item, depth + 1) for item in list(value)[:100]]
        if isinstance(value, (int, float, bool)) or value is None:
            return value
        return _clean_text(value, 500)

    cleaned = clean(detail)
    try:
        text = json.dumps(cleaned, ensure_ascii=False, default=str)
    except (TypeError, ValueError):
        text = "{}"
    if len(text) > 4000:
        text = json.dumps({"truncated": True, "preview": text[:3800]}, ensure_ascii=False)
    return text


def resolve_level(action: str, overwritten: bool = False) -> str:
    action = str(action or "").strip().lower()
    if overwritten or action == "delete":
        return "critical"
    if action == "move":
        return "high"
    if action == "download":
        return "low"
    return "medium"


def record_disk_event(
    *,
    action: str,
    path,
    username: str | None = None,
    source: str = "",
    request=None,
    real_path=None,
    target_path=None,
    target_real_path=None,
    result: str = "ok",
    is_dir: bool = False,
    size=None,
    overwritten: bool = False,
    detail: dict | None = None,
    level: str | None = None,
    ts: int | None = None,
) -> bool:
    """把一次磁盘操作放入内存队列；任何异常都不能影响正常文件操作。"""
    try:
        action = str(action or "").strip().lower()
        if action not in ACTIONS:
            return False
        if username is None and request is not None:
            username = getattr(request, "username", None)
        username = _clean_text(username or "unknown", 128)
        result = "failed" if str(result).lower() == "failed" else "ok"
        overwritten_flag = bool(overwritten)
        if level not in LEVELS:
            level = resolve_level(action, overwritten_flag)
        ip, user_agent = _request_meta(request)
        extra = dict(detail or {})
        if target_real_path:
            extra["target_real_path"] = _clean_text(target_real_path, 2048)
        try:
            size_value = int(size) if size is not None else None
        except (TypeError, ValueError):
            size_value = None
        row = {
            "ts": int(ts if ts is not None else time.time()),
            "level": level,
            "action": action,
            "result": result,
            "username": username,
            "source": _clean_text(source or "unknown", 32),
            "ip": ip,
            "user_agent": user_agent,
            "path": _clean_text(_virtual_path(path), 2048),
            "real_path": _clean_text(real_path or "", 2048),
            "target_path": _clean_text(_virtual_path(target_path), 2048) if target_path else "",
            "is_dir": bool(is_dir),
            "size": size_value,
            "overwritten": overwritten_flag,
            "detail": _sanitize_detail(extra),
        }
        return _get_writer().put(row)
    except Exception as exc:  # noqa: BLE001
        print(f"[disk-audit] 记录日志失败: {exc}")
        return False


def _should_log_download(username: str, source: str, real_path: str, path: str, ip: str) -> bool:
    now = time.time()
    key = (username, source, os.path.normcase(real_path or path), ip)
    with _download_lock:
        previous = _download_seen.get(key)
        if previous is not None and now - previous < DOWNLOAD_WINDOW_SECONDS:
            _download_seen.move_to_end(key)
            return False
        _download_seen[key] = now
        _download_seen.move_to_end(key)
        while len(_download_seen) > _DOWNLOAD_CACHE_MAX:
            _download_seen.popitem(last=False)
    return True


def record_download(
    *,
    username: str | None = None,
    path,
    real_path,
    source: str = "webdav",
    request=None,
    size=None,
    is_dir: bool = False,
    detail: dict | None = None,
) -> bool:
    """记录下载/读取；同一用户+文件+来源+IP 在窗口内只记一次。"""
    try:
        if not downloads_enabled():
            return False
        actor = username or getattr(request, "username", None) or "unknown"
        ip, _ua = _request_meta(request)
        key_path = str(path or "")
        if not _should_log_download(str(actor), source, str(real_path or ""), key_path, ip):
            return False
        return record_disk_event(
            action="download",
            level="low",
            username=actor,
            source=source,
            request=request,
            path=path,
            real_path=real_path,
            is_dir=is_dir,
            size=size,
            detail=detail,
        )
    except Exception:  # noqa: BLE001
        return False


__all__ = [
    "ACTIONS",
    "AuditWriter",
    "DiskAuditStore",
    "LEVELS",
    "default_db_path",
    "downloads_enabled",
    "get_audit_store",
    "get_retention_days",
    "load_config",
    "record_disk_event",
    "record_download",
    "resolve_level",
    "start_writer",
    "stop_writer",
    "update_config",
]
