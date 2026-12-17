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
import os
import re

from fastapi import APIRouter, HTTPException, Request

import src.account as account
from src import aliyun_config, config_io, connection_settings, notify_config
from src.aliyun_dns import AliyunDnsError, describe_records
from src.supervisor.client import SupervisorClient, SupervisorError
from src.supervisor.ssl_status import ssl_status as local_ssl_status
from src.user_manager import _audit

_AI_MODEL_RE = re.compile(r"[A-Za-z0-9._:/\[\]@-]{1,120}")
_AI_EFFORT_LEVELS = ("low", "medium", "high", "xhigh", "max")
_SITE_DOMAIN_RE = re.compile(r"^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$")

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

    try:
        if "acme_email" in body and body.get("acme_email") is not None:
            updates["email"] = aliyun_config.validate_acme_email(str(body.get("acme_email")))
        if "renew_days" in body and body.get("renew_days") not in (None, ""):
            updates["renew_days"] = aliyun_config.validate_renew_days(body.get("renew_days"))
        if "key_type" in body and body.get("key_type") not in (None, ""):
            updates["key_type"] = aliyun_config.validate_key_type(str(body.get("key_type")))
        if "notify_on_success" in body:
            updates["notify_on_success"] = aliyun_config.validate_bool(
                body.get("notify_on_success"), "续期成功通知"
            )
        if "notify_on_failure" in body:
            updates["notify_on_failure"] = aliyun_config.validate_bool(
                body.get("notify_on_failure"), "续期失败通知"
            )
        raw_ddns = body.get("ddns")
        if isinstance(raw_ddns, dict):
            ddns_updates = {}
            if "enabled" in raw_ddns:
                ddns_updates["enabled"] = aliyun_config.validate_bool(
                    raw_ddns.get("enabled"), "DDNS 开关"
                )
            if "records" in raw_ddns:
                ddns_updates["records"] = aliyun_config.validate_ddns_records(
                    raw_ddns.get("records")
                )
            if "ip_providers" in raw_ddns:
                ddns_updates["ip_providers"] = aliyun_config.validate_ip_providers(
                    raw_ddns.get("ip_providers")
                )
            if "http_timeout_sec" in raw_ddns and raw_ddns.get("http_timeout_sec") not in (None, ""):
                ddns_updates["http_timeout_sec"] = aliyun_config.validate_http_timeout(
                    raw_ddns.get("http_timeout_sec")
                )
            if "notify_on_change" in raw_ddns:
                ddns_updates["notify_on_change"] = aliyun_config.validate_bool(
                    raw_ddns.get("notify_on_change"), "DDNS 变更通知"
                )
            if "notify_on_failure" in raw_ddns:
                ddns_updates["notify_on_failure"] = aliyun_config.validate_bool(
                    raw_ddns.get("notify_on_failure"), "DDNS 失败通知"
                )
            if (
                "failure_notify_interval_sec" in raw_ddns
                and raw_ddns.get("failure_notify_interval_sec") not in (None, "")
            ):
                ddns_updates["failure_notify_interval_sec"] = (
                    aliyun_config.validate_failure_notify_interval(
                        raw_ddns.get("failure_notify_interval_sec")
                    )
                )
            if ddns_updates:
                updates["ddns"] = ddns_updates
    except aliyun_config.AliyunConfigError as exc:
        _raise(exc)

    if not updates:
        raise HTTPException(status_code=400, detail="没有需要保存的修改")

    try:
        async with _config_lock:
            changed = _rewrite_config(updates)
    except aliyun_config.AliyunConfigError as exc:
        _raise(exc)

    audit_fields = sorted(
        key if key != "ddns" else "ddns"
        for key in updates
    )
    _audit(
        actor,
        "update_aliyun_key",
        CONFIG_REL,
        {"fields": audit_fields, "changed": changed},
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


# ---------------------------------------------------------------- email / alerts

@router.get("/api/admin/server/connection")
async def get_server_connection_admin(request: Request):
    await _superadmin(request)
    return connection_settings.status_payload(request=request, root=_root())


@router.put("/api/admin/server/connection")
async def update_server_connection(request: Request):
    actor = await _superadmin(request)
    body = await _json_body(request)
    if "client_default_url" not in body:
        raise HTTPException(status_code=400, detail="缺少 client_default_url")
    async with _config_lock:
        try:
            _cfg, changed = await asyncio.to_thread(
                connection_settings.save_client_default_url,
                body.get("client_default_url"),
                _root(),
            )
        except connection_settings.ConnectionConfigError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from None
    _audit(
        actor,
        "update_server_connection",
        connection_settings.CONFIG_REL,
        {"changed": changed},
    )
    payload = connection_settings.status_payload(request=request, root=_root())
    payload["changed"] = changed
    return payload


@router.get("/api/settings/connection")
async def get_server_connection(request: Request):
    """所有登录用户可查看的连接信息（不含密码/密钥）。"""
    await account.verfiy_by_request(request)
    return connection_settings.status_payload(request=request, root=_root())


@router.get("/api/admin/server/email")
async def get_email_settings(request: Request):
    await _superadmin(request)
    return notify_config.status_payload(_root())


@router.put("/api/admin/server/email")
async def update_email_settings(request: Request):
    actor = await _superadmin(request)
    body = await _json_body(request)
    async with _config_lock:
        try:
            payload = await asyncio.to_thread(notify_config.save_email, body, _root())
        except notify_config.NotifyConfigError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from None
    _audit(
        actor,
        "update_email_settings",
        notify_config.CONFIG_REL,
        {
            "fields": sorted(key for key in body if key not in ("password", "clear_password")),
            "password_changed": bool(body.get("password") or body.get("clear_password")),
            "changed": payload.get("changed"),
        },
    )
    return payload


@router.put("/api/admin/server/alerts")
async def update_alert_settings(request: Request):
    actor = await _superadmin(request)
    body = await _json_body(request)
    async with _config_lock:
        try:
            payload = await asyncio.to_thread(notify_config.save_alerts, body, _root())
        except notify_config.NotifyConfigError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from None
    _audit(
        actor,
        "update_alert_settings",
        notify_config.CONFIG_REL,
        {"fields": sorted(body.keys()), "changed": payload.get("changed")},
    )
    return payload


@router.post("/api/admin/server/email/test")
async def test_email_settings(request: Request):
    await _superadmin(request)
    body = await _json_body(request)
    allowed = {
        "enabled", "dry_run", "host", "port", "use_ssl", "use_starttls",
        "username", "password", "from", "to", "subject_prefix",
        "send_analysis_followup", "clear_password",
    }
    overrides = {key: value for key, value in body.items() if key in allowed}
    return await notify_config.test_email(overrides, _root())


# ---------------------------------------------------------------- site hosting

_SITE_HOSTING_KEYS = (
    "enabled", "domain", "test_domains", "public_scheme", "public_port",
    "force_https", "default_source", "allow_root", "reserved_subdomains",
    "cache_asset_seconds", "max_slug_length", "root_redirect",
)


def _site_hosting_payload(changed=None) -> dict:
    import src.site_hosting as site_hosting

    cfg = site_hosting.config_obj.to_dict()
    payload = {
        key: cfg.get(key, site_hosting.DEFAULT_CONFIG.get(key))
        for key in _SITE_HOSTING_KEYS
    }
    payload = json.loads(json.dumps(payload, ensure_ascii=False, default=str))
    path = os.path.join(_root(), "config", "site_hosting.py")
    payload["config_exists"] = os.path.exists(path)
    payload["config_writable"] = os.access(path, os.W_OK) if os.path.exists(path) else False
    if changed is not None:
        payload["changed"] = changed
    return payload


def _site_bool(value, label: str) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        text = value.strip().lower()
        if text in ("1", "true", "yes", "on"):
            return True
        if text in ("0", "false", "no", "off", ""):
            return False
    raise HTTPException(status_code=400, detail=f"{label} 必须是布尔值")


def _site_int(value, label: str, low: int, high: int) -> int:
    try:
        if isinstance(value, bool):
            raise ValueError
        number = int(value)
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail=f"{label} 必须是整数")
    if not low <= number <= high:
        raise HTTPException(status_code=400, detail=f"{label} 必须在 {low}-{high} 之间")
    return number


def _site_host_list(value, label: str, pattern: re.Pattern, max_count: int = 500) -> list[str]:
    if isinstance(value, str):
        raw = [part.strip() for part in re.split(r"[,;\n]+", value) if part.strip()]
    elif isinstance(value, list):
        raw = [str(item).strip() for item in value if str(item).strip()]
    else:
        raw = []
    if len(raw) > max_count:
        raise HTTPException(status_code=400, detail=f"{label} 数量过多")
    result = []
    for item in raw:
        lowered = item.lower()
        if not pattern.match(lowered):
            raise HTTPException(status_code=400, detail=f"{label} 格式不正确: {item}")
        if lowered not in result:
            result.append(lowered)
    return result


_SITE_LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
_SITE_HOST_RE = re.compile(r"^[a-z0-9][a-z0-9.-]{0,252}$")


@router.get("/api/admin/server/site-hosting")
async def get_site_hosting_settings(request: Request):
    await _superadmin(request)
    payload = _site_hosting_payload()
    payload["main_domain"] = payload.get("domain") or ""
    payload["config_error"] = None
    return payload


@router.put("/api/admin/server/site-hosting")
async def update_site_hosting_settings(request: Request):
    actor = await _superadmin(request)
    body = await _json_body(request)
    updates = {}
    if "enabled" in body:
        updates["enabled"] = _site_bool(body.get("enabled"), "站点托管开关")
    if "domain" in body:
        domain = str(body.get("domain") or "").strip().strip(".").lower()
        if domain and not _SITE_DOMAIN_RE.match(domain):
            raise HTTPException(status_code=400, detail="主域名格式不正确")
        updates["domain"] = domain
    if "test_domains" in body:
        updates["test_domains"] = _site_host_list(
            body.get("test_domains"), "测试域名", _SITE_HOST_RE, max_count=50
        )
    if "public_scheme" in body:
        scheme = str(body.get("public_scheme") or "").strip().lower()
        if scheme not in ("http", "https"):
            raise HTTPException(status_code=400, detail="站点协议只能是 http 或 https")
        updates["public_scheme"] = scheme
    if "public_port" in body and body.get("public_port") not in (None, ""):
        updates["public_port"] = _site_int(body.get("public_port"), "站点端口", 0, 65535)
    if "force_https" in body:
        updates["force_https"] = _site_bool(body.get("force_https"), "强制 HTTPS")
    if "default_source" in body:
        source = str(body.get("default_source") or "").strip()
        if not source or len(source) > 500 or any(ch in source for ch in "\r\n\x00"):
            raise HTTPException(status_code=400, detail="默认站点目录格式不正确")
        updates["default_source"] = source
    if "allow_root" in body:
        updates["allow_root"] = _site_bool(body.get("allow_root"), "允许以根目录作为站点目录")
    if "reserved_subdomains" in body:
        updates["reserved_subdomains"] = _site_host_list(
            body.get("reserved_subdomains"), "保留子域", _SITE_LABEL_RE, max_count=500
        )
    if "cache_asset_seconds" in body and body.get("cache_asset_seconds") not in (None, ""):
        updates["cache_asset_seconds"] = _site_int(
            body.get("cache_asset_seconds"), "静态资源缓存时间", 0, 86400
        )
    if "max_slug_length" in body and body.get("max_slug_length") not in (None, ""):
        updates["max_slug_length"] = _site_int(body.get("max_slug_length"), "子域长度上限", 1, 63)
    if "root_redirect" in body:
        import src.site_hosting as site_hosting

        try:
            updates["root_redirect"] = site_hosting.validate_root_redirect(body.get("root_redirect"))
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from None
    if not updates:
        raise HTTPException(status_code=400, detail="没有需要保存的修改")

    path = os.path.join(_root(), "config", "site_hosting.py")
    async with _config_lock:
        try:
            changed = await asyncio.to_thread(config_io.update_config_dict, path, updates)
        except config_io.ConfigIOError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from None
        try:
            import src.site_hosting as site_hosting

            site_hosting.config_obj.update_from_file(site_hosting.config_obj.config_path)
            site_hosting._SITES_CACHE = {"at": 0.0, "map": {}}
            site_hosting._AUTH_CACHE.clear()
        except Exception:
            pass
    _audit(
        actor, "update_site_hosting", os.path.join("config", "site_hosting.py"),
        {"fields": sorted(updates), "changed": changed},
    )
    return _site_hosting_payload(changed=changed)


# ---------------------------------------------------------------- AI defaults

_AI_FIELDS = (
    "model", "effort", "max_concurrent_turns", "approval_timeout_sec",
    "question_timeout_sec", "idle_timeout_min", "image_blocks",
    "bash_readonly_auto",
)
_AI_DEFAULTS = {
    "model": "",
    "effort": "",
    "max_concurrent_turns": 2,
    "approval_timeout_sec": 300,
    "question_timeout_sec": 0,
    "idle_timeout_min": 30,
    "image_blocks": True,
    "bash_readonly_auto": True,
}


def _ai_payload(changed=None) -> dict:
    path = os.path.join(_root(), "config", "agent.py")
    error = None
    cfg = {}
    if os.path.exists(path):
        try:
            cfg = config_io.load_config_dict(path)
        except config_io.ConfigIOError as exc:
            error = str(exc)
    else:
        error = "配置文件不存在"
    payload = {key: cfg.get(key, _AI_DEFAULTS[key]) for key in _AI_FIELDS}
    payload["config_exists"] = os.path.exists(path)
    payload["config_writable"] = os.access(path, os.W_OK) if os.path.exists(path) else False
    payload["config_error"] = error
    payload["restart_required_fields"] = ["max_concurrent_turns"]
    if changed is not None:
        payload["changed"] = changed
    return payload


@router.get("/api/admin/server/ai")
async def get_ai_defaults(request: Request):
    await _superadmin(request)
    return _ai_payload()


@router.put("/api/admin/server/ai")
async def update_ai_defaults(request: Request):
    actor = await _superadmin(request)
    body = await _json_body(request)
    updates = {}
    if "model" in body:
        model = str(body.get("model") or "").strip()
        if model and not _AI_MODEL_RE.fullmatch(model):
            raise HTTPException(status_code=400, detail="模型名称格式不正确")
        updates["model"] = model
    if "effort" in body:
        effort = str(body.get("effort") or "").strip().lower()
        if effort in ("", "default"):
            effort = ""
        elif effort not in _AI_EFFORT_LEVELS:
            raise HTTPException(status_code=400, detail="推理深度只能是 low/medium/high/xhigh/max 或留空")
        updates["effort"] = effort
    if "max_concurrent_turns" in body and body.get("max_concurrent_turns") not in (None, ""):
        updates["max_concurrent_turns"] = _site_int(
            body.get("max_concurrent_turns"), "最大并发对话数", 1, 16
        )
    if "approval_timeout_sec" in body and body.get("approval_timeout_sec") not in (None, ""):
        updates["approval_timeout_sec"] = _site_int(
            body.get("approval_timeout_sec"), "审批超时", 30, 3600
        )
    if "question_timeout_sec" in body and body.get("question_timeout_sec") not in (None, ""):
        updates["question_timeout_sec"] = _site_int(
            body.get("question_timeout_sec"), "提问超时", 0, 86400
        )
    if "idle_timeout_min" in body and body.get("idle_timeout_min") not in (None, ""):
        updates["idle_timeout_min"] = _site_int(
            body.get("idle_timeout_min"), "会话空闲超时", 1, 1440
        )
    if "image_blocks" in body:
        updates["image_blocks"] = _site_bool(body.get("image_blocks"), "图片输入开关")
    if "bash_readonly_auto" in body:
        updates["bash_readonly_auto"] = _site_bool(
            body.get("bash_readonly_auto"), "只读命令自动放行"
        )
    if not updates:
        raise HTTPException(status_code=400, detail="没有需要保存的修改")

    path = os.path.join(_root(), "config", "agent.py")
    async with _config_lock:
        try:
            changed = await asyncio.to_thread(config_io.update_config_dict, path, updates)
        except config_io.ConfigIOError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from None
    _audit(
        actor, "update_ai_defaults", os.path.join("config", "agent.py"),
        {"fields": sorted(updates), "changed": changed},
    )
    return _ai_payload(changed=changed)
