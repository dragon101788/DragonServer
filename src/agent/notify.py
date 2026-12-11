"""SMTP 邮件通知：dry-run、校验、有限重试。"""

import asyncio
import os
import re
import smtplib
import ssl
import time
import uuid
from email.message import EmailMessage
from email.utils import getaddresses, formatdate

from .events import redact

TRANSIENT_ERRORS = (OSError, TimeoutError)


def _email_cfg(cfg):
    return (cfg or {}).get("email") or {}


def _clean_recipients(raw):
    if not raw:
        return []
    if isinstance(raw, str):
        raw = [raw]
    result = []
    for name, addr in getaddresses([str(item) for item in raw]):
        if "\r" in addr or "\n" in addr or "\r" in (name or "") or "\n" in (name or ""):
            continue
        if addr and "@" in addr:
            result.append((name, addr))
    return result


def _smtp_password(email_cfg):
    return os.environ.get("DRAGON_SMTP_PASSWORD") or email_cfg.get("password") or ""


def validate_email_config(email_cfg):
    if not email_cfg.get("enabled"):
        return False, "邮件通知未启用"
    if bool(email_cfg.get("dry_run", True)):
        return True, ""
    host = str(email_cfg.get("host") or "").strip()
    if not host:
        return False, "未配置 SMTP host"
    if bool(email_cfg.get("use_ssl")) and bool(email_cfg.get("use_starttls")):
        return False, "use_ssl 与 use_starttls 不能同时启用"
    try:
        port = int(email_cfg.get("port") or (465 if email_cfg.get("use_ssl") else 587))
    except (TypeError, ValueError):
        return False, "SMTP 端口无效"
    if not 1 <= port <= 65535:
        return False, "SMTP 端口无效"
    if not str(email_cfg.get("from") or "").strip():
        return False, "未配置发件人 from"
    if not _clean_recipients(email_cfg.get("to")):
        return False, "未配置有效收件人"
    return True, ""


def notification_status(cfg, email_cfg):
    ok, error = validate_email_config(email_cfg)
    recipients = _clean_recipients(email_cfg.get("to"))
    return {
        "enabled": bool((cfg or {}).get("enabled")),
        "email_enabled": bool(email_cfg.get("enabled")),
        "dry_run": bool(email_cfg.get("dry_run", True)),
        "configured": ok,
        "error": error,
        "recipient_count": len(recipients),
    }


def _write_eml(config, incident_id, tag, message):
    folder = config.resolve("log/notifications")
    os.makedirs(folder, exist_ok=True)
    safe_id = re.sub(r"[^A-Za-z0-9_-]", "", str(incident_id))[:40] or "incident"
    safe_tag = re.sub(r"[^A-Za-z0-9_-]", "", str(tag))[:20] or "mail"
    path = os.path.join(
        folder,
        f"{safe_id}-{safe_tag}-{int(time.time())}-{uuid.uuid4().hex[:6]}.eml",
    )
    with open(path, "xb") as handle:
        handle.write(message.as_bytes())
    return path


def _build_message(email_cfg, subject, body, recipients):
    msg = EmailMessage()
    prefix = str(email_cfg.get("subject_prefix") or "[DragonServer]").strip()
    subject = f"{prefix} {subject}".strip()
    msg["Subject"] = redact(subject)[:500]
    msg["From"] = str(email_cfg.get("from") or "").strip() or "dry-run@localhost"
    msg["To"] = ", ".join(addr for _, addr in recipients) or "dry-run@localhost"
    msg["Date"] = formatdate(localtime=True)
    msg.set_content(redact(body))
    return msg


def _send_sync(email_cfg, message):
    host = str(email_cfg.get("host") or "").strip()
    use_ssl = bool(email_cfg.get("use_ssl"))
    port = int(email_cfg.get("port") or (465 if use_ssl else 587))
    context = ssl.create_default_context()

    if use_ssl:
        smtp = smtplib.SMTP_SSL(host, port, timeout=15, context=context)
    else:
        smtp = smtplib.SMTP(host, port, timeout=15)
    try:
        smtp.ehlo()
        if bool(email_cfg.get("use_starttls")):
            smtp.starttls(context=context)
            smtp.ehlo()
        username = str(email_cfg.get("username") or "").strip()
        password = _smtp_password(email_cfg)
        if username:
            smtp.login(username, password)
        smtp.send_message(message)
    finally:
        try:
            smtp.quit()
        except Exception:
            try:
                smtp.close()
            except Exception:
                pass


def _send_with_retry(email_cfg, message, retries=3):
    last_error = None
    for attempt in range(max(1, retries)):
        try:
            _send_sync(email_cfg, message)
            return None
        except (smtplib.SMTPAuthenticationError, smtplib.SMTPRecipientsRefused) as exc:
            return redact(str(exc))[:500]
        except Exception as exc:
            last_error = exc
            if attempt + 1 >= retries:
                break
            time.sleep(min(8, 2 ** attempt))
    return redact(str(last_error) or "SMTP 发送失败")[:500]


async def send_notification(config, cfg, incident_id, tag, subject, body,
                            timeout_sec=60):
    """返回 {sent, dry_run, path, error}；不抛异常。"""
    email_cfg = _email_cfg(cfg)
    ok, error = validate_email_config(email_cfg)
    if not ok:
        return {"sent": False, "dry_run": False, "error": error}

    recipients = _clean_recipients(email_cfg.get("to"))
    message = _build_message(email_cfg, subject, body, recipients)
    if bool(email_cfg.get("dry_run", True)):
        try:
            path = _write_eml(config, incident_id, tag, message)
            return {"sent": False, "dry_run": True, "path": path, "error": None}
        except Exception as exc:
            return {"sent": False, "dry_run": True,
                    "error": redact(str(exc))[:500]}

    try:
        error = await asyncio.wait_for(
            asyncio.to_thread(_send_with_retry, email_cfg, message),
            timeout=timeout_sec,
        )
    except asyncio.TimeoutError:
        error = "SMTP 发送超时"
    if error:
        return {"sent": False, "dry_run": False, "error": error}
    return {"sent": True, "dry_run": False, "error": None}


def format_alert_body(incident, log_text, launcher_url, log_lines=30):
    details = incident.get("details") or {}
    lines = [
        "DragonServer 服务异常",
        "",
        f"服务：{incident.get('service')}",
        f"事件类型：{incident.get('kind')}",
        f"时间：{time.strftime('%Y-%m-%d %H:%M:%S', time.localtime((incident.get('created_at') or 0) / 1000))}",
        f"事件 ID：{incident.get('id')}",
    ]
    if details.get("exit_code") is not None:
        lines.append(f"退出码：{details.get('exit_code')}")
    if details.get("uptime_sec") is not None:
        lines.append(f"运行时长：{int(details.get('uptime_sec') or 0)} 秒")
    if details.get("restart_count") is not None:
        lines.append(f"重启计数：{details.get('restart_count')}")
    lines.extend([
        "",
        f"最近日志（脱敏，最后 {int(log_lines)} 行）：",
        *(str(log_text or "").splitlines()[-int(log_lines):]),
        "",
        "AI 正在做初步分析；分析完成后会再发送一封分析邮件。",
        f"在启动器中处理（需要登录）：{launcher_url}",
    ])
    return redact("\n".join(lines))


def format_analysis_body(incident, analysis, launcher_url):
    lines = [
        "DragonServer 服务异常分析",
        "",
        f"服务：{incident.get('service')}",
        f"事件 ID：{incident.get('id')}",
        f"严重程度：{analysis.get('severity')}",
        f"摘要：{analysis.get('summary')}",
        "",
        "可能原因：",
    ]
    for item in (analysis.get("likely_causes") or [])[:3]:
        lines.append(
            f"- {item.get('cause')}（置信度：{item.get('confidence')}）"
        )
        for evidence in (item.get("evidence") or [])[:3]:
            lines.append(f"  证据：{evidence}")
    lines.append("")
    lines.append("建议动作（仅供参考，不会自动执行）：")
    for item in (analysis.get("recommended_actions") or [])[:5]:
        lines.append(
            f"- {item.get('action')}（风险：{item.get('risk')}）：{item.get('reason')}"
        )
    questions = analysis.get("questions_for_owner") or []
    if questions:
        lines.append("")
        lines.append("需要你确认：")
        for question in questions[:5]:
            lines.append(f"- {question}")
    lines.extend([
        "",
        f"在启动器中处理（需要登录）：{launcher_url}",
    ])
    return redact("\n".join(lines))
