"""SSL 证书状态：给监管页/API 读取，不含私钥与 AccessKey。"""

from __future__ import annotations

import datetime as dt
import importlib.util
import os
from typing import Optional

import Resource

CONFIG_REL = os.path.join("config", "ssl_renew.py")


def _resolve(root: str, path: str) -> str:
    if not path:
        return root
    return os.path.normpath(path if os.path.isabs(path) else os.path.join(root, path))


def load_ssl_config(root: str = None) -> dict:
    root = os.path.abspath(root or Resource.get_executable_path())
    path = os.path.join(root, CONFIG_REL)
    if not os.path.exists(path):
        return {}
    try:
        spec = importlib.util.spec_from_file_location("ssl_renew_config_status", path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)  # type: ignore[union-attr]
        data = getattr(module, "config", {})
        return dict(data) if isinstance(data, dict) else {}
    except Exception:
        return {"_error": "配置读取失败"}


def cert_info(path: str) -> Optional[dict]:
    try:
        from cryptography import x509
        from cryptography.hazmat.primitives import hashes

        with open(path, "rb") as handle:
            cert = x509.load_pem_x509_certificate(handle.read())
        not_after = cert.not_valid_after_utc
        days = int(
            (not_after - dt.datetime.now(dt.timezone.utc)).total_seconds() // 86400
        )
        try:
            ext = cert.extensions.get_extension_for_class(
                x509.SubjectAlternativeName
            )
            sans = list(ext.value.get_values_for_type(x509.DNSName))
        except Exception:
            sans = []
        return {
            "not_after": not_after.isoformat(),
            "days_left": days,
            "domains": sans,
            "fingerprint": cert.fingerprint(hashes.SHA256()).hex(),
        }
    except Exception:
        return None


def ssl_status(task_scheduler=None, root: str = None) -> dict:
    root = os.path.abspath(root or Resource.get_executable_path())
    cfg = load_ssl_config(root)
    cert_path = _resolve(root, str(cfg.get("cert_file") or ""))
    task = None
    state = {}
    if task_scheduler is not None:
        try:
            task = task_scheduler.describe_task("ssl-renew")
            state = task_scheduler.get_state("ssl-renew")
        except Exception:
            task, state = None, {}
    access = os.environ.get("ALICLOUD_ACCESS_KEY") or str(cfg.get("access_key") or "")
    secret = os.environ.get("ALICLOUD_SECRET_KEY") or str(cfg.get("secret_key") or "")
    enabled = bool(task.get("enabled", cfg.get("enabled", True))) if task else bool(cfg.get("enabled", True))
    return {
        "enabled": enabled,
        "scheduled": bool(task and task.get("enabled", True)),
        "configured": bool(access and secret),
        "error": cfg.get("_error"),
        "domains": cfg.get("domains") or [],
        "cert_file": cert_path,
        "cert": cert_info(cert_path),
        "schedule": (task or {}).get("schedule") or cfg.get("schedule") or {},
        "schedule_text": (task or {}).get("schedule_text") or "",
        "next_run": (task or {}).get("next_run"),
        "job_running": bool((task or {}).get("running")),
        "last_run": state.get("last_run"),
        "last_result": state.get("last_result"),
        "last_exit_code": state.get("last_exit_code"),
        "last_message": state.get("last_error") or "",
        "last_success": state.get("last_success"),
        "task_id": "ssl-renew" if task else None,
    }
