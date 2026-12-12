"""WebDAV 用户配置的校验与脱敏。

账号目录下的 webdav.py 由管理页写入；这里集中校验，避免路径、limits、
配额写坏，也避免把主机绝对路径返回给普通用户。
"""

from __future__ import annotations

import os
import re
from typing import Any

import Resource

ALLOWED_LIMITS = ("download", "upload", "delete", "shared")
QUOTA_RE = re.compile(r"^(\d+(?:\.\d+)?)\s*(KB|MB|GB|TB)$", re.IGNORECASE)


def _resolve(path: str) -> str:
    if os.path.isabs(path):
        return os.path.normpath(path)
    return os.path.normpath(os.path.join(Resource.get_executable_path(), path))


def _validate_path(value: Any, label: str) -> str:
    path = str(value or "").strip()
    if not path:
        raise ValueError(f"{label}不能为空")
    if "\x00" in path:
        raise ValueError(f"{label}包含非法字符")
    normalized = path.replace("\\", "/")
    if any(part == ".." for part in normalized.split("/")):
        raise ValueError(f"{label}不能包含 ..")
    return os.path.normpath(path)


def _validate_virtual_name(value: Any) -> str:
    name = str(value or "").strip().replace("\\", "/").strip("/")
    if not name:
        raise ValueError("虚拟目录名称不能为空")
    parts = name.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise ValueError("虚拟目录名称不能包含 . 或 ..")
    return name + "/"


def _validate_limits(value: Any) -> list[str]:
    if value is None:
        return []
    if not isinstance(value, (list, tuple)):
        raise ValueError("limits 必须是数组")
    result = []
    for item in value:
        text = str(item).strip().lower()
        if text not in ALLOWED_LIMITS:
            raise ValueError(f"不支持的权限: {item}")
        if text not in result:
            result.append(text)
    return result


def normalize_webdav_config(data: dict, existing: dict = None) -> tuple[dict, list[str]]:
    if not isinstance(data, dict):
        raise ValueError("配置必须是对象")
    existing = existing or {}
    warnings: list[str] = []

    raw_path = data.get("path", existing.get("path", ""))
    path = _validate_path(raw_path, "主目录")
    if not os.path.isdir(_resolve(path)):
        warnings.append(f"主目录当前不存在或不可访问: {path}")

    raw_quota = data.get("disk_quota", existing.get("disk_quota", "1GB"))
    quota = str(raw_quota or "1GB").strip().upper().replace(" ", "")
    if not QUOTA_RE.match(quota):
        raise ValueError("磁盘配额格式应为 1GB / 500MB 这类格式")

    readonly = bool(data.get("readonly", existing.get("readonly", False)))

    raw_virtuals = data.get("virtual_paths", existing.get("virtual_paths", {}))
    if raw_virtuals is None:
        raw_virtuals = {}
    if not isinstance(raw_virtuals, dict):
        raise ValueError("virtual_paths 必须是对象")

    virtuals: dict[str, dict] = {}
    for raw_name, raw_item in raw_virtuals.items():
        name = _validate_virtual_name(raw_name)
        if name in virtuals:
            raise ValueError(f"虚拟目录名称重复: {name}")
        if not isinstance(raw_item, dict):
            raise ValueError(f"虚拟目录 {name} 配置必须是对象")
        vpath = _validate_path(raw_item.get("path", ""), f"虚拟目录 {name} 的路径")
        if not os.path.isdir(_resolve(vpath)):
            warnings.append(f"虚拟目录 {name} 的路径当前不存在: {vpath}")
        virtuals[name] = {
            "path": vpath,
            "readonly": bool(raw_item.get("readonly", False)),
            "limits": _validate_limits(raw_item.get("limits")),
        }

    return {
        "path": path,
        "readonly": readonly,
        "disk_quota": quota,
        "virtual_paths": virtuals,
    }, warnings


def public_webdav_config(config: dict) -> dict:
    """普通用户可见的配置：隐藏主机绝对路径。"""
    if not isinstance(config, dict):
        return {}
    virtuals = {}
    for name, item in (config.get("virtual_paths") or {}).items():
        if not isinstance(item, dict):
            continue
        try:
            limits = _validate_limits(item.get("limits"))
        except ValueError:
            limits = []
        virtuals[str(name)] = {
            "readonly": bool(item.get("readonly")),
            "limits": limits,
        }
    return {
        "readonly": bool(config.get("readonly")),
        "disk_quota": config.get("disk_quota") or "1GB",
        "virtual_paths": virtuals,
    }
