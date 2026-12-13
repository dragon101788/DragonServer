"""服务器设置 API：仅 SuperAdmin。

- GET  /api/admin/server/aliyun               阿里云 AccessKey 配置状态 + 证书/续期状态
- PUT  /api/admin/server/aliyun               保存 AccessKey / Secret / Region
- POST /api/admin/server/aliyun/test          用当前或已保存的 Key 验证 DNS 权限
- GET  /api/admin/server/aliyun/dns-records   查看域名解析记录
- POST /api/admin/server/ssl/check            触发 8804 的 ssl-renew 任务

Secret 永远不会出现在响应、日志或审计记录里。
"""

from __future__ import annotations

import asyncio
import importlib
import json
import os
import re
import tempfile

from fastapi import APIRouter, HTTPException, Request

import Resource
import src.account as account
from src.aliyun_dns import AliyunDnsError, describe_records
from src.supervisor.client import SupervisorClient, SupervisorError
from src.supervisor.ssl_status import load_ssl_config, ssl_status as local_ssl_status
from src.user_manager import _audit

router = APIRouter()

CONFIG_REL = os.path.join("config", "aliyun.py")
_config_lock = asyncio.Lock()

_ACCESS_KEY_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$")
_REGION_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,31}$")


async def _superadmin(request: Request) -> str:
    await account.verfiy_by_request(request)
    actor = getattr(request, "username", None)
    if not actor or not account.is_superadmin(actor):
        raise HTTPException(status_code=403, detail="仅 SuperAdmin 可操作")
    return actor


async def _json_body(request: Request) -> dict:
    raw = await request.body()
    if not raw:
        return {}
    try:
        value = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise HTTPException(status_code=400, detail="请求体必须是有效的 UTF-8 JSON")
    if not isinstance(value, dict):
        raise HTTPException(status_code=400, detail="请求体必须是 JSON 对象")
    return value


def _root() -> str:
    return os.path.abspath(Resource.get_executable_path())


def _config_path() -> str:
    return os.path.join(_root(), CONFIG_REL)


def _load_config() -> dict:
    cfg = load_ssl_config(_root())
    return cfg if isinstance(cfg, dict) else {}


def _credentials(cfg: dict) -> tuple[str, str, str]:
    access = os.environ.get("ALICLOUD_ACCESS_KEY") or str(cfg.get("access_key") or "")
    secret = os.environ.get("ALICLOUD_SECRET_KEY") or str(cfg.get("secret_key") or "")
    token = os.environ.get("ALICLOUD_SECURITY_TOKEN") or str(cfg.get("security_token") or "")
    return access.strip(), secret.strip(), token.strip()


def _domain_for_dns(cfg: dict) -> str:
    direct = str(cfg.get("domain") or "").strip().lstrip("*.").strip(".")
    if direct:
        return direct
    for item in cfg.get("domains") or []:
        name = str(item).strip().lstrip("*.").strip(".")
        if name:
            return name
    raise HTTPException(status_code=400, detail="配置里没有可用于验证的域名")


def _status_payload() -> dict:
    cfg = _load_config()
    env_access = (os.environ.get("ALICLOUD_ACCESS_KEY") or "").strip()
    env_secret = (os.environ.get("ALICLOUD_SECRET_KEY") or "").strip()
    access = env_access or str(cfg.get("access_key") or "").strip()
    secret = env_secret or str(cfg.get("secret_key") or "").strip()
    path = _config_path()
    return {
        "configured": bool(access and secret),
        "access_key_id": access,
        "secret_configured": bool(secret),
        "region_id": str(cfg.get("region_id") or "cn-hangzhou"),
        "domains": [str(item) for item in (cfg.get("domains") or [])],
        "config_exists": os.path.exists(path),
        "config_writable": os.access(path, os.W_OK),
        "env_override": bool(env_access or env_secret),
        "error": cfg.get("_error"),
    }


def _validate_access_key(value: str) -> str:
    value = value.strip()
    if not _ACCESS_KEY_RE.match(value):
        raise HTTPException(status_code=400, detail="AccessKey ID 格式不正确")
    return value


def _validate_secret(value: str) -> str:
    value = value.strip()
    if not 8 <= len(value) <= 128 or any(char.isspace() for char in value):
        raise HTTPException(status_code=400, detail="AccessKey Secret 格式不正确")
    return value


def _validate_region(value: str) -> str:
    value = value.strip()
    if not _REGION_RE.match(value):
        raise HTTPException(status_code=400, detail="Region 格式不正确")
    return value


def _rewrite_config(updates: dict) -> bool:
    """只替换字典里对应字段的字符串值，保留注释、缩进和其他配置。"""
    path = _config_path()
    if not os.path.exists(path):
        raise HTTPException(
            status_code=500,
            detail="config/aliyun.py 不存在，请先恢复服务器配置",
        )
    try:
        with open(path, "r", encoding="utf-8", newline="") as handle:
            text = handle.read()
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"读取配置文件失败：{exc}")

    original = text
    for field, value in updates.items():
        pattern = re.compile(r'("' + re.escape(field) + r'"\s*:\s*)"(?:[^"\\]|\\.)*"')
        text, count = pattern.subn(
            lambda match, val=value: match.group(1) + json.dumps(val, ensure_ascii=False),
            text,
            count=1,
        )
        if not count:
            raise HTTPException(
                status_code=500,
                detail=f"配置文件里找不到 {field} 字段，请检查 config/aliyun.py",
            )

    if text == original:
        return False
    try:
        compile(text, path, "exec")
    except SyntaxError as exc:
        raise HTTPException(status_code=500, detail=f"更新后的配置语法错误：{exc}")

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
        raise HTTPException(status_code=500, detail=f"写入配置文件失败：{exc}")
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


async def _ssl_status() -> dict:
    try:
        client = SupervisorClient(timeout=3.0)
        try:
            data = await client.ssl_status()
        finally:
            await client.close()
        if isinstance(data, dict):
            data = dict(data)
            data["source"] = "supervisor"
            return data
    except Exception as exc:  # noqa: BLE001 - 8804 不可用时回退本地
        supervisor_error = str(exc)
    else:
        supervisor_error = "8804 返回了空状态"

    try:
        data = dict(local_ssl_status(None))
        data["source"] = "local"
        data["supervisor_error"] = supervisor_error
        return data
    except Exception as exc:  # noqa: BLE001
        return {
            "source": "unavailable",
            "available": False,
            "supervisor_error": supervisor_error,
            "error": str(exc),
        }


@router.get("/api/admin/server/aliyun")
async def get_aliyun_status(request: Request):
    await _superadmin(request)
    payload = _status_payload()
    payload["ssl"] = await _ssl_status()
    return payload


@router.put("/api/admin/server/aliyun")
async def update_aliyun_config(request: Request):
    actor = await _superadmin(request)
    body = await _json_body(request)

    updates = {}
    if body.get("access_key_id") not in (None, ""):
        updates["access_key"] = _validate_access_key(str(body.get("access_key_id")))
    if body.get("secret_key") not in (None, ""):
        updates["secret_key"] = _validate_secret(str(body.get("secret_key")))
    if body.get("region_id") not in (None, ""):
        updates["region_id"] = _validate_region(str(body.get("region_id")))

    if not updates:
        raise HTTPException(status_code=400, detail="没有需要保存的修改")

    async with _config_lock:
        changed = _rewrite_config(updates)

    _audit(
        actor,
        "update_aliyun_key",
        CONFIG_REL,
        {"fields": sorted(updates), "changed": changed},
    )
    payload = _status_payload()
    payload["ssl"] = await _ssl_status()
    payload["changed"] = changed
    return payload


@router.post("/api/admin/server/aliyun/test")
async def test_aliyun_credentials(request: Request):
    await _superadmin(request)
    body = await _json_body(request)
    cfg = _load_config()
    saved_access, saved_secret, saved_token = _credentials(cfg)

    access = str(body.get("access_key_id") or "").strip() or saved_access
    secret = str(body.get("secret_key") or "").strip() or saved_secret
    if not access or not secret:
        return {"ok": False, "message": "尚未配置 AccessKey ID 和 Secret"}
    if body.get("access_key_id"):
        access = _validate_access_key(access)
    if body.get("secret_key"):
        secret = _validate_secret(secret)

    domain = _domain_for_dns(cfg)
    try:
        result = await asyncio.to_thread(
            describe_records, access, secret, domain, saved_token
        )
    except AliyunDnsError as exc:
        return {"ok": False, "message": str(exc), "code": exc.code}
    return {
        "ok": True,
        "message": f"连接成功：{domain} 共 {result['total']} 条解析记录",
        "domain": domain,
        "total": result["total"],
    }


@router.get("/api/admin/server/aliyun/dns-records")
async def get_dns_records(request: Request):
    await _superadmin(request)
    cfg = _load_config()
    access, secret, token = _credentials(cfg)
    if not access or not secret:
        raise HTTPException(status_code=400, detail="尚未配置 AccessKey")
    domain = _domain_for_dns(cfg)
    try:
        result = await asyncio.to_thread(describe_records, access, secret, domain, token)
    except AliyunDnsError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None
    return {"domain": domain, **result}


@router.post("/api/admin/server/ssl/check")
async def check_ssl_renewal(request: Request):
    await _superadmin(request)
    client = SupervisorClient(timeout=10.0)
    try:
        result = await client.ssl_check()
    except SupervisorError as exc:
        raise HTTPException(
            status_code=503,
            detail=f"监管服务不可用，无法启动续期检查：{exc}",
        ) from None
    finally:
        await client.close()
    return result or {"started": False}
