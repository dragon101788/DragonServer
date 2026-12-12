#!/usr/bin/env python
"""Let's Encrypt 通配符证书自动续期（阿里云 DNS-01）。

流程：
  1. 调 tools/lego.exe 检查/续期证书；
  2. 校验新证书的域名、有效期、私钥匹配；
  3. 原子替换 config/certs 下的证书，保留上一版备份；
  4. 调 8804 监管 API 重启 DragonServer8900；
  5. 回连 8900 校验实际提供的证书指纹；
  6. 失败自动回滚 + 邮件告警。

常用命令：
  python scripts/ssl_renew.py --check      # 只看证书状态，不联网
  python scripts/ssl_renew.py --staging    # 用 Let's Encrypt 测试环境演练
  python scripts/ssl_renew.py              # 正式续期（计划任务每天跑这个）
  python scripts/ssl_renew.py --force      # 强制重新签发
"""

from __future__ import annotations

import argparse
import asyncio
import datetime as dt
import importlib.util
import json
import os
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import traceback
import urllib.error
import urllib.request
from typing import Optional

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

CONFIG_PATH = os.path.join(ROOT, "config", "ssl_renew.py")
LOG_PATH = os.path.join(ROOT, "log", "ssl", "renew.log")
STATE_PATH = os.path.join(ROOT, "data", "ssl", "state.json")
LOCK_PATH = os.path.join(ROOT, "data", "ssl", ".renew.lock")
TOKEN_HEADER = "x-supervisor-token"

STAGING_SERVER = "https://acme-staging-v02.api.letsencrypt.org/directory"
CREATE_NO_WINDOW = 0x08000000 if os.name == "nt" else 0


class RenewError(RuntimeError):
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

def load_config() -> dict:
    if not os.path.exists(CONFIG_PATH):
        raise RenewError(f"缺少配置文件: {CONFIG_PATH}")
    spec = importlib.util.spec_from_file_location("ssl_renew_config", CONFIG_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)  # type: ignore[union-attr]
    cfg = getattr(module, "config", None)
    if not isinstance(cfg, dict):
        raise RenewError("config/ssl_renew.py 里没有 config 字典")
    return cfg


def resolve(cfg: dict, key: str) -> str:
    path = str(cfg.get(key) or "")
    if not path:
        return ""
    if os.path.isabs(path):
        return os.path.normpath(path)
    return os.path.normpath(os.path.join(ROOT, path))


def _credentials(cfg: dict) -> tuple[str, str, str]:
    access = os.environ.get("ALICLOUD_ACCESS_KEY") or str(cfg.get("access_key") or "")
    secret = os.environ.get("ALICLOUD_SECRET_KEY") or str(cfg.get("secret_key") or "")
    token = os.environ.get("ALICLOUD_SECURITY_TOKEN") or str(cfg.get("security_token") or "")
    return access.strip(), secret.strip(), token.strip()


# ---------------------------------------------------------------- cert utils

def read_cert(path: str):
    from cryptography import x509

    with open(path, "rb") as handle:
        return x509.load_pem_x509_certificate(handle.read())


def read_key(path: str):
    from cryptography.hazmat.primitives import serialization

    with open(path, "rb") as handle:
        return serialization.load_pem_private_key(handle.read(), password=None)


def cert_sans(cert) -> list[str]:
    from cryptography import x509
    from cryptography.x509.oid import ExtensionOID

    try:
        ext = cert.extensions.get_extension_for_oid(
            ExtensionOID.SUBJECT_ALTERNATIVE_NAME
        )
        return [str(name).lower().rstrip(".") for name in ext.value.get_values_for_type(x509.DNSName)]
    except Exception:
        return []


def cert_fingerprint(cert) -> str:
    from cryptography.hazmat.primitives import hashes

    return cert.fingerprint(hashes.SHA256()).hex()


def cert_days_left(cert) -> int:
    not_after = getattr(cert, "not_valid_after_utc", None)
    if not_after is None:  # cryptography < 42
        not_after = cert.not_valid_after.replace(tzinfo=dt.timezone.utc)
    return int((not_after - dt.datetime.now(dt.timezone.utc)).total_seconds() // 86400)


def _covered(domain: str, sans: list[str]) -> bool:
    name = domain.lower().rstrip(".")
    if name in sans:
        return True
    if name.startswith("*."):
        return False
    parts = name.split(".", 1)
    return len(parts) == 2 and f"*.{parts[1]}" in sans


def validate_new_cert(cert, key, domains: list[str]) -> None:
    from cryptography.hazmat.primitives import serialization

    if cert_days_left(cert) < 0:
        raise RenewError("新证书已过期")
    sans = cert_sans(cert)
    missing = [d for d in domains if not _covered(d, sans)]
    if missing:
        raise RenewError(f"新证书域名不完整，缺少: {', '.join(missing)}")

    cert_pub = cert.public_key().public_bytes(
        serialization.Encoding.DER,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    key_pub = key.public_key().public_bytes(
        serialization.Encoding.DER,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    if cert_pub != key_pub:
        raise RenewError("新证书与私钥不匹配")


# ---------------------------------------------------------------- lego

def run_lego(cfg: dict, staging: bool, force: bool) -> tuple[str, str]:
    lego_exe = resolve(cfg, "lego_exe")
    if not os.path.exists(lego_exe):
        raise RenewError(f"找不到 lego: {lego_exe}")

    access, secret, security_token = _credentials(cfg)
    if not access or not secret:
        raise RenewError("未配置阿里云 AccessKey（config/ssl_renew.py 的 access_key/secret_key）")

    lego_path = resolve(cfg, "lego_path")
    if staging:
        lego_path += "-staging"

    domains = [str(x).strip() for x in (cfg.get("domains") or []) if str(x).strip()]
    if not domains:
        raise RenewError("domains 不能为空")
    cert_name = str(cfg.get("cert_name") or domains[0])
    email = str(cfg.get("email") or "").strip()
    if not email:
        raise RenewError("email 不能为空（ACME 注册邮箱）")

    env = os.environ.copy()
    env["ALICLOUD_ACCESS_KEY"] = access
    env["ALICLOUD_SECRET_KEY"] = secret
    if security_token:
        env["ALICLOUD_SECURITY_TOKEN"] = security_token
    if cfg.get("region_id"):
        env["ALICLOUD_REGION_ID"] = str(cfg["region_id"])

    command = [
        lego_exe, "run",
        "--path", lego_path,
        "--email", email,
        "--accept-tos",
        "--dns", "alidns",
        "--domains", ",".join(domains),
        "--cert.name", cert_name,
        "--key-type", str(cfg.get("key_type") or "RSA2048"),
        "--no-random-sleep",
    ]
    renew_days = int(cfg.get("renew_days") or 0)
    if renew_days > 0:
        command += ["--renew-days", str(renew_days)]
    if force:
        command += ["--renew-force"]
    if staging:
        command += ["--server", STAGING_SERVER]

    _log(f"[lego] 开始检查/续期: {', '.join(domains)}")
    try:
        proc = subprocess.run(
            command,
            cwd=ROOT,
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=600,
            creationflags=CREATE_NO_WINDOW,
        )
    except subprocess.TimeoutExpired as exc:
        raise RenewError("lego 执行超时（600 秒）") from exc

    output = _redact((proc.stdout or "") + (proc.stderr or ""), cfg)
    tail = output.strip()[-4000:]
    if tail:
        for line in tail.splitlines():
            _log(f"[lego] {line}")
    if proc.returncode != 0:
        raise RenewError(f"lego 退出码 {proc.returncode}: {tail[-800:]}")

    cert_path = os.path.join(lego_path, "certificates", f"{cert_name}.crt")
    key_path = os.path.join(lego_path, "certificates", f"{cert_name}.key")
    if not os.path.exists(cert_path) or not os.path.exists(key_path):
        raise RenewError(f"lego 未生成证书文件: {cert_path}")
    return cert_path, key_path


# ---------------------------------------------------------------- deploy

def _atomic_copy(src: str, dst: str, mode: Optional[int] = None) -> None:
    target_dir = os.path.dirname(dst)
    os.makedirs(target_dir, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{os.path.basename(dst)}.", dir=target_dir)
    os.close(fd)
    try:
        shutil.copyfile(src, tmp)
        if mode is not None:
            try:
                os.chmod(tmp, mode)
            except OSError:
                pass
        os.replace(tmp, dst)
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def deploy_files(cfg: dict, new_cert: str, new_key: str) -> dict:
    cert_target = resolve(cfg, "cert_file")
    key_target = resolve(cfg, "key_file")
    backup_root = resolve(cfg, "backup_dir")
    stamp = time.strftime("%Y%m%d-%H%M%S")
    backup_dir = os.path.join(backup_root, stamp)
    os.makedirs(backup_dir, exist_ok=True)

    backup = {"cert": None, "key": None, "dir": backup_dir}
    for label, target in (("cert", cert_target), ("key", key_target)):
        if os.path.exists(target):
            saved = os.path.join(backup_dir, os.path.basename(target))
            shutil.copy2(target, saved)
            backup[label] = saved

    _atomic_copy(new_cert, cert_target, 0o644)
    _atomic_copy(new_key, key_target, 0o600)
    _log(f"[deploy] 已部署: {cert_target}")
    return backup


def rollback_files(cfg: dict, backup: dict) -> None:
    cert_target = resolve(cfg, "cert_file")
    key_target = resolve(cfg, "key_file")
    for label, target in (("cert", cert_target), ("key", key_target)):
        saved = backup.get(label)
        if saved and os.path.exists(saved):
            _atomic_copy(saved, target)
        elif os.path.exists(target):
            try:
                os.remove(target)
            except OSError:
                pass
    _log(f"[deploy] 已回滚到备份: {backup.get('dir')}")


# ---------------------------------------------------------------- supervisor

def _supervisor_token() -> str:
    token = os.environ.get("DRAGON_SUPERVISOR_TOKEN")
    if token:
        return token.strip()
    path = os.path.join(ROOT, "config", "supervisor_token")
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return handle.read().strip()
    except OSError:
        return ""


def restart_service(cfg: dict) -> None:
    token = _supervisor_token()
    if not token:
        raise RenewError("找不到 supervisor token（config/supervisor_token）")
    base = str(cfg.get("supervisor_url") or "http://127.0.0.1:8804").rstrip("/")
    service = str(cfg.get("service") or "DragonServer8900")
    url = f"{base}/api/supervisor/services/{service}/action"
    payload = json.dumps({"action": "restart"}).encode("utf-8")
    request = urllib.request.Request(
        url,
        data=payload,
        method="POST",
        headers={"Content-Type": "application/json", TOKEN_HEADER: token},
    )
    _log(f"[restart] 重启 {service}")
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            data = json.loads(response.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:500]
        raise RenewError(f"监管 API 返回 {exc.code}: {detail}") from exc
    except (urllib.error.URLError, OSError) as exc:
        raise RenewError(f"无法连接监管 API: {exc}") from exc
    if not data.get("ok"):
        raise RenewError(f"监管 API 重启失败: {data}")


def probe_served_cert(cfg: dict):
    from cryptography import x509

    port = int(cfg.get("service_port") or 8900)
    domains = [str(x) for x in (cfg.get("domains") or []) if str(x)]
    sni = next((d for d in domains if not d.startswith("*.")), domains[0] if domains else "localhost")
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.check_hostname = False
    context.verify_mode = ssl.CERT_NONE
    with socket.create_connection(("127.0.0.1", port), timeout=5) as raw:
        with context.wrap_socket(raw, server_hostname=sni) as tls:
            der = tls.getpeercert(binary_form=True)
    return x509.load_der_x509_certificate(der)


def wait_for_served_cert(cfg: dict, expected_fp: str) -> None:
    timeout = int(cfg.get("restart_timeout_sec") or 90)
    deadline = time.time() + timeout
    last_error = None
    while time.time() < deadline:
        try:
            served = probe_served_cert(cfg)
            if cert_fingerprint(served) == expected_fp:
                _log("[verify] 8900 已提供新证书")
                return
            last_error = "8900 仍在提供旧证书"
        except Exception as exc:  # 启动过程中连接失败是正常的
            last_error = str(exc)
        time.sleep(2)
    raise RenewError(f"等待 8900 加载新证书超时: {last_error}")


# ---------------------------------------------------------------- notify

def notify(cfg: dict, success: bool, detail: str) -> None:
    enabled = cfg.get("notify_on_success" if success else "notify_on_failure")
    if not enabled:
        return
    try:
        from src.agent.notify import send_notification
        from src.supervisor.config import SupervisorConfig

        tm = SupervisorConfig()
        tm_cfg = tm.cfg()
        email_cfg = tm_cfg.get("email") or {}
        if not email_cfg.get("enabled"):
            return

        prefix = str(email_cfg.get("subject_prefix") or "[DragonServer]")
        subject = f"{prefix} SSL 证书续期{'成功' if success else '失败'}"
        body = _redact(detail, cfg)

        class _ConfigShim:
            def resolve(self, path):
                return tm.resolve(path)

        result = asyncio.run(
            send_notification(
                _ConfigShim(), tm_cfg, "ssl-renew", "ssl", subject, body, timeout_sec=30
            )
        )
        _log(f"[notify] {result}")
    except Exception as exc:
        _log(f"[notify] 邮件发送异常: {exc}")


# ---------------------------------------------------------------- state / lock

def write_state(cfg: dict, cert=None, extra: Optional[dict] = None) -> None:
    state = {"last_run": time.strftime("%Y-%m-%d %H:%M:%S")}
    if cert is not None:
        state.update({
            "not_after": cert.not_valid_after_utc.isoformat(),
            "days_left": cert_days_left(cert),
            "fingerprint": cert_fingerprint(cert),
            "domains": ",".join(cfg.get("domains") or []),
        })
    if extra:
        state.update(extra)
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
        pid = 0
        try:
            with open(LOCK_PATH, "r", encoding="ascii", errors="ignore") as handle:
                pid = int((handle.read() or "0").strip())
        except (OSError, ValueError):
            pid = 0
        alive = True
        if pid > 0:
            try:
                import psutil

                alive = psutil.pid_exists(pid)
            except Exception:
                alive = True
        try:
            age = time.time() - os.path.getmtime(LOCK_PATH)
        except OSError:
            age = 0
        # 任务被强杀（例如 8804 超时/手动停止）时 PID 已消失，应立即清理。
        if pid > 0 and not alive:
            _log("[lock] 上次续期进程已退出，清理残留锁")
        elif age <= 7200:
            return False
        else:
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


# ---------------------------------------------------------------- commands

def command_check(cfg: dict) -> int:
    cert_target = resolve(cfg, "cert_file")
    print(f"部署证书: {cert_target}")
    code = 0
    if not os.path.exists(cert_target):
        print("  状态: 不存在")
        code = 2
    else:
        cert = read_cert(cert_target)
        days = cert_days_left(cert)
        print(f"  域名: {', '.join(cert_sans(cert))}")
        print(f"  到期: {cert.not_valid_after_utc.isoformat()}")
        print(f"  剩余: {days} 天")
        print(f"  指纹: {cert_fingerprint(cert)[:16]}…")
        if days < 0:
            print("  状态: 已过期")
            code = 2

    lego_cert = os.path.join(resolve(cfg, "lego_path"), "certificates",
                             f"{cfg.get('cert_name') or (cfg.get('domains') or ['cert'])[0]}.crt")
    print(f"lego 证书: {lego_cert}")
    if os.path.exists(lego_cert):
        cert = read_cert(lego_cert)
        print(f"  到期: {cert.not_valid_after_utc.isoformat()}（剩余 {cert_days_left(cert)} 天）")
    else:
        print("  状态: 尚未签发")
    return code


def command_renew(cfg: dict, args) -> int:
    access, secret, _ = _credentials(cfg)
    if not access or not secret:
        _log("[config] 尚未填写阿里云 AccessKey，跳过续期。请编辑 config/ssl_renew.py")
        return 3

    cert_path, key_path = run_lego(cfg, staging=args.staging, force=args.force)
    new_cert = read_cert(cert_path)
    new_key = read_key(key_path)
    domains = [str(x).strip() for x in (cfg.get("domains") or []) if str(x).strip()]
    validate_new_cert(new_cert, new_key, domains)

    _log(
        f"[cert] 新证书: {', '.join(cert_sans(new_cert))}，"
        f"到期 {new_cert.not_valid_after_utc.date()}（剩余 {cert_days_left(new_cert)} 天）"
    )

    if args.staging:
        _log("[staging] 演练证书不部署、不重启；DNS-01 与 AccessKey 已验证通过")
        return 0

    cert_target = resolve(cfg, "cert_file")
    deployed = read_cert(cert_target) if os.path.exists(cert_target) else None
    expected_fp = cert_fingerprint(new_cert)
    if deployed is not None and cert_fingerprint(deployed) == expected_fp and not args.force:
        _log("[cert] 证书未变化，无需部署")
        write_state(cfg, deployed, {"result": "unchanged"})
        return 0

    backup = deploy_files(cfg, cert_path, key_path)
    if args.no_restart:
        _log("[restart] --no-restart：跳过重启，8900 将在下次重启后加载新证书")
        write_state(cfg, new_cert, {"result": "deployed_no_restart"})
        return 0

    try:
        restart_service(cfg)
        wait_for_served_cert(cfg, expected_fp)
    except Exception as exc:
        _log(f"[error] 部署后重启/校验失败: {exc}")
        rollback_files(cfg, backup)
        try:
            restart_service(cfg)
            _log("[rollback] 已用旧证书重启 8900")
        except Exception as restart_exc:
            _log(f"[rollback] 旧证书重启也失败，需要人工检查: {restart_exc}")
        notify(cfg, False, f"证书部署失败，已回滚。\n\n时间：{time.strftime('%Y-%m-%d %H:%M:%S')}\n"
                           f"原因：{exc}\n备份：{backup.get('dir')}")
        return 1

    write_state(cfg, new_cert, {
        "result": "renewed",
        "last_success": time.strftime("%Y-%m-%d %H:%M:%S"),
        "backup_dir": backup.get("dir"),
    })
    _log("[done] 续期完成，8900 已加载新证书")
    notify(cfg, True, (
        f"SSL 证书已更新并生效。\n\n"
        f"域名：{', '.join(cert_sans(new_cert))}\n"
        f"到期：{new_cert.not_valid_after_utc.date()}（剩余 {cert_days_left(new_cert)} 天）\n"
        f"指纹：{expected_fp}\n"
        f"部署：{cert_target}\n"
        f"服务：{cfg.get('service')}（已验证新证书）\n"
        f"备份：{backup.get('dir')}\n"
        f"时间：{time.strftime('%Y-%m-%d %H:%M:%S')}"
    ))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="DragonServer SSL 自动续期")
    parser.add_argument("--check", action="store_true", help="只检查证书状态")
    parser.add_argument("--staging", action="store_true", help="使用 Let's Encrypt 测试环境")
    parser.add_argument("--force", action="store_true", help="强制重新签发")
    parser.add_argument("--no-restart", action="store_true", help="部署后不重启服务")
    args = parser.parse_args()

    try:
        cfg = load_config()
    except Exception as exc:
        _log(f"[fatal] 读取配置失败: {exc}")
        return 1

    if not cfg.get("enabled", True):
        _log("[config] enabled=false，跳过")
        return 0

    if args.check:
        try:
            return command_check(cfg)
        except Exception as exc:
            _log(f"[fatal] 检查失败: {exc}")
            return 1

    if not acquire_lock():
        _log("[lock] 已有续期任务在运行，退出")
        return 0

    try:
        return command_renew(cfg, args)
    except Exception as exc:
        _log(f"[fatal] {exc}")
        _log(traceback.format_exc())
        notify(cfg, False, f"续期任务失败。\n\n时间：{time.strftime('%Y-%m-%d %H:%M:%S')}\n原因：{exc}")
        return 1
    finally:
        release_lock()


if __name__ == "__main__":
    sys.exit(main())
