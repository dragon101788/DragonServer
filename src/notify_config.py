"""SMTP 邮件与监管告警配置读写（config/task_manager.py）。

供 8800/8900 服务器设置与 8804 监管页共用；密码永不回显或写入日志/审计。
"""

from __future__ import annotations

import os
import re
import time

import Resource
from src import config_io
from src.agent.notify import (
    _clean_recipients,
    send_notification,
    validate_email_config,
)

CONFIG_REL = os.path.join("config", "task_manager.py")

MODEL_RE = re.compile(r"^[A-Za-z0-9._:/\[\]@-]{1,120}$")
EFFORT_LEVELS = ("low", "medium", "high", "xhigh", "max")

DEFAULT_EMAIL = {
    "enabled": False,
    "dry_run": True,
    "host": "",
    "port": 465,
    "use_ssl": True,
    "use_starttls": False,
    "username": "",
    "password": "",
    "from": "",
    "to": [],
    "subject_prefix": "[DragonServer]",
    "log_lines": 30,
    "send_analysis_followup": False,
}

DEFAULT_ALERTS = {
    "enabled": True,
    "ignore_services": [],
    "cooldown_sec": 900,
    "max_alerts_per_hour": 10,
    "log_lines": 30,
    "log_max_bytes": 65536,
    "retention_days": 90,
    "analysis": {
        "enabled": True,
        "model": "haiku",
        "effort": "low",
        "max_budget_usd": 0.5,
        "timeout_sec": 90,
    },
}


class NotifyConfigError(RuntimeError):
    def __init__(self, message: str, status_code: int = 400):
        super().__init__(message)
        self.status_code = status_code


def project_root(root: str = None) -> str:
    return os.path.abspath(root or Resource.get_executable_path())


def config_path(root: str = None) -> str:
    return os.path.join(project_root(root), CONFIG_REL)


def _as_bool(value, default=False) -> bool:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        text = value.strip().lower()
        if text in ("1", "true", "yes", "on"):
            return True
        if text in ("0", "false", "no", "off", ""):
            return False
        raise NotifyConfigError(f"布尔值格式不正确: {value}")
    return bool(value)


def _as_int(value, label: str, low: int, high: int) -> int:
    try:
        if isinstance(value, bool):
            raise ValueError
        number = int(value)
    except (TypeError, ValueError):
        raise NotifyConfigError(f"{label} 必须是整数")
    if number < low or number > high:
        raise NotifyConfigError(f"{label} 必须在 {low}-{high} 之间")
    return number


def _as_float(value, label: str, low: float, high: float) -> float:
    try:
        if isinstance(value, bool):
            raise ValueError
        number = float(value)
    except (TypeError, ValueError):
        raise NotifyConfigError(f"{label} 必须是数字")
    if number < low or number > high:
        raise NotifyConfigError(f"{label} 必须在 {low}-{high} 之间")
    return number


def _load_raw(root: str = None) -> tuple[dict, dict, str, bool]:
    path = config_path(root)
    exists = os.path.exists(path)
    writable = os.access(path, os.W_OK) if exists else False
    if not exists:
        return {}, {}, "配置文件不存在", False
    try:
        cfg = config_io.load_config_dict(path)
        return cfg, {}, "", writable
    except config_io.ConfigIOError as exc:
        return {}, {}, str(exc), False


def _static_email_error(email: dict) -> str:
    if not isinstance(email, dict):
        return "email 配置格式错误"
    host = str(email.get("host") or "").strip()
    if not host or any(ch.isspace() for ch in host):
        return "未配置 SMTP host"
    if bool(email.get("use_ssl")) and bool(email.get("use_starttls")):
        return "use_ssl 与 use_starttls 不能同时启用"
    try:
        port = int(email.get("port") or (465 if email.get("use_ssl") else 587))
    except (TypeError, ValueError):
        return "SMTP 端口无效"
    if not 1 <= port <= 65535:
        return "SMTP 端口无效"
    sender = str(email.get("from") or "").strip()
    if not sender or not _clean_recipients([sender]):
        return "未配置有效的发件人 from"
    if not _clean_recipients(email.get("to")):
        return "未配置有效收件人"
    return ""


def _public_email(email: dict) -> dict:
    email = email if isinstance(email, dict) else {}
    to_list = _clean_recipients(email.get("to"))
    try:
        port = int(email.get("port") or (465 if email.get("use_ssl") else 587))
    except (TypeError, ValueError):
        port = 0
    return {
        "enabled": bool(email.get("enabled")),
        "dry_run": bool(email.get("dry_run", True)),
        "host": str(email.get("host") or ""),
        "port": port,
        "use_ssl": bool(email.get("use_ssl")),
        "use_starttls": bool(email.get("use_starttls")),
        "username": str(email.get("username") or ""),
        "password_configured": bool(str(email.get("password") or "").strip()),
        "from": str(email.get("from") or ""),
        "to": [addr for _, addr in to_list],
        "subject_prefix": str(email.get("subject_prefix") or ""),
        "log_lines": int(email.get("log_lines") or 30),
        "send_analysis_followup": bool(email.get("send_analysis_followup", False)),
        "env_override": bool((os.environ.get("DRAGON_SMTP_PASSWORD") or "").strip()),
    }


def status_payload(root: str = None) -> dict:
    cfg, _unused, config_error, writable = _load_raw(root)
    email = cfg.get("email") if isinstance(cfg.get("email"), dict) else {}
    public = _public_email(email)
    format_error = _static_email_error(email)
    password_ok = (
        public["password_configured"]
        or public["env_override"]
        or not public["username"]
    )
    public["configured"] = not format_error and password_ok
    public["recipient_count"] = len(public["to"])
    if format_error:
        public["error"] = format_error
    elif not password_ok:
        public["error"] = "已配置 SMTP 用户名但未配置密码"
    else:
        ok, err = validate_email_config(email)
        public["error"] = err if (email.get("enabled") and not ok) else ""
    if not email.get("enabled"):
        public["status_error"] = "邮件通知未启用"
    else:
        public["status_error"] = public["error"]

    analysis = cfg.get("analysis") if isinstance(cfg.get("analysis"), dict) else {}
    default_analysis = DEFAULT_ALERTS["analysis"]
    alerts = {
        "enabled": bool(cfg.get("enabled", DEFAULT_ALERTS["enabled"])),
        "ignore_services": [
            str(item) for item in (cfg.get("ignore_services") or [])
            if str(item).strip()
        ],
        "cooldown_sec": int(cfg.get("cooldown_sec", DEFAULT_ALERTS["cooldown_sec"]) or 0),
        "max_alerts_per_hour": int(
            cfg.get("max_alerts_per_hour", DEFAULT_ALERTS["max_alerts_per_hour"]) or 1
        ),
        "log_lines": int(cfg.get("log_lines", DEFAULT_ALERTS["log_lines"]) or 30),
        "log_max_bytes": int(
            cfg.get("log_max_bytes", DEFAULT_ALERTS["log_max_bytes"]) or 65536
        ),
        "retention_days": int(cfg.get("retention_days", DEFAULT_ALERTS["retention_days"]) or 90),
        "analysis": {
            "enabled": bool(analysis.get("enabled", default_analysis["enabled"])),
            "model": str(analysis.get("model", default_analysis["model"]) or ""),
            "effort": str(analysis.get("effort", default_analysis["effort"]) or ""),
            "max_budget_usd": float(
                analysis.get("max_budget_usd", default_analysis["max_budget_usd"]) or 0
            ),
            "timeout_sec": int(
                analysis.get("timeout_sec", default_analysis["timeout_sec"]) or 90
            ),
        },
    }
    return {
        "email": public,
        "alerts": alerts,
        "config_exists": os.path.exists(config_path(root)),
        "config_writable": writable,
        "config_error": config_error or None,
    }


def _merge_email_updates(body: dict, current: dict) -> dict:
    updates = {}

    if "enabled" in body:
        updates["enabled"] = _as_bool(body.get("enabled"))
    if "dry_run" in body:
        updates["dry_run"] = _as_bool(body.get("dry_run"))
    if "host" in body:
        host = str(body.get("host") or "").strip()
        if not host or any(ch.isspace() for ch in host):
            raise NotifyConfigError("SMTP host 不能为空且不能包含空白")
        if len(host) > 255:
            raise NotifyConfigError("SMTP host 过长")
        updates["host"] = host
    if "port" in body and body.get("port") not in (None, ""):
        updates["port"] = _as_int(body.get("port"), "SMTP 端口", 1, 65535)
    if "use_ssl" in body:
        updates["use_ssl"] = _as_bool(body.get("use_ssl"))
    if "use_starttls" in body:
        updates["use_starttls"] = _as_bool(body.get("use_starttls"))
    if "username" in body:
        username = str(body.get("username") or "").strip()
        if len(username) > 255 or any(ch in username for ch in "\r\n"):
            raise NotifyConfigError("SMTP 用户名格式不正确")
        updates["username"] = username
    if body.get("clear_password") is True:
        updates["password"] = ""
    elif "password" in body and body.get("password") is not None:
        password = str(body.get("password"))
        if password.strip():
            if len(password) > 512 or any(ch in password for ch in "\r\n"):
                raise NotifyConfigError("SMTP 密码格式不正确")
            updates["password"] = password
    if "from" in body:
        sender = str(body.get("from") or "").strip()
        cleaned = _clean_recipients([sender]) if sender else []
        if len(cleaned) != 1:
            raise NotifyConfigError("发件人邮箱格式不正确")
        if len(sender) > 320:
            raise NotifyConfigError("发件人地址过长")
        updates["from"] = sender
    if "to" in body:
        raw_to = body.get("to")
        if isinstance(raw_to, str):
            parts = [part.strip() for part in re.split(r"[,;\n]+", raw_to) if part.strip()]
            cleaned = _clean_recipients(parts)
        elif isinstance(raw_to, (list, tuple)):
            cleaned = _clean_recipients([str(item) for item in raw_to])
        else:
            cleaned = []
        if not cleaned:
            raise NotifyConfigError("收件人不能为空，且必须是有效邮箱地址")
        addresses = []
        for _name, addr in cleaned:
            if addr not in addresses:
                addresses.append(addr)
        updates["to"] = addresses
    if "subject_prefix" in body:
        prefix = str(body.get("subject_prefix") or "").strip()
        if len(prefix) > 100 or any(ch in prefix for ch in "\r\n"):
            raise NotifyConfigError("邮件主题前缀过长或包含非法字符")
        updates["subject_prefix"] = prefix
    if "send_analysis_followup" in body:
        updates["send_analysis_followup"] = _as_bool(body.get("send_analysis_followup"))

    merged = {**DEFAULT_EMAIL, **(current or {}), **updates}
    if bool(merged.get("use_ssl")) and bool(merged.get("use_starttls")):
        raise NotifyConfigError("use_ssl 与 use_starttls 不能同时启用")
    if merged.get("enabled"):
        error = _static_email_error(merged)
        if error:
            raise NotifyConfigError(f"启用邮件通知前请补全配置：{error}")
        ok, err = validate_email_config(merged)
        if not ok:
            raise NotifyConfigError(err)
    return updates


def _merge_alert_updates(body: dict, current: dict) -> dict:
    updates = {}
    if "enabled" in body:
        updates["enabled"] = _as_bool(body.get("enabled"))
    if "ignore_services" in body:
        raw = body.get("ignore_services")
        if isinstance(raw, str):
            items = [part.strip() for part in re.split(r"[,;\n]+", raw) if part.strip()]
        elif isinstance(raw, (list, tuple)):
            items = [str(item).strip() for item in raw if str(item).strip()]
        else:
            items = []
        deduped = []
        for item in items:
            if item not in deduped:
                deduped.append(item)
        updates["ignore_services"] = deduped
    if "cooldown_sec" in body and body.get("cooldown_sec") not in (None, ""):
        updates["cooldown_sec"] = _as_int(body.get("cooldown_sec"), "告警冷却时间", 0, 86400)
    if "max_alerts_per_hour" in body and body.get("max_alerts_per_hour") not in (None, ""):
        updates["max_alerts_per_hour"] = _as_int(
            body.get("max_alerts_per_hour"), "每小时告警上限", 1, 1000
        )
    if "log_lines" in body and body.get("log_lines") not in (None, ""):
        updates["log_lines"] = _as_int(body.get("log_lines"), "邮件日志行数", 1, 500)
    if "log_max_bytes" in body and body.get("log_max_bytes") not in (None, ""):
        updates["log_max_bytes"] = _as_int(
            body.get("log_max_bytes"), "日志最大字节数", 1024, 10_000_000
        )
    if "retention_days" in body and body.get("retention_days") not in (None, ""):
        updates["retention_days"] = _as_int(body.get("retention_days"), "数据保留天数", 1, 3650)
    if "send_analysis_followup" in body:
        updates["email"] = {
            "send_analysis_followup": _as_bool(body.get("send_analysis_followup")),
        }

    raw_analysis = body.get("analysis")
    if isinstance(raw_analysis, dict):
        current_analysis = (
            current.get("analysis") if isinstance(current.get("analysis"), dict) else {}
        )
        merged_analysis = {**DEFAULT_ALERTS["analysis"], **current_analysis}
        analysis_updates = {}
        if "enabled" in raw_analysis:
            analysis_updates["enabled"] = _as_bool(raw_analysis.get("enabled"))
        if "model" in raw_analysis:
            model = str(raw_analysis.get("model") or "").strip()
            if model and not MODEL_RE.fullmatch(model):
                raise NotifyConfigError("AI 分析模型名称格式不正确")
            analysis_updates["model"] = model
        if "effort" in raw_analysis:
            effort = str(raw_analysis.get("effort") or "").strip().lower()
            if effort in ("", "default"):
                effort = ""
            elif effort not in EFFORT_LEVELS:
                raise NotifyConfigError("AI 分析推理深度只能是 low/medium/high/xhigh/max 或留空")
            analysis_updates["effort"] = effort
        if "max_budget_usd" in raw_analysis and raw_analysis.get("max_budget_usd") not in (None, ""):
            analysis_updates["max_budget_usd"] = _as_float(
                raw_analysis.get("max_budget_usd"), "AI 分析预算", 0.0, 100.0
            )
        if "timeout_sec" in raw_analysis and raw_analysis.get("timeout_sec") not in (None, ""):
            analysis_updates["timeout_sec"] = _as_int(
                raw_analysis.get("timeout_sec"), "AI 分析超时", 5, 3600
            )
        if analysis_updates:
            merged_analysis.update(analysis_updates)
            updates["analysis"] = {**current_analysis, **analysis_updates}
    return updates


def _apply_updates(updates: dict, root: str = None) -> dict:
    path = config_path(root)
    try:
        changed = config_io.update_config_dict(path, updates)
    except config_io.ConfigIOError as exc:
        raise NotifyConfigError(str(exc), status_code=exc.status_code)
    payload = status_payload(root)
    payload["changed"] = changed
    return payload


def save_email(body: dict, root: str = None) -> dict:
    if not isinstance(body, dict):
        raise NotifyConfigError("请求体必须是 JSON 对象")
    cfg, _unused, config_error, _writable = _load_raw(root)
    if config_error:
        raise NotifyConfigError(f"配置文件读取失败：{config_error}", status_code=500)
    current = cfg.get("email") if isinstance(cfg.get("email"), dict) else {}
    updates = _merge_email_updates(body, current)
    if not updates:
        raise NotifyConfigError("没有需要保存的修改")
    return _apply_updates({"email": updates}, root)


def save_alerts(body: dict, root: str = None) -> dict:
    if not isinstance(body, dict):
        raise NotifyConfigError("请求体必须是 JSON 对象")
    cfg, _unused, config_error, _writable = _load_raw(root)
    if config_error:
        raise NotifyConfigError(f"配置文件读取失败：{config_error}", status_code=500)
    updates = _merge_alert_updates(body, cfg)
    if not updates:
        raise NotifyConfigError("没有需要保存的修改")
    return _apply_updates(updates, root)


class _ConfigShim:
    def __init__(self, root: str):
        self.root = root

    def resolve(self, path: str) -> str:
        if not path:
            return self.root
        if os.path.isabs(path):
            return os.path.normpath(path)
        return os.path.normpath(os.path.join(self.root, path))


async def test_email(overrides: dict = None, root: str = None,
                     subject: str = "测试邮件",
                     body_text: str = None) -> dict:
    cfg, _unused, config_error, _writable = _load_raw(root)
    if config_error:
        return {"sent": False, "dry_run": False, "error": config_error}
    current = cfg.get("email") if isinstance(cfg.get("email"), dict) else {}
    try:
        email_updates = _merge_email_updates(overrides or {}, current)
    except NotifyConfigError as exc:
        return {"sent": False, "dry_run": False, "error": str(exc)}
    merged_email = {**DEFAULT_EMAIL, **current, **email_updates}
    if not merged_email.get("enabled"):
        return {"sent": False, "dry_run": bool(merged_email.get("dry_run", True)),
                "error": "邮件通知未启用"}
    test_cfg = {**cfg, "email": merged_email}
    body_text = body_text or (
        "这是一封 DragonServer 邮件设置测试邮件。\n\n"
        "收到它说明 SMTP 配置可用。"
    )
    result = await send_notification(
        _ConfigShim(project_root(root)),
        test_cfg,
        f"settings-test-{int(time.time())}",
        "test",
        subject,
        body_text,
        timeout_sec=30,
    )
    return result
