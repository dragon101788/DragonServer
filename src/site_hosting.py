"""每用户静态站点托管（<slug>.<domain>）。

边界：
- 只提供静态文件（GET/HEAD），不执行任何服务端代码。
- 源目录必须落在该用户 WebDAV 映射内；普通用户只允许主目录。
- 站点以独立 Host 提供，和主站不同源，避免用户脚本读取主站登录态。
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import mimetypes
import os
import re
import secrets
import stat
import threading
import time
from urllib.parse import parse_qs, quote, unquote, urlsplit, urlunsplit

from fastapi import HTTPException
from starlette.datastructures import Headers
from starlette.requests import Request
from starlette.responses import (
    FileResponse,
    JSONResponse,
    PlainTextResponse,
    RedirectResponse,
    Response,
)

import src.account as account
import src.webdav.WebdavService as WebdavService
import src.vfs_service as vfs_service
import src.user_service as user_service
from src.config import PythonConfig
from src.webdav.Thumb import ResponseThumb

DEFAULT_CONFIG = {
    "enabled": True,
    "domain": "",
    # 本机/局域网自测用；生产环境保持 ["localhost"] 也不会影响主域名。
    "test_domains": ["localhost"],
    "public_scheme": "https",
    "public_port": 0,
    "force_https": True,
    "reserved_subdomains": [
        "api", "admin", "administrator", "mail", "smtp", "pop", "imap",
        "ftp", "ns", "ns1", "ns2", "dns", "mx", "autodiscover", "autoconfig",
        "apps", "app", "status", "monitor", "cdn", "static", "assets", "files",
        "chat", "webdav", "usermanager", "launcher", "supervisor", "root",
        "share", "localhost", "test",
    ],
    "default_source": "/网站",
    "allow_root": True,
    "password_iterations": 260000,
    "cache_asset_seconds": 300,
    "max_slug_length": 63,
    # 主站根路径 GET / 的跳转目标：站内路径或完整 http/https 地址。
    "root_redirect": "/files/",
}

config_obj = PythonConfig("config/site_hosting.py", default_config=DEFAULT_CONFIG)

SITE_FILE = "site.json"
SITE_LOCK = threading.RLock()
_SITES_CACHE: dict = {"at": 0.0, "map": {}}
_SITES_CACHE_TTL = 5.0
_AUTH_CACHE: dict[str, float] = {}
_AUTH_CACHE_TTL = 300.0
DEFAULT_SITE = {
    "slug": "",
    "enabled": False,
    "source": DEFAULT_CONFIG["default_source"],
    "entry": "index.html",
    "spa_fallback": False,
    "visibility": "public",
    "password_hash": "",
    "vfs_roots": [],
    "updated_at": 0,
}

DNS_LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
BLOCKED_NAMES = {
    ".git", ".env", ".dragon.json", "webdav.py", "profile.json",
    "agent.db", "agent.db-wal", "agent.db-shm", "site.json",
}
BLOCKED_SUFFIXES = (".db-wal", ".db-shm")
MIME_OVERRIDES = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".map": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".wasm": "application/wasm",
    ".webmanifest": "application/manifest+json",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
}


def _cfg(key: str):
    value = config_obj.get(key, DEFAULT_CONFIG.get(key))
    return value


def domain() -> str:
    return str(_cfg("domain") or "").strip().strip(".").lower()


def enabled() -> bool:
    return bool(_cfg("enabled")) and bool(domain())


def managed_domains() -> list[str]:
    domains = []
    main = domain()
    if main:
        domains.append(main)
    for item in _cfg("test_domains") or []:
        text = str(item or "").strip().strip(".").lower()
        if text and text not in domains:
            domains.append(text)
    return domains


def main_hosts() -> set[str]:
    hosts = set()
    main = domain()
    if main:
        # 主站只使用裸域名；www 留给用户站点（用户名 www）。
        hosts.add(main)
    hosts.add("localhost")
    hosts.add("127.0.0.1")
    hosts.add("::1")
    return hosts


def reserved_subdomains() -> set[str]:
    return {str(item).strip().lower() for item in (_cfg("reserved_subdomains") or [])}


def public_scheme(for_domain: str | None = None) -> str:
    target = (for_domain or domain()).lower()
    if target in ("localhost", "127.0.0.1", "::1"):
        return "http"
    scheme = str(_cfg("public_scheme") or "https").lower()
    return scheme if scheme in ("http", "https") else "https"


def public_port() -> int:
    try:
        return int(_cfg("public_port") or 0)
    except (TypeError, ValueError):
        return 0


def root_redirect_target() -> str:
    return str(_cfg("root_redirect") or "").strip() or "/files/"


def _is_site_relative_target(target: str) -> bool:
    return target.startswith("/") and not target.startswith("//") and not target.startswith("/\\")


def validate_root_redirect(value) -> str:
    """校验主站根路径跳转目标，返回归一化后的配置值。"""
    target = str(value or "").strip()
    if not target:
        return "/files/"
    if len(target) > 500 or any(ch in target for ch in "\r\n\x00\\"):
        raise ValueError("主站根路径跳转目标格式不正确")
    try:
        parsed = urlsplit(target)
    except ValueError:
        raise ValueError("主站根路径跳转目标格式不正确") from None
    if _is_site_relative_target(target):
        if parsed.path in ("", "/"):
            raise ValueError("主站根路径跳转目标不能是根路径本身，否则会循环跳转")
        return target
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("主站根路径跳转目标必须是站内路径或 http/https 地址")
    if parsed.path in ("", "/") and (parsed.hostname or "").lower().rstrip(".") in main_hosts():
        raise ValueError("主站根路径跳转目标不能指回主站根路径，否则会循环跳转")
    return target


def _host_port(value: str, scheme: str) -> tuple[str, int]:
    text = str(value or "").split(",")[0].strip().lower()
    default_port = 443 if scheme == "https" else 80
    if text.startswith("["):
        end = text.find("]")
        if end < 0:
            return text, default_port
        rest = text[end + 1:]
        if rest.startswith(":") and rest[1:].isdigit():
            return text[: end + 1], int(rest[1:])
        return text[: end + 1], default_port
    if ":" in text:
        host, _, raw_port = text.rpartition(":")
        if raw_port.isdigit():
            return host.rstrip("."), int(raw_port)
    return text.rstrip("."), default_port


def main_root_location(host_header: str, scheme: str, query: str = "") -> str:
    """计算 GET / 的跳转地址；目标为当前根路径或非法时回退 /files/，避免循环。"""
    target = root_redirect_target()
    try:
        parsed = urlsplit(target)
    except ValueError:
        return "/files/"
    location = target
    if _is_site_relative_target(target):
        if parsed.path in ("", "/"):
            return "/files/"
    else:
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            return "/files/"
        target_port = parsed.port or (443 if parsed.scheme == "https" else 80)
        if parsed.path in ("", "/") and _host_port(host_header, scheme) == (
            (parsed.hostname or "").lower().rstrip("."),
            target_port,
        ):
            return "/files/"
    if query and not parsed.query:
        location = urlunsplit((parsed.scheme, parsed.netloc, parsed.path or "/", query, parsed.fragment))
    return location


def is_test_host(host: str) -> bool:
    """*.localhost 等测试域强制走 HTTP，方便本机回归测试。"""
    host = _normalize_host(host)
    for item in _cfg("test_domains") or []:
        text = str(item or "").strip().strip(".").lower()
        if text and (host == text or host.endswith("." + text)):
            return True
    return False


def https_redirect(scope, host: str) -> str | None:
    if not bool(_cfg("force_https")) or scope.get("scheme") != "http":
        return None
    if is_test_host(host) or public_scheme() != "https":
        return None
    hostname = _normalize_host(host)
    try:
        port = int(_cfg("public_port") or 0)
    except (TypeError, ValueError):
        port = 0
    authority = hostname + (f":{port}" if port not in (0, 80, 443) else "")
    path = str(scope.get("path") or "/")
    query = scope.get("query_string", b"").decode("latin-1")
    location = f"https://{authority}{quote(path, safe='/')}"
    if query:
        location += f"?{query}"
    return location


def _normalize_host(host: str) -> str:
    text = str(host or "").split(",")[0].strip().lower()
    if text.startswith("["):
        return text
    return text.split(":")[0].rstrip(".")


def match_site_host(host: str) -> tuple[bool, str | None]:
    """返回 (是否用户站点 Host, 用户站点标签或 None)。

    主域名/主域名 www/本地回环返回 (False, None)，继续走主应用；
    任何 *.domain 都视为用户站点，未知/保留/多级标签返回 (True, None) 并 404。
    """
    host = _normalize_host(host)
    if not host or host in main_hosts():
        return False, None
    if host.replace(".", "").isdigit():
        return False, None
    for item in managed_domains():
        suffix = "." + item
        if host == item or not host.endswith(suffix):
            continue
        label = host[: -len(suffix)]
        if not label or "." in label:
            return True, None
        if label in reserved_subdomains() or not DNS_LABEL_RE.match(label):
            return True, None
        return True, label
    return False, None


# ---------------- 用户与站点配置 ----------------

def _user_dir(username: str) -> str:
    return os.path.join(account.ACCOUNT_DIR, username)


def user_exists(username: str) -> bool:
    try:
        name = account.validate_username(username)
    except ValueError:
        return False
    return os.path.isfile(os.path.join(_user_dir(name), "profile.json"))


def _site_path(username: str) -> str:
    return os.path.join(_user_dir(username), SITE_FILE)


def _read_site_raw(username: str) -> dict:
    try:
        with open(_site_path(username), "r", encoding="utf-8") as handle:
            data = json.load(handle)
        if isinstance(data, dict):
            return data
    except (OSError, ValueError):
        pass
    return {}


def _normalize_vfs_roots(value) -> list[str]:
    """站点可访问的虚拟目录白名单（"/" 或 "/<虚拟目录名>"）。"""
    if not isinstance(value, (list, tuple)):
        return []
    result: list[str] = []
    for item in value:
        if not isinstance(item, str):
            continue
        text = "/" + "/".join(part for part in item.replace("\\", "/").split("/") if part)
        if text not in result:
            result.append(text)
    return result


def _public_config(username: str, data: dict | None = None) -> dict:
    data = data if data is not None else _read_site_raw(username)
    slug = str(data.get("slug") or default_slug(username))
    status = site_status(username, data, slug)
    host = f"{slug}.{domain()}" if domain() else ""
    try:
        port = int(_cfg("public_port") or 0)
    except (TypeError, ValueError):
        port = 0
    authority = host + (f":{port}" if host and port not in (0, 80, 443) else "")
    return {
        "username": username,
        "slug": slug,
        "host": host,
        "url": f"{public_scheme()}://{authority}/" if authority else "",
        "enabled": bool(data.get("enabled", False)),
        "source": str(data.get("source") or DEFAULT_SITE["source"]),
        "entry": str(data.get("entry") or DEFAULT_SITE["entry"]),
        "spa_fallback": bool(data.get("spa_fallback", False)),
        "visibility": str(data.get("visibility") or "public"),
        "has_password": bool(data.get("password_hash")),
        "vfs_roots": _normalize_vfs_roots(data.get("vfs_roots")),
        "updated_at": int(data.get("updated_at") or 0),
        **status,
    }


def public_site(username: str) -> dict:
    return _public_config(username)


def list_sites() -> list[dict]:
    items = [public_site(entry.name) for entry in _site_users()]
    items.sort(key=lambda item: item.get("username", "").lower())
    return items


def load_site(username: str) -> dict:
    data = _read_site_raw(username)
    merged = dict(DEFAULT_SITE)
    merged.update({key: value for key, value in data.items() if key in DEFAULT_SITE})
    if not merged.get("slug"):
        merged["slug"] = default_slug(username)
    return merged


def default_slug(username: str) -> str:
    text = str(username or "").strip().lower()
    text = re.sub(r"[^a-z0-9-]+", "-", text).strip("-")
    text = re.sub(r"-{2,}", "-", text)[: int(_cfg("max_slug_length") or 63)]
    text = text.strip("-")
    if not text or text in reserved_subdomains() or not DNS_LABEL_RE.match(text):
        text = "site"
    return text


def _site_users():
    """只把有 profile.json 的账号当作站点所有者，跳过 __pycache__ 等目录。"""
    try:
        entries = list(os.scandir(account.ACCOUNT_DIR))
    except OSError:
        return []
    users = []
    for entry in entries:
        if not entry.is_dir() or entry.name.startswith((".", "_")):
            continue
        if os.path.isfile(os.path.join(entry.path, "profile.json")):
            users.append(entry)
    return users


def _all_sites() -> dict[str, tuple[str, dict]]:
    """返回 slug -> (username, site dict)，用于 Host 反查。"""
    now = time.time()
    with SITE_LOCK:
        cached = _SITES_CACHE["map"]
        if cached and now - float(_SITES_CACHE["at"]) < _SITES_CACHE_TTL:
            return cached
    result: dict[str, tuple[str, dict]] = {}
    for entry in _site_users():
        try:
            data = _read_site_raw(entry.name)
        except Exception:
            continue
        slug = str(data.get("slug") or default_slug(entry.name)).lower()
        if slug and slug not in result:
            result[slug] = (entry.name, data)
    with SITE_LOCK:
        _SITES_CACHE["map"] = result
        _SITES_CACHE["at"] = now
    return result


def resolve_slug(label: str) -> str | None:
    label = str(label or "").lower()
    if not label:
        return None
    direct = _all_sites().get(label)
    return direct[0] if direct else None


def unique_slug(username: str, preferred: str) -> str:
    base = re.sub(r"[^a-z0-9-]+", "-", str(preferred or "").lower()).strip("-")
    base = re.sub(r"-{2,}", "-", base)[: int(_cfg("max_slug_length") or 63)].strip("-")
    if not base or not DNS_LABEL_RE.match(base) or base in reserved_subdomains():
        base = "site"
    used = {slug for slug, (owner, _data) in _all_sites().items() if owner != username}
    if base not in used:
        return base
    for index in range(2, 100):
        suffix = f"-{index}"
        candidate = f"{base[: max(1, 63 - len(suffix))].rstrip('-')}{suffix}"
        if candidate not in used:
            return candidate
    return f"{base[:50]}-{secrets.token_hex(3)}"


def _save_site(username: str, data: dict) -> dict:
    path = _site_path(username)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    payload = dict(DEFAULT_SITE)
    payload.update({key: value for key, value in data.items() if key in DEFAULT_SITE})
    payload["slug"] = str(payload.get("slug") or default_slug(username))
    payload["updated_at"] = int(time.time())
    temp = f"{path}.{os.getpid()}.tmp"
    with open(temp, "w", encoding="utf-8") as handle:
        json.dump(payload, handle, ensure_ascii=False, indent=2)
    os.replace(temp, path)
    with SITE_LOCK:
        _SITES_CACHE["at"] = 0.0
    return payload


# ---------------- 密码 ----------------

def hash_password(password: str) -> str:
    iterations = int(_cfg("password_iterations") or 260000)
    salt = secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac(
        "sha256", str(password).encode("utf-8"), bytes.fromhex(salt), iterations
    ).hex()
    return f"pbkdf2_sha256${iterations}${salt}${digest}"


def verify_password(password: str, stored: str) -> bool:
    try:
        algorithm, iterations, salt, digest = str(stored).split("$", 3)
        if algorithm != "pbkdf2_sha256":
            return False
        actual = hashlib.pbkdf2_hmac(
            "sha256", str(password).encode("utf-8"), bytes.fromhex(salt), int(iterations)
        ).hex()
        return hmac.compare_digest(actual, digest)
    except (ValueError, TypeError):
        return False


# ---------------- 路径边界 ----------------

def _within(base: str, target: str) -> bool:
    base = os.path.normcase(os.path.abspath(base))
    target = os.path.normcase(os.path.abspath(target))
    return target == base or target.startswith(base + os.sep)


def _is_reparse_point(path: str) -> bool:
    if os.name != "nt":
        return os.path.islink(path)
    try:
        info = os.stat(path, follow_symlinks=False)
        return bool(
            getattr(info, "st_file_attributes", 0)
            & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
        )
    except OSError:
        return True


def _primary_root(username: str) -> str:
    """用户主 WebDAV 目录（不含 virtual_paths）。"""
    user_config = WebdavService.get_user_config(username)
    root = user_config.get("path")
    if not root:
        raise HTTPException(status_code=400, detail="用户没有配置 WebDAV 目录")
    return os.path.abspath(root)


def resolve_source(username: str, source: str) -> str:
    text = "/" + "/".join(
        part for part in str(source or "/").replace("\\", "/").split("/") if part
    )
    if any(part in (".", "..") for part in text.split("/") if part):
        raise HTTPException(status_code=400, detail="站点目录非法")
    path = WebdavService.get_full_path_for_user(username, text)
    real = os.path.realpath(path)
    if not account.is_superadmin(username):
        root = os.path.realpath(_primary_root(username))
        if not _within(root, real):
            raise HTTPException(status_code=403, detail="站点目录必须位于自己的主目录内")
    if not os.path.isdir(real):
        raise HTTPException(status_code=400, detail="站点目录不存在")
    return real


def _clean_relative(value: str) -> list[str]:
    raw = unquote(str(value or "")).replace("\\", "/")
    if "\x00" in raw:
        raise HTTPException(status_code=400, detail="非法路径")
    parts = [part for part in raw.split("/") if part]
    for part in parts:
        if part in (".", "..") or part.startswith(".") or ":" in part:
            raise HTTPException(status_code=404, detail="Not Found")
        if part.lower() in BLOCKED_NAMES or part.lower().endswith(BLOCKED_SUFFIXES):
            raise HTTPException(status_code=404, detail="Not Found")
        if re.match(r"^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$", part, re.I):
            raise HTTPException(status_code=404, detail="Not Found")
    return parts


def _safe_join(root: str, parts: list[str]) -> str:
    candidate = os.path.abspath(os.path.join(root, *parts))
    if not _within(root, candidate):
        raise HTTPException(status_code=404, detail="Not Found")
    current = root
    for part in parts:
        current = os.path.join(current, part)
        if os.path.lexists(current) and _is_reparse_point(current):
            raise HTTPException(status_code=404, detail="Not Found")
    real_root = os.path.realpath(root)
    real_candidate = os.path.realpath(candidate)
    if not _within(real_root, real_candidate):
        raise HTTPException(status_code=404, detail="Not Found")
    return candidate


def _entry_parts(entry: str) -> list[str]:
    parts = _clean_relative(entry or "index.html")
    if not parts:
        parts = ["index.html"]
    return parts


# ---------------- 状态 ----------------

def site_status(username: str, data: dict | None = None, slug: str | None = None) -> dict:
    data = data if data is not None else _read_site_raw(username)
    slug = slug or str(data.get("slug") or default_slug(username))
    if not data:
        return {
            "ready": False,
            "source_ok": False,
            "entry_ok": False,
            "reason": "未配置站点",
        }
    reasons: list[str] = []
    source_ok = False
    entry_ok = False
    try:
        root = resolve_source(username, str(data.get("source") or DEFAULT_SITE["source"]))
        source_ok = True
        try:
            entry = _safe_join(root, _entry_parts(str(data.get("entry") or "index.html")))
            entry_ok = os.path.isfile(entry)
            if not entry_ok:
                reasons.append("入口文件不存在")
        except HTTPException:
            reasons.append("入口文件非法")
    except HTTPException as error:
        reasons.append(str(error.detail))
    except Exception as error:
        reasons.append(str(error))
    if not data.get("enabled"):
        reasons.append("站点未启用")
    if data.get("visibility") == "password" and not data.get("password_hash"):
        reasons.append("缺少访问密码")
    if not domain():
        reasons.append("未配置站点域名")
    ready = bool(data.get("enabled") and source_ok and entry_ok and domain())
    return {
        "ready": ready,
        "source_ok": source_ok,
        "entry_ok": entry_ok,
        "reason": "；".join(reasons),
    }


# ---------------- 保存 ----------------

def update_site(username: str, payload: dict, admin: bool = False) -> dict:
    if not user_exists(username):
        raise HTTPException(status_code=404, detail="用户不存在")
    with SITE_LOCK:
        current = _read_site_raw(username)
        source = str(payload.get("source", current.get("source") or DEFAULT_SITE["source"])).strip()
        source = "/" + "/".join(part for part in source.replace("\\", "/").split("/") if part)
        if source == "/" and not bool(_cfg("allow_root")):
            raise HTTPException(status_code=400, detail="不允许把用户根目录作为站点")
        enabled = bool(payload.get("enabled", current.get("enabled", False)))
        entry = str(payload.get("entry", current.get("entry") or "index.html")).strip()
        if not entry:
            entry = "index.html"
        try:
            root = resolve_source(username, source)
        except HTTPException:
            # 允许先停用再修正目录，避免目录被删后无法保存其他设置。
            if enabled:
                raise
            root = None
        if root is not None:
            _safe_join(root, _entry_parts(entry))
        visibility = str(payload.get("visibility", current.get("visibility") or "public"))
        if visibility not in ("public", "password"):
            raise HTTPException(status_code=400, detail="可见性只能是 public 或 password")
        password_hash = str(current.get("password_hash") or "")
        if payload.get("clear_password"):
            password_hash = ""
        password = payload.get("password")
        if isinstance(password, str) and password:
            if len(password) > 128:
                raise HTTPException(status_code=400, detail="密码过长")
            password_hash = hash_password(password)
        if visibility == "password" and not password_hash:
            raise HTTPException(status_code=400, detail="密码访问需要设置密码")

        slug = str(current.get("slug") or "").strip().lower()
        preferred = str(payload.get("slug") or "").strip().lower() if admin else ""
        if not slug or (preferred and preferred != slug):
            slug = unique_slug(username, preferred or slug or default_slug(username))
        if not DNS_LABEL_RE.match(slug) or slug in reserved_subdomains():
            slug = unique_slug(username, default_slug(username))

        data = {
            "slug": slug,
            "enabled": enabled,
            "source": source,
            "entry": entry,
            "spa_fallback": bool(payload.get("spa_fallback", current.get("spa_fallback", False))),
            "visibility": visibility,
            "password_hash": password_hash,
            "vfs_roots": _normalize_vfs_roots(
                payload.get("vfs_roots", current.get("vfs_roots"))
            ),
        }
        saved = _save_site(username, data)
    return _public_config(username, saved)


# ---------------- 站点内的目录 API ----------------

def _site_entries(root: str, parts: list[str]) -> list[dict]:
    directory = _safe_join(root, parts)
    if not os.path.isdir(directory):
        return []
    entries: list[dict] = []
    try:
        children = sorted(os.scandir(directory), key=lambda item: item.name.lower())
    except OSError:
        return []
    for child in children:
        name = child.name
        if name.startswith(".") or name.lower() in BLOCKED_NAMES:
            continue
        if _is_reparse_point(child.path):
            continue
        try:
            is_dir = child.is_dir()
            info = child.stat()
        except OSError:
            continue
        rel = "/" + "/".join([*parts, name])
        entries.append({
            "path": rel,
            "is_dir": is_dir,
            "size": 0 if is_dir else info.st_size,
            "modified": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(info.st_mtime)),
            "source": "site",
            "contentType": "application/directory" if is_dir else (
                mimetypes.guess_type(name)[0] or ""
            ),
        })
    entries.sort(key=lambda item: (not item["is_dir"], item["path"].lower()))
    return entries


def _api_relative(path: str, prefix: str) -> str:
    raw = path[len(prefix):]
    return unquote(raw).strip("/")


def _json_response(payload, method: str) -> Response:
    headers = {"Cache-Control": "no-store"}
    if method == "HEAD":
        return Response(status_code=200, headers={**headers, "Content-Type": "application/json"})
    return JSONResponse(payload, headers=headers)


# ---------------- 服务静态文件 ----------------

def _media_type(path: str) -> str:
    _base, ext = os.path.splitext(path.lower())
    if ext in MIME_OVERRIDES:
        return MIME_OVERRIDES[ext]
    guessed, _encoding = mimetypes.guess_type(path)
    return guessed or "application/octet-stream"


def _common_headers(path: str) -> dict[str, str]:
    ext = os.path.splitext(path.lower())[1]
    is_manifest = os.path.basename(path).lower() == "manifest.json"
    cache = "no-cache" if is_manifest or ext in (".html", ".htm") else (
        f"public, max-age={int(_cfg('cache_asset_seconds') or 300)}"
    )
    return {
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": cache,
    }


def _not_found() -> Response:
    return PlainTextResponse("404 Not Found", status_code=404)


def _forbidden(message: str = "403 Forbidden") -> Response:
    return PlainTextResponse(message, status_code=403)


def _basic_ok(scope, username: str, site: dict) -> bool:
    headers = Headers(scope=scope)
    authorization = headers.get("authorization", "")
    if not authorization.lower().startswith("basic "):
        return False
    # 静态页面的每个资源都会带 Basic 头，缓存成功结果，避免每次资产请求都跑 PBKDF2。
    cache_key = hashlib.sha256(
        f"{username}\0{site.get('slug')}\0{site.get('password_hash')}\0{authorization}".encode(
            "utf-8"
        )
    ).hexdigest()
    now = time.time()
    with SITE_LOCK:
        cached_at = _AUTH_CACHE.get(cache_key)
        if cached_at is not None and now - cached_at < _AUTH_CACHE_TTL:
            return True
    try:
        decoded = base64.b64decode(authorization.split(" ", 1)[1]).decode("utf-8", "replace")
    except Exception:
        return False
    user, _, password = decoded.partition(":")
    expected_user = str(site.get("slug") or username)
    if user not in (username, expected_user):
        return False
    if not verify_password(password, str(site.get("password_hash") or "")):
        return False
    with SITE_LOCK:
        if len(_AUTH_CACHE) > 2000:
            _AUTH_CACHE.clear()
        _AUTH_CACHE[cache_key] = now
    return True


def _file_response(path: str, scope) -> Response:
    headers = _common_headers(path)
    media_type = _media_type(path)
    if scope.get("method") == "HEAD":
        info = os.stat(path)
        headers.update({
            "Content-Type": media_type,
            "Content-Length": str(info.st_size),
            "Last-Modified": time.strftime(
                "%a, %d %b %Y %H:%M:%S GMT", time.gmtime(info.st_mtime)
            ),
        })
        return Response(status_code=200, headers=headers)
    return FileResponse(
        path,
        media_type=media_type,
        headers=headers,
        content_disposition_type="inline",
    )


def _site_vfs_json(payload: dict, method: str, status_code: int = 200) -> Response:
    headers = {"Cache-Control": "no-store"}
    if method == "HEAD":
        return Response(
            status_code=status_code,
            headers={**headers, "Content-Type": "application/json; charset=utf-8"},
        )
    return JSONResponse(payload, status_code=status_code, headers=headers)


async def _serve_site_vfs(scope, receive, send, username: str, site: dict,
                          request_path: str, query: dict) -> None:
    """站点子域的只读 /api/vfs/*：以站点所有者身份、只读权限分发。"""
    method = str(scope.get("method") or "GET").upper()
    if method not in ("GET", "HEAD"):
        await JSONResponse({"detail": "站点接口仅支持只读访问"}, status_code=405)(scope, receive, send)
        return

    def q(name: str, default: str = "") -> str:
        values = query.get(name)
        return str(values[0]) if values else default

    def as_bool(value, default: bool = False) -> bool:
        if value is None or value == "":
            return default
        return str(value).strip().lower() in ("1", "true", "yes", "on")

    def as_int(value, default: int) -> int:
        try:
            return int(value)
        except (TypeError, ValueError):
            return default

    sub = request_path[len("/api/vfs"):].rstrip("/") or "/"
    principal = vfs_service.Principal(
        username=username,
        roots=set(vfs_service.site_allowed_roots(username, site.get("vfs_roots"))),
        permissions=set(vfs_service.READ_PERMISSIONS),
        source="site",
    )
    try:
        if sub == "/roots":
            payload = await asyncio.to_thread(vfs_service.roots_payload, principal)
            response = _site_vfs_json(payload, method)
        elif sub == "/list":
            payload = await asyncio.to_thread(
                vfs_service.list_entries,
                principal,
                q("path", "/"),
                as_bool(q("recursive", "0")),
                as_int(q("offset", "0"), 0),
                as_int(q("limit", "500"), 500),
                as_bool(q("include_hidden", "0")),
                as_int(q("max_depth", "16"), 16),
            )
            response = _site_vfs_json(payload, method)
        elif sub == "/stat":
            payload = await asyncio.to_thread(vfs_service.stat_entry, principal, q("path", "/"))
            response = _site_vfs_json(payload, method)
        elif sub == "/file":
            response = await asyncio.to_thread(
                vfs_service.file_response,
                principal,
                q("path", "/"),
                method,
                as_bool(q("download", "0")),
            )
        elif sub == "/thumb":
            if_none = Headers(scope=scope).get("if-none-match")
            response = await vfs_service.thumb_response(
                principal,
                q("path", "/"),
                method,
                as_int(q("size", "320"), 320),
                if_none,
            )
        else:
            response = JSONResponse({"detail": "Not Found"}, status_code=404)
    except HTTPException as error:
        detail = error.detail if isinstance(error.detail, str) else str(error.detail or "Error")
        response = JSONResponse(
            {"detail": detail},
            status_code=error.status_code,
            headers=dict(error.headers or {}),
        )
    except Exception:
        response = JSONResponse({"detail": "Internal Server Error"}, status_code=500)
    await response(scope, receive, send)


async def serve_site(scope, receive, send, username: str) -> None:
    method = str(scope.get("method") or "GET").upper()
    if method not in ("GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"):
        await PlainTextResponse("405 Method Not Allowed", status_code=405)(scope, receive, send)
        return
    if method == "OPTIONS":
        await Response(
            status_code=204,
            headers={"Allow": "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS"},
        )(scope, receive, send)
        return

    site = load_site(username)
    if not site.get("enabled"):
        await _not_found()(scope, receive, send)
        return
    if site.get("visibility") == "password" and not _basic_ok(scope, username, site):
        response = PlainTextResponse(
            "需要访问密码",
            status_code=401,
            headers={"WWW-Authenticate": 'Basic realm="Dragon Site", charset="UTF-8"'},
        )
        await response(scope, receive, send)
        return

    path = str(scope.get("path") or "/")
    query = parse_qs(scope.get("query_string", b"").decode("latin-1"))

    if path == "/api/vfs" or path.startswith("/api/vfs/"):
        await _serve_site_vfs(scope, receive, send, username, site, path, query)
        return

    # 站点范围内的目录 API：只允许访问当前站点根目录以内。
    if (
        path == "/api/list_files" or path.startswith("/api/list_files/")
        or path == "/api/check_path" or path.startswith("/api/check_path/")
    ):
        if method not in ("GET", "HEAD"):
            await PlainTextResponse("405 Method Not Allowed", status_code=405)(scope, receive, send)
            return
        try:
            root = resolve_source(username, str(site.get("source") or "/"))
        except HTTPException as error:
            response = _not_found() if error.status_code == 404 else _forbidden(str(error.detail))
            await response(scope, receive, send)
            return
        except Exception:
            await _not_found()(scope, receive, send)
            return
        if path == "/api/list_files" or path.startswith("/api/list_files/"):
            try:
                parts = _clean_relative(_api_relative(path, "/api/list_files"))
                payload = _site_entries(root, parts)
            except HTTPException:
                payload = []
            response = _json_response(payload, method)
            await response(scope, receive, send)
            return
        exists = False
        try:
            parts = _clean_relative(_api_relative(path, "/api/check_path"))
            exists = os.path.exists(_safe_join(root, parts))
        except HTTPException:
            exists = False
        response = _json_response({"exists": exists}, method)
        await response(scope, receive, send)
        return

    # 其他 /api/* 交给该用户的轻服务（WebDAV 中的 service/main.js）。
    if path == "/api" or path.startswith("/api/"):
        if method not in ("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"):
            await PlainTextResponse("405 Method Not Allowed", status_code=405)(scope, receive, send)
            return
        response = await user_service.proxy_request(username, Request(scope, receive))
        await response(scope, receive, send)
        return

    if method not in ("GET", "HEAD"):
        await PlainTextResponse("405 Method Not Allowed", status_code=405)(scope, receive, send)
        return

    try:
        root = resolve_source(username, str(site.get("source") or "/"))
    except HTTPException as error:
        response = _not_found() if error.status_code == 404 else _forbidden(str(error.detail))
        await response(scope, receive, send)
        return
    except Exception:
        await _not_found()(scope, receive, send)
        return

    try:
        parts = _clean_relative(path)
        candidate = _safe_join(root, parts)
    except HTTPException as error:
        response = _not_found() if error.status_code == 404 else _forbidden(str(error.detail))
        await response(scope, receive, send)
        return
    except Exception:
        await _not_found()(scope, receive, send)
        return

    # 服务端代码目录不通过静态站点对外暴露。
    if user_service.is_service_path(username, candidate):
        await _not_found()(scope, receive, send)
        return

    try:
        if os.path.isdir(candidate):
            if not path.endswith("/"):
                raw_query = scope.get("query_string", b"").decode("latin-1")
                location = quote(path, safe="/") + "/" + (f"?{raw_query}" if raw_query else "")
                await RedirectResponse(location, status_code=308)(scope, receive, send)
                return
            entry_path = _safe_join(candidate, _entry_parts(str(site.get("entry") or "index.html")))
            if not os.path.isfile(entry_path):
                await _not_found()(scope, receive, send)
                return
            candidate = entry_path
        elif not os.path.isfile(candidate):
            if site.get("spa_fallback") and "." not in os.path.basename(path):
                entry_path = _safe_join(root, _entry_parts(str(site.get("entry") or "index.html")))
                if os.path.isfile(entry_path):
                    candidate = entry_path
                else:
                    await _not_found()(scope, receive, send)
                    return
            else:
                await _not_found()(scope, receive, send)
                return
    except HTTPException:
        await _not_found()(scope, receive, send)
        return

    if user_service.is_service_path(username, candidate):
        await _not_found()(scope, receive, send)
        return

    # 站点内的缩略图：?thumb=512，同样限制在站点根目录内。
    thumb = query.get("thumb")
    if thumb:
        try:
            size = max(16, min(int(thumb[0]), 2048))
        except (TypeError, ValueError):
            size = 128
        shallow = query.get("folder", [""])[0] == "shallow"
        try:
            response = await asyncio.to_thread(
                ResponseThumb,
                candidate,
                size,
                _media_type(candidate),
                shallow,
            )
        except HTTPException as error:
            status = error.status_code if error.status_code in (403, 404) else 404
            await PlainTextResponse(str(error.detail), status_code=status)(scope, receive, send)
            return
        except Exception:
            await _not_found()(scope, receive, send)
            return
        if method == "HEAD":
            await Response(status_code=response.status_code, headers=dict(response.headers))(scope, receive, send)
            return
        await response(scope, receive, send)
        return

    try:
        response = _file_response(candidate, scope)
    except OSError:
        response = _not_found()
    await response(scope, receive, send)


class SiteHostMiddleware:
    """把 <slug>.<domain> 的请求直接交给用户静态站点，不进入主应用。"""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") not in ("http", "websocket") or not enabled():
            await self.app(scope, receive, send)
            return
        headers = Headers(scope=scope)
        host = headers.get("host", "")
        from src.sharing.config import is_share_host

        if is_share_host(host):
            # 固定分享域名由 ShareHostMiddleware 管理，不能当成用户静态站点。
            await self.app(scope, receive, send)
            return
        is_site, label = match_site_host(host)
        if not is_site:
            await self.app(scope, receive, send)
            return
        if scope.get("type") == "http":
            location = https_redirect(scope, host)
            if location:
                await RedirectResponse(location, status_code=308)(scope, receive, send)
                return
        username = resolve_slug(label or "")
        if scope.get("type") == "websocket":
            # 用户子域的 WebSocket 只允许连接自己的轻服务房间（/ws/room），
            # 转发到用户运行时；主站实时接口仍然只允许主站 Host。
            path = str(scope.get("path") or "")
            if not username or not (path == "/ws/room" or path.startswith("/ws/room/")):
                await send({"type": "websocket.close", "code": 1008})
                return
            site = load_site(username)
            if not site.get("enabled"):
                await send({"type": "websocket.close", "code": 1008})
                return
            if site.get("visibility") == "password" and not _basic_ok(scope, username, site):
                await send({"type": "websocket.close", "code": 1008})
                return
            await user_service.proxy_site_ws(scope, receive, send, username)
            return
        if not username:
            await _not_found()(scope, receive, send)
            return
        await serve_site(scope, receive, send, username)
