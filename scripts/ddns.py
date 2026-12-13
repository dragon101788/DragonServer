#!/usr/bin/env python
"""阿里云 DNS 动态解析（DDNS）。

流程：
  1. 从多个公共服务查询本机公网 IPv4；
  2. 读取 config/aliyun.py 里 ddns.records 配置的记录，与当前 IP 比较；
  3. 有变化时调用 UpdateDomainRecord（记录不存在则 AddDomainRecord）；
  4. 回读记录校验，写入状态文件，按需发邮件通知。

常用命令：
  python scripts/ddns.py --check   # 只查看公网 IP 和当前解析，不修改
  python scripts/ddns.py           # 检查并在 IP 变化时更新（计划任务每 5 分钟跑）
"""

from __future__ import annotations

import argparse
import asyncio
import importlib.util
import ipaddress
import json
import os
import re
import sys
import time
import traceback
import urllib.error
import urllib.request
from typing import Optional

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from src import aliyun_dns  # noqa: E402

CONFIG_PATH = os.path.join(ROOT, "config", "aliyun.py")
LOG_PATH = os.path.join(ROOT, "log", "ddns", "ddns.log")
STATE_PATH = os.path.join(ROOT, "data", "ddns", "state.json")
LOCK_PATH = os.path.join(ROOT, "data", "ddns", ".ddns.lock")
LOCK_STALE_SEC = 900

IPV4_RE = re.compile(r"(?<!\d)(\d{1,3}(?:\.\d{1,3}){3})(?!\d)")
USER_AGENT = "DragonServer-DDNS/1.0"


class DdnsError(RuntimeError):
    pass


# ---------------------------------------------------------------- logging

def _log(message: str) -> None:
    line = f"{time.strftime('%Y-%m-%d %H:%M:%S')} {message}"
    try:
        os.makedirs(os.path.dirname(LOG_PATH), exist_ok=True)
        with open(LOG_PATH, "a", encoding="utf-8") as handle:
            handle.write(line + "\n")
    except OSError:
        pass
    if sys.stdout is not None:
        try:
            print(line, flush=True)
        except Exception:
            pass


def _redact(text: str, cfg: dict) -> str:
    for key in ("access_key", "secret_key", "security_token"):
        value = str(cfg.get(key) or "")
        if len(value) >= 6:
            text = text.replace(value, "***")
    return text


# ---------------------------------------------------------------- config

def _load_config_file(path: str) -> dict:
    if not os.path.exists(path):
        raise DdnsError(f"缺少配置文件: {path}")
    spec = importlib.util.spec_from_file_location("ddns_config", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)  # type: ignore[union-attr]
    cfg = getattr(module, "config", None)
    if not isinstance(cfg, dict):
        raise DdnsError(f"{path} 里没有 config 字典")
    return cfg


def load_config() -> dict:
    return _load_config_file(CONFIG_PATH)


def _ddns_config(cfg: dict) -> dict:
    value = cfg.get("ddns")
    return dict(value) if isinstance(value, dict) else {}


def _domain(cfg: dict) -> str:
    name = str(cfg.get("domain") or "").strip().lstrip("*.").strip(".")
    if name:
        return name
    for item in cfg.get("domains") or []:
        name = str(item).strip().lstrip("*.").strip(".")
        if name:
            return name
    return ""


def _credentials(cfg: dict) -> tuple[str, str, str]:
    access = os.environ.get("ALICLOUD_ACCESS_KEY") or str(cfg.get("access_key") or "")
    secret = os.environ.get("ALICLOUD_SECRET_KEY") or str(cfg.get("secret_key") or "")
    token = os.environ.get("ALICLOUD_SECURITY_TOKEN") or str(cfg.get("security_token") or "")
    return access.strip(), secret.strip(), token.strip()


# ---------------------------------------------------------------- public ip

# 绕过系统代理：本机可能开着 VPN/Clash，走代理会拿到代理出口 IP 而不是真实
# 公网 IP。宁可查询失败，也不能把域名指向错误的地址。
_DIRECT_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _fetch_text(url: str, timeout: float) -> str:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with _DIRECT_OPENER.open(request, timeout=timeout) as response:
        return response.read(8192).decode("utf-8", "replace")


def get_public_ip(cfg: dict) -> str:
    providers = [str(item).strip() for item in (cfg.get("ip_providers") or []) if str(item).strip()]
    if not providers:
        raise DdnsError("ip_providers 不能为空")
    timeout = float(cfg.get("http_timeout_sec") or 8)
    errors = []
    for url in providers:
        try:
            text = _fetch_text(url, timeout)
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            errors.append(f"{url}: {exc}")
            continue
        for match in IPV4_RE.finditer(text):
            try:
                address = ipaddress.IPv4Address(match.group(1))
            except ValueError:
                continue
            if address.is_global:
                return str(address)
        errors.append(f"{url}: 响应里没有公网 IPv4")
    raise DdnsError("无法获取公网 IP：" + "；".join(errors))


# ---------------------------------------------------------------- dns records

def _records(access: str, secret: str, token: str, domain: str) -> list[dict]:
    data = aliyun_dns.call(
        access,
        secret,
        "DescribeDomainRecords",
        {"DomainName": domain, "PageNumber": 1, "PageSize": 500},
        security_token=token,
    )
    raw = (data.get("DomainRecords") or {}).get("Record") or []
    return [item for item in raw if isinstance(item, dict)]


def find_records(records: list[dict], rr: str, rtype: str) -> list[dict]:
    return [
        item
        for item in records
        if str(item.get("RR") or "") == rr and str(item.get("Type") or "").upper() == rtype.upper()
    ]


def update_record(
    access: str,
    secret: str,
    token: str,
    record: dict,
    value: str,
) -> None:
    aliyun_dns.call(
        access,
        secret,
        "UpdateDomainRecord",
        {
            "RecordId": record.get("RecordId"),
            "RR": record.get("RR"),
            "Type": record.get("Type"),
            "Value": value,
            "TTL": record.get("TTL") or 600,
            "Line": record.get("Line") or "default",
        },
        security_token=token,
    )


def add_record(
    access: str,
    secret: str,
    token: str,
    domain: str,
    rr: str,
    rtype: str,
    value: str,
    ttl: int,
    line: str,
) -> None:
    aliyun_dns.call(
        access,
        secret,
        "AddDomainRecord",
        {
            "DomainName": domain,
            "RR": rr,
            "Type": rtype,
            "Value": value,
            "TTL": ttl,
            "Line": line,
        },
        security_token=token,
    )


# ---------------------------------------------------------------- state / lock

def load_state() -> dict:
    try:
        with open(STATE_PATH, "r", encoding="utf-8") as handle:
            value = json.load(handle)
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def save_state(state: dict) -> None:
    try:
        os.makedirs(os.path.dirname(STATE_PATH), exist_ok=True)
        tmp = STATE_PATH + ".tmp"
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(state, handle, ensure_ascii=False, indent=2)
        os.replace(tmp, STATE_PATH)
    except OSError as exc:
        _log(f"[state] 写入失败: {exc}")


def acquire_lock() -> bool:
    os.makedirs(os.path.dirname(LOCK_PATH), exist_ok=True)
    try:
        fd = os.open(LOCK_PATH, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        os.write(fd, str(os.getpid()).encode("ascii"))
        os.close(fd)
        return True
    except FileExistsError:
        pass
    try:
        age = time.time() - os.path.getmtime(LOCK_PATH)
    except OSError:
        age = 0
    if age <= LOCK_STALE_SEC:
        return False
    _log("[lock] 发现过期锁，自动清理")
    try:
        os.remove(LOCK_PATH)
    except OSError:
        return False
    return acquire_lock()


def release_lock() -> None:
    try:
        os.remove(LOCK_PATH)
    except OSError:
        pass


# ---------------------------------------------------------------- notify

def notify(cfg: dict, subject: str, body: str) -> None:
    try:
        from src.agent.notify import send_notification
        from src.supervisor.config import SupervisorConfig

        tm = SupervisorConfig()
        tm_cfg = tm.cfg()
        email_cfg = tm_cfg.get("email") or {}
        if not email_cfg.get("enabled"):
            return
        prefix = str(email_cfg.get("subject_prefix") or "[DragonServer]")

        class _ConfigShim:
            def resolve(self, path):
                return tm.resolve(path)

        result = asyncio.run(
            send_notification(
                _ConfigShim(), tm_cfg, "ddns", "ddns",
                f"{prefix} {subject}", _redact(body, cfg), timeout_sec=30,
            )
        )
        _log(f"[notify] {result}")
    except Exception as exc:  # 通知失败不影响解析更新
        _log(f"[notify] 邮件发送异常: {exc}")


def notify_failure(cfg: dict, detail: str) -> None:
    if not cfg.get("notify_on_failure"):
        return
    interval = int(cfg.get("failure_notify_interval_sec") or 21600)
    state = load_state()
    last = 0
    try:
        last = int(state.get("last_failure_notify") or 0)
    except (TypeError, ValueError):
        last = 0
    if last and time.time() - last < interval:
        _log("[notify] 失败邮件在冷却期内，跳过")
        return
    state["last_failure_notify"] = int(time.time())
    save_state(state)
    notify(
        cfg,
        "DDNS 更新失败",
        f"动态解析更新失败。\n\n时间：{time.strftime('%Y-%m-%d %H:%M:%S')}\n"
        f"域名：{cfg.get('domain')}\n原因：{detail}",
    )


# ---------------------------------------------------------------- commands

def command_check(cfg: dict, access: str, secret: str, token: str) -> int:
    ddns = _ddns_config(cfg)
    domain = _domain(cfg)
    ip = get_public_ip(ddns)
    print(f"公网 IPv4: {ip}")
    if not (access and secret):
        print("阿里云凭据: 未配置")
        return 2
    if not domain:
        print("域名: 未配置")
        return 2
    records = _records(access, secret, token, domain)
    for item in ddns.get("records") or []:
        rr = str(item.get("rr") or "@")
        rtype = str(item.get("type") or "A")
        matches = find_records(records, rr, rtype)
        if not matches:
            print(f"{rr} {rtype}: 记录不存在")
            continue
        for record in matches:
            mark = "（与公网 IP 一致）" if str(record.get("Value")) == ip else "（与公网 IP 不一致）"
            print(f"{rr} {rtype}: {record.get('Value')} TTL={record.get('TTL')} {mark}")
    return 0


def check_record(
    access: str,
    secret: str,
    token: str,
    domain: str,
    rr: str,
    rtype: str,
    ip: str,
    ttl: int,
    line: str,
) -> Optional[str]:
    """确保记录指向 ip；返回变化说明，未变化返回 None。"""
    records = _records(access, secret, token, domain)
    matches = find_records(records, rr, rtype)
    if not matches:
        _log(f"[dns] {rr} {rtype} 记录不存在，创建 -> {ip}")
        add_record(access, secret, token, domain, rr, rtype, ip, ttl, line)
        return f"{rr} {rtype}: (无) -> {ip}"

    record = matches[0]
    current = str(record.get("Value") or "")
    if current == ip:
        _log(f"[dns] {rr} {rtype} 已是 {ip}，无需更新")
        return None
    if len(matches) > 1:
        _log(f"[dns] 警告：{rr} {rtype} 有 {len(matches)} 条记录，只更新第一条")
    _log(f"[dns] {rr} {rtype} 更新 {current} -> {ip}")
    try:
        update_record(access, secret, token, record, ip)
    except aliyun_dns.AliyunDnsError as exc:
        # 并发情况下别人已经改成同一个值，视为成功。
        if exc.code == "DomainRecordDuplicate":
            _log("[dns] 目标值已存在（并发更新），视为成功")
        else:
            raise

    after = find_records(_records(access, secret, token, domain), rr, rtype)
    if not after or str(after[0].get("Value") or "") != ip:
        raise DdnsError(f"{rr} {rtype} 更新后回读校验失败")
    return f"{rr} {rtype}: {current} -> {ip}"


def command_sync(cfg: dict, access: str, secret: str, token: str) -> int:
    if not access or not secret:
        raise DdnsError("未配置阿里云 AccessKey（config/aliyun.py）")

    ddns = _ddns_config(cfg)
    domain = _domain(cfg)
    if not domain:
        raise DdnsError("domain 不能为空")
    targets = [item for item in (ddns.get("records") or []) if isinstance(item, dict)]
    if not targets:
        raise DdnsError("ddns.records 不能为空")

    ip = get_public_ip(ddns)
    _log(f"[ip] 公网 IPv4: {ip}")

    changes = []
    for item in targets:
        rr = str(item.get("rr") or "@")
        rtype = str(item.get("type") or "A").upper()
        ttl = int(item.get("ttl") or 600)
        line = str(item.get("line") or "default")
        change = check_record(access, secret, token, domain, rr, rtype, ip, ttl, line)
        if change:
            changes.append(change)

    state = load_state()
    state.update({
        "last_check": time.strftime("%Y-%m-%d %H:%M:%S"),
        "last_ip": ip,
        "domain": domain,
    })
    if changes:
        state["last_change"] = time.strftime("%Y-%m-%d %H:%M:%S")
        save_state(state)
        _log("[done] 解析已更新: " + "；".join(changes))
        if ddns.get("notify_on_change"):
            notify(
                ddns,
                "DDNS 解析已更新",
                f"公网 IP 变化，域名解析已更新。\n\n域名：{domain}\n"
                + "\n".join(changes)
                + f"\n时间：{time.strftime('%Y-%m-%d %H:%M:%S')}",
            )
    else:
        save_state(state)
        _log("[done] 解析无需更新")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="DragonServer 阿里云 DDNS")
    parser.add_argument("--check", action="store_true", help="只查看公网 IP 与当前解析，不修改")
    args = parser.parse_args()

    try:
        cfg = load_config()
    except Exception as exc:
        _log(f"[fatal] 读取配置失败: {exc}")
        return 1

    ddns = _ddns_config(cfg)
    if not ddns.get("enabled", True):
        _log("[config] ddns.enabled=false，跳过")
        return 0

    access, secret, token = _credentials(cfg)
    try:
        if args.check:
            return command_check(cfg, access, secret, token)

        if not acquire_lock():
            _log("[lock] 已有 DDNS 任务在运行，退出")
            return 0
        try:
            return command_sync(cfg, access, secret, token)
        finally:
            release_lock()
    except Exception as exc:
        message = _redact(str(exc), cfg)
        _log(f"[fatal] {message}")
        _log(_redact(traceback.format_exc(), cfg))
        notify_failure(ddns, message)
        return 1


if __name__ == "__main__":
    sys.exit(main())
