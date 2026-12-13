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
import json

from fastapi import APIRouter, HTTPException, Request

import src.account as account
from src import aliyun_config
from src.aliyun_dns import AliyunDnsError, describe_records
from src.supervisor.client import SupervisorClient, SupervisorError
from src.supervisor.ssl_status import ssl_status as local_ssl_status
from src.user_manager import _audit

router = APIRouter()

CONFIG_REL = aliyun_config.CONFIG_REL
_config_lock = asyncio.Lock()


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
    return aliyun_config.project_root()


def _config_path() -> str:
    return aliyun_config.config_path(_root())


def _load_config() -> dict:
    return aliyun_config.load_config(_root())


def _credentials(cfg: dict) -> tuple[str, str, str]:
    return aliyun_config.credentials(cfg)


def _domain_for_dns(cfg: dict) -> str:
    domain = aliyun_config.domain_for_dns(cfg)
    if not domain:
        raise HTTPException(status_code=400, detail="配置里没有可用于验证的域名")
    return domain


def _status_payload() -> dict:
    return aliyun_config.status_payload(_root())


def _raise(exc: aliyun_config.AliyunConfigError):
    raise HTTPException(status_code=exc.status_code, detail=str(exc)) from None


def _validate_access_key(value: str) -> str:
    try:
        return aliyun_config.validate_access_key(value)
    except aliyun_config.AliyunConfigError as exc:
        _raise(exc)


def _validate_secret(value: str) -> str:
    try:
        return aliyun_config.validate_secret(value)
    except aliyun_config.AliyunConfigError as exc:
        _raise(exc)


def _validate_region(value: str) -> str:
    try:
        return aliyun_config.validate_region(value)
    except aliyun_config.AliyunConfigError as exc:
        _raise(exc)


def _rewrite_config(updates: dict) -> bool:
    """只替换字典里对应字段的字符串值，保留注释、缩进和其他配置。"""
    try:
        return aliyun_config.rewrite_config(updates, _root())
    except aliyun_config.AliyunConfigError as exc:
        _raise(exc)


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
