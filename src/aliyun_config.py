"""阿里云配置读写：8800 服务器设置与 8804 监管服务共用。

只依赖标准库和 Resource，方便 8804 这种瘦进程使用。
Secret 永远不会出现在返回值、日志或接口响应里。
"""

from __future__ import annotations

import importlib
import importlib.util
import json
import os
import re
import tempfile

import Resource

from src import config_io

CONFIG_REL = os.path.join("config", "aliyun.py")

_ACCESS_KEY_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$")
_REGION_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,31}$")
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_KEY_TYPE_RE = re.compile(r"^(RSA2048|RSA3072|RSA4096|EC256|EC384)$")


class AliyunConfigError(RuntimeError):
    """带 HTTP 语义的配置错误：client 端错误用 400，服务端/文件问题用 500。"""

    def __init__(self, message: str, status_code: int = 400):
        super().__init__(message)
        self.status_code = status_code


def project_root(root: str = None) -> str:
    return os.path.abspath(root or Resource.get_executable_path())


def config_path(root: str = None) -> str:
    return os.path.join(project_root(root), CONFIG_REL)


def load_config(root: str = None) -> dict:
    """动态加载 config/aliyun.py 里的 config 字典；失败时返回带 _error 的字典。"""
    path = config_path(root)
    if not os.path.exists(path):
        return {}
    try:
        return config_io.load_config_dict(path)
    except Exception:
        return {"_error": "配置读取失败"}


def credentials(cfg: dict) -> tuple[str, str, str]:
    access = os.environ.get("ALICLOUD_ACCESS_KEY") or str(cfg.get("access_key") or "")
    secret = os.environ.get("ALICLOUD_SECRET_KEY") or str(cfg.get("secret_key") or "")
    token = os.environ.get("ALICLOUD_SECURITY_TOKEN") or str(cfg.get("security_token") or "")
    return access.strip(), secret.strip(), token.strip()


def domain_for_dns(cfg: dict) -> str:
    direct = str(cfg.get("domain") or "").strip().lstrip("*.").strip(".")
    if direct:
        return direct
    for item in cfg.get("domains") or []:
        name = str(item).strip().lstrip("*.").strip(".")
        if name:
            return name
    return ""


def status_payload(root: str = None) -> dict:
    cfg = load_config(root)
    path = config_path(root)
    env_access = (os.environ.get("ALICLOUD_ACCESS_KEY") or "").strip()
    env_secret = (os.environ.get("ALICLOUD_SECRET_KEY") or "").strip()
    access = env_access or str(cfg.get("access_key") or "").strip()
    secret = env_secret or str(cfg.get("secret_key") or "").strip()
    ddns = cfg.get("ddns") if isinstance(cfg.get("ddns"), dict) else {}
    records = []
    for item in ddns.get("records") or []:
        if not isinstance(item, dict):
            continue
        records.append({
            "rr": str(item.get("rr") or ""),
            "type": str(item.get("type") or "A").upper(),
            "ttl": int(item.get("ttl") or 600) if str(item.get("ttl") or "").isdigit() else 600,
            "line": str(item.get("line") or "default"),
        })
    return {
        "configured": bool(access and secret),
        "access_key_id": access,
        "secret_configured": bool(secret),
        "region_id": str(cfg.get("region_id") or "cn-hangzhou"),
        "domains": [str(item) for item in (cfg.get("domains") or [])],
        "domain": domain_for_dns(cfg) or None,
        "config_exists": os.path.exists(path),
        "config_writable": os.access(path, os.W_OK),
        "env_override": bool(env_access or env_secret),
        "error": cfg.get("_error"),
        "renewal": {
            "acme_email": str(cfg.get("email") or ""),
            "renew_days": int(cfg.get("renew_days") or 30),
            "key_type": str(cfg.get("key_type") or "RSA2048"),
            "notify_on_success": bool(cfg.get("notify_on_success", True)),
            "notify_on_failure": bool(cfg.get("notify_on_failure", True)),
        },
        "ddns": {
            "enabled": bool(ddns.get("enabled", True)),
            "records": records,
            "ip_providers": [
                str(item) for item in (ddns.get("ip_providers") or []) if str(item).strip()
            ],
            "http_timeout_sec": int(ddns.get("http_timeout_sec") or 8),
            "notify_on_change": bool(ddns.get("notify_on_change", True)),
            "notify_on_failure": bool(ddns.get("notify_on_failure", True)),
            "failure_notify_interval_sec": int(
                ddns.get("failure_notify_interval_sec") or 21600
            ),
        },
    }


def validate_access_key(value: str) -> str:
    value = str(value or "").strip()
    if not _ACCESS_KEY_RE.match(value):
        raise AliyunConfigError("AccessKey ID 格式不正确")
    return value


def validate_secret(value: str) -> str:
    value = str(value or "").strip()
    if not 8 <= len(value) <= 128 or any(char.isspace() for char in value):
        raise AliyunConfigError("AccessKey Secret 格式不正确")
    return value


def validate_region(value: str) -> str:
    value = str(value or "").strip()
    if not _REGION_RE.match(value):
        raise AliyunConfigError("Region 格式不正确")
    return value


def _as_bool(value, label: str) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        text = value.strip().lower()
        if text in ("1", "true", "yes", "on"):
            return True
        if text in ("0", "false", "no", "off", ""):
            return False
    raise AliyunConfigError(f"{label} 必须是布尔值")


def _as_int(value, label: str, low: int, high: int) -> int:
    try:
        if isinstance(value, bool):
            raise ValueError
        number = int(value)
    except (TypeError, ValueError):
        raise AliyunConfigError(f"{label} 必须是整数")
    if not low <= number <= high:
        raise AliyunConfigError(f"{label} 必须在 {low}-{high} 之间")
    return number


def validate_acme_email(value: str) -> str:
    email = str(value or "").strip()
    if not email or len(email) > 254 or not _EMAIL_RE.match(email):
        raise AliyunConfigError("ACME 邮箱格式不正确")
    return email


def validate_renew_days(value) -> int:
    return _as_int(value, "证书续期天数", 1, 365)


def validate_bool(value, label: str) -> bool:
    return _as_bool(value, label)


def validate_failure_notify_interval(value) -> int:
    return _as_int(value, "DDNS 失败提醒间隔", 60, 604800)


def validate_http_timeout(value) -> int:
    return _as_int(value, "DDNS HTTP 超时", 1, 60)


def validate_key_type(value: str) -> str:
    key_type = str(value or "").strip().upper()
    if not _KEY_TYPE_RE.match(key_type):
        raise AliyunConfigError("密钥类型只能是 RSA2048/RSA3072/RSA4096/EC256/EC384")
    return key_type


def validate_ddns_records(value) -> list[dict]:
    if not isinstance(value, list) or not value:
        raise AliyunConfigError("DDNS 至少需要一条解析记录")
    if len(value) > 50:
        raise AliyunConfigError("DDNS 解析记录不能超过 50 条")
    result = []
    for index, item in enumerate(value, 1):
        if not isinstance(item, dict):
            raise AliyunConfigError(f"第 {index} 条 DNS 记录格式不正确")
        rr = str(item.get("rr") if item.get("rr") is not None else "@").strip()
        if len(rr) > 253 or any(ch.isspace() for ch in rr):
            raise AliyunConfigError(f"第 {index} 条 DNS 记录的主机记录格式不正确")
        rtype = str(item.get("type") or "A").strip().upper()
        if rtype not in ("A", "AAAA", "CNAME", "TXT"):
            raise AliyunConfigError(f"第 {index} 条 DNS 记录类型只能是 A/AAAA/CNAME/TXT")
        ttl = _as_int(item.get("ttl", 600), f"第 {index} 条记录 TTL", 60, 86400)
        line = str(item.get("line") or "default").strip() or "default"
        if len(line) > 64:
            raise AliyunConfigError(f"第 {index} 条记录的解析线路过长")
        result.append({"rr": rr, "type": rtype, "ttl": ttl, "line": line})
    return result


def validate_ip_providers(value) -> list[str]:
    if isinstance(value, str):
        raw = [part.strip() for part in re.split(r"[,;\n]+", value) if part.strip()]
    elif isinstance(value, list):
        raw = [str(item).strip() for item in value if str(item).strip()]
    else:
        raw = []
    if not raw:
        raise AliyunConfigError("IP 查询地址不能为空")
    if len(raw) > 20:
        raise AliyunConfigError("IP 查询地址不能超过 20 个")
    result = []
    for item in raw:
        if len(item) > 300 or any(ch.isspace() for ch in item):
            raise AliyunConfigError("IP 查询地址格式不正确")
        if not item.startswith(("http://", "https://")):
            raise AliyunConfigError("IP 查询地址必须以 http:// 或 https:// 开头")
        if item not in result:
            result.append(item)
    return result


def rewrite_config(updates: dict, root: str = None) -> bool:
    """按嵌套字典更新配置字段，保留注释、缩进和其他配置。

    返回是否有实际改动。失败抛 AliyunConfigError。
    """
    path = config_path(root)
    if not os.path.exists(path):
        raise AliyunConfigError(
            "config/aliyun.py 不存在，请先恢复服务器配置", status_code=500
        )
    try:
        return config_io.update_config_dict(path, updates or {})
    except config_io.ConfigIOError as exc:
        raise AliyunConfigError(str(exc), status_code=exc.status_code) from None
