"""磁盘操作日志配置：config/disk_audit.py 的热读取与校验更新。"""

from __future__ import annotations

import copy
import os
import threading

import Resource
from src import config_io

LEVELS = ("critical", "high", "medium", "low")
DEFAULT_RETENTION = {
    "critical": 365,
    "high": 180,
    "medium": 90,
    "low": 30,
}
DEFAULT_RECORD_DOWNLOADS = True
MIN_RETENTION_DAYS = 1
MAX_RETENTION_DAYS = 3650

CONFIG_REL = "config/disk_audit.py"

_lock = threading.Lock()
_cache: dict = {"path": None, "mtime_ns": None, "size": None, "value": None}

_TEMPLATE = """# 这是 disk_audit.py 的配置文件
# 磁盘操作日志：按级别设置保留天数；record_downloads 控制是否记录下载/读取（低级别，10 分钟内合并）。
config = {
    "retention_days": {
        "critical": 365,
        "high": 180,
        "medium": 90,
        "low": 30,
    },
    "record_downloads": True,
}
"""


def default_config_path() -> str:
    return os.path.join(Resource.get_executable_path(), CONFIG_REL)


def _validate_retention(value) -> dict:
    result = dict(DEFAULT_RETENTION)
    if not isinstance(value, dict):
        return result
    for level in LEVELS:
        raw = value.get(level)
        if isinstance(raw, bool) or not isinstance(raw, (int, float)):
            continue
        days = int(raw)
        if MIN_RETENTION_DAYS <= days <= MAX_RETENTION_DAYS:
            result[level] = days
    return result


def _normalize(raw) -> dict:
    raw = raw if isinstance(raw, dict) else {}
    downloads = raw.get("record_downloads", DEFAULT_RECORD_DOWNLOADS)
    if not isinstance(downloads, bool):
        downloads = DEFAULT_RECORD_DOWNLOADS
    return {
        "retention_days": _validate_retention(raw.get("retention_days")),
        "record_downloads": downloads,
    }


def _ensure_file(path: str) -> None:
    if os.path.exists(path):
        return
    directory = os.path.dirname(os.path.abspath(path))
    os.makedirs(directory, exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="") as handle:
        handle.write(_TEMPLATE)


def load_config(path: str | None = None) -> dict:
    """按 mtime 缓存读取配置；文件损坏时回退默认值，不影响业务。"""
    path = path or default_config_path()
    try:
        _ensure_file(path)
        info = os.stat(path)
    except OSError:
        return _normalize({})
    with _lock:
        if (
            _cache["path"] == path
            and _cache["mtime_ns"] == info.st_mtime_ns
            and _cache["size"] == info.st_size
            and _cache["value"] is not None
        ):
            return copy.deepcopy(_cache["value"])
    try:
        raw = config_io.load_config_dict(path)
    except Exception:  # noqa: BLE001 - 配置损坏不能让文件操作失败
        raw = {}
    value = _normalize(raw)
    with _lock:
        _cache.update(
            {"path": path, "mtime_ns": info.st_mtime_ns, "size": info.st_size, "value": value}
        )
    return copy.deepcopy(value)


def get_retention_days() -> dict:
    return load_config()["retention_days"]


def downloads_enabled() -> bool:
    return bool(load_config()["record_downloads"])


def _validate_updates(body: dict) -> dict:
    if not isinstance(body, dict):
        raise ValueError("配置必须是对象")
    updates: dict = {}
    if "record_downloads" in body:
        value = body.get("record_downloads")
        if not isinstance(value, bool):
            raise ValueError("record_downloads 必须是布尔值")
        updates["record_downloads"] = value
    if "retention_days" in body:
        raw = body.get("retention_days")
        if not isinstance(raw, dict):
            raise ValueError("retention_days 必须是对象")
        retention = {}
        for key, value in raw.items():
            if key not in LEVELS:
                raise ValueError(f"不支持的级别: {key}")
            if isinstance(value, bool) or not isinstance(value, int):
                raise ValueError(f"{key} 的保留天数必须是整数")
            if not (MIN_RETENTION_DAYS <= value <= MAX_RETENTION_DAYS):
                raise ValueError(
                    f"{key} 的保留天数范围为 {MIN_RETENTION_DAYS}-{MAX_RETENTION_DAYS} 天"
                )
            retention[key] = value
        if retention:
            updates["retention_days"] = retention
    if not updates:
        raise ValueError("没有可保存的配置项")
    return updates


def update_config(body: dict, path: str | None = None) -> dict:
    path = path or default_config_path()
    updates = _validate_updates(body)
    _ensure_file(path)
    try:
        config_io.update_config_dict(path, updates)
    except config_io.ConfigIOError as exc:
        raise RuntimeError(str(exc)) from exc
    with _lock:
        _cache["value"] = None
    return load_config(path)
