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

CONFIG_REL = os.path.join("config", "aliyun.py")

_ACCESS_KEY_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$")
_REGION_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,31}$")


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
        spec = importlib.util.spec_from_file_location("aliyun_config_shared", path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)  # type: ignore[union-attr]
        data = getattr(module, "config", {})
        return dict(data) if isinstance(data, dict) else {}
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


def rewrite_config(updates: dict, root: str = None) -> bool:
    """只替换字典里对应字段的字符串值，保留注释、缩进和其他配置。

    返回是否有实际改动。失败抛 AliyunConfigError。
    """
    path = config_path(root)
    if not os.path.exists(path):
        raise AliyunConfigError(
            "config/aliyun.py 不存在，请先恢复服务器配置", status_code=500
        )
    try:
        with open(path, "r", encoding="utf-8", newline="") as handle:
            text = handle.read()
    except OSError as exc:
        raise AliyunConfigError(f"读取配置文件失败：{exc}", status_code=500)

    original = text
    for field, value in updates.items():
        pattern = re.compile(r'("' + re.escape(field) + r'"\s*:\s*)"(?:[^"\\]|\\.)*"')
        text, count = pattern.subn(
            lambda match, val=value: match.group(1) + json.dumps(val, ensure_ascii=False),
            text,
            count=1,
        )
        if not count:
            raise AliyunConfigError(
                f"配置文件里找不到 {field} 字段，请检查 config/aliyun.py",
                status_code=500,
            )

    if text == original:
        return False
    try:
        compile(text, path, "exec")
    except SyntaxError as exc:
        raise AliyunConfigError(f"更新后的配置语法错误：{exc}", status_code=500)

    directory = os.path.dirname(path)
    fd, tmp_path = tempfile.mkstemp(prefix=".aliyun-", suffix=".tmp", dir=directory)
    os.close(fd)
    try:
        with open(tmp_path, "w", encoding="utf-8", newline="") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, path)
    except OSError as exc:
        raise AliyunConfigError(f"写入配置文件失败：{exc}", status_code=500)
    finally:
        try:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
        except OSError:
            pass

    # config/aliyun.py 通过 importlib 动态加载；同秒、同长度的修改会命中
    # Python 的旧 .pyc（校验只比较 mtime 秒级 + 文件大小），必须主动失效。
    cache_dir = os.path.join(directory, "__pycache__")
    try:
        for name in os.listdir(cache_dir):
            if name.startswith("aliyun.") and name.endswith(".pyc"):
                os.remove(os.path.join(cache_dir, name))
    except OSError:
        pass
    importlib.invalidate_caches()
    return True
