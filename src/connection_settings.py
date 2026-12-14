"""服务器连接信息与客户端推荐连接地址（config/server_connection.py）。"""

from __future__ import annotations

import os
import re
from urllib.parse import urlparse

import Resource

from src import config_io

CONFIG_REL = os.path.join("config", "server_connection.py")
DEFAULT_CONFIG = {"client_default_url": ""}

_HOST_RE = re.compile(r"^[A-Za-z0-9._-]+$")


class ConnectionConfigError(RuntimeError):
    def __init__(self, message: str, status_code: int = 400):
        super().__init__(message)
        self.status_code = status_code


def project_root(root: str = None) -> str:
    return os.path.abspath(root or Resource.get_executable_path())


def config_path(root: str = None) -> str:
    return os.path.join(project_root(root), CONFIG_REL)


def _read_config(path: str) -> dict:
    if not os.path.exists(path):
        return dict(DEFAULT_CONFIG)
    try:
        cfg = config_io.load_config_dict(path)
    except config_io.ConfigIOError:
        return dict(DEFAULT_CONFIG)
    merged = dict(DEFAULT_CONFIG)
    merged.update(cfg if isinstance(cfg, dict) else {})
    return merged


def _ensure_config_file(path: str) -> None:
    if os.path.exists(path):
        return
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("# 这是 server_connection.py 的配置文件\n")
            handle.write(f"config = {repr(dict(DEFAULT_CONFIG))}\n")
    except OSError as exc:
        raise ConnectionConfigError(f"创建配置文件失败：{exc}", status_code=500)


def normalize_client_url(raw) -> str:
    value = str(raw or "").strip()
    if not value:
        return ""
    if len(value) > 2048:
        raise ConnectionConfigError("客户端连接地址过长")
    if not re.match(r"^[a-z][a-z0-9+.-]*://", value, re.I):
        value = f"http://{value}"
    try:
        parsed = urlparse(value)
        port = parsed.port
    except ValueError:
        raise ConnectionConfigError("客户端连接地址格式不正确")
    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https"):
        raise ConnectionConfigError("客户端连接地址只支持 http:// 或 https://")
    host = parsed.hostname or ""
    if not host:
        raise ConnectionConfigError("客户端连接地址缺少主机名")
    if parsed.username or parsed.password:
        raise ConnectionConfigError("客户端连接地址不能包含用户名或密码")
    host_text = f"[{host}]" if ":" in host and not host.startswith("[") else host
    netloc = host_text
    if port and not ((scheme == "http" and port == 80) or (scheme == "https" and port == 443)):
        netloc += f":{port}"
    path = parsed.path or "/"
    if not path.startswith("/"):
        path = "/" + path
    path = path.rstrip("/") + "/"
    return f"{scheme}://{netloc}{path}"


def save_client_default_url(value, root: str = None) -> tuple[dict, bool]:
    normalized = normalize_client_url(value)
    path = config_path(root)
    _ensure_config_file(path)
    cfg = _read_config(path)
    changed = str(cfg.get("client_default_url") or "") != normalized
    if changed:
        try:
            config_io.update_config_dict(path, {"client_default_url": normalized})
        except config_io.ConfigIOError as exc:
            raise ConnectionConfigError(str(exc), status_code=exc.status_code)
    return _read_config(path), changed


def _host_from_request(request) -> str:
    host_header = ""
    if request is not None:
        host_header = request.headers.get("host") or ""
        if not host_header:
            host_header = getattr(request.url, "netloc", "") or ""
    host_header = host_header.strip()
    if host_header.startswith("["):
        end = host_header.find("]")
        host = host_header[1:end] if end > 0 else host_header
    else:
        host = host_header.rsplit(":", 1)[0] if ":" in host_header else host_header
    host = host.strip().strip(".")
    if host and _HOST_RE.match(host):
        return host
    return "127.0.0.1"


def _extract_port(program: dict) -> int | None:
    if not isinstance(program, dict):
        return None
    try:
        raw = program.get("port")
        if raw:
            return int(raw)
    except (TypeError, ValueError):
        pass
    tokens = []
    args = program.get("args")
    if isinstance(args, str):
        tokens.extend(args.split())
    argv = program.get("argv")
    if isinstance(argv, list):
        tokens.extend(str(item) for item in argv)
    for index, token in enumerate(tokens):
        if token in ("--port", "-p") and index + 1 < len(tokens):
            value = tokens[index + 1]
        elif token.startswith("--port="):
            value = token.split("=", 1)[1]
        else:
            continue
        if str(value).isdigit():
            return int(value)
    return None


def _launcher_ports(root: str) -> tuple[int, int]:
    http_port, https_port = 8800, 8900
    path = os.path.join(project_root(root), "config", "launcher.py")
    if not os.path.exists(path):
        return http_port, https_port
    try:
        cfg = config_io.load_config_dict(path)
    except config_io.ConfigIOError:
        return http_port, https_port
    for name, program in (cfg or {}).items():
        port = _extract_port(program if isinstance(program, dict) else {})
        if not port:
            continue
        text = str(name or "")
        if "8800" in text:
            http_port = port
        elif "8900" in text:
            https_port = port
    return http_port, https_port


def _site_config(root: str) -> dict:
    path = os.path.join(project_root(root), "config", "site_hosting.py")
    if not os.path.exists(path):
        return {}
    try:
        return config_io.load_config_dict(path)
    except config_io.ConfigIOError:
        return {}


def _port_suffix(port: int, scheme: str) -> str:
    if not port:
        return ""
    if scheme == "http" and port == 80:
        return ""
    if scheme == "https" and port == 443:
        return ""
    return f":{port}"


def status_payload(request=None, root: str = None) -> dict:
    host = _host_from_request(request)
    host_for_url = f"[{host}]" if ":" in host else host
    http_port, https_port = _launcher_ports(root)
    supervisor_port = 8804
    http_url = f"http://{host_for_url}{_port_suffix(http_port, 'http')}/files/"
    https_url = f"https://{host_for_url}{_port_suffix(https_port, 'https')}/files/"
    supervisor_url = f"http://{host_for_url}{_port_suffix(supervisor_port, 'http')}/"

    site = _site_config(root)
    domain = str(site.get("domain") or "").strip().strip(".").lower()
    public_scheme = str(site.get("public_scheme") or "https").lower()
    if public_scheme not in ("http", "https"):
        public_scheme = "https"
    try:
        public_port = int(site.get("public_port") or 0)
    except (TypeError, ValueError):
        public_port = 0
    if domain:
        suffix = _port_suffix(public_port, public_scheme)
        public_url = f"{public_scheme}://{domain}{suffix}/files/"
    else:
        public_url = https_url if public_scheme == "https" else http_url

    path = config_path(root)
    cfg = _read_config(path)
    configured = str(cfg.get("client_default_url") or "").strip()
    return {
        "host": host,
        "domain": domain,
        "public_scheme": public_scheme,
        "public_port": public_port,
        "http_port": http_port,
        "https_port": https_port,
        "supervisor_port": supervisor_port,
        "http_url": http_url,
        "https_url": https_url,
        "public_url": public_url,
        "supervisor_url": supervisor_url,
        "auto_client_url": public_url,
        "client_default_url": configured,
        "effective_client_url": configured or public_url,
        "config_exists": os.path.exists(path),
        "config_writable": os.access(path, os.W_OK) if os.path.exists(path) else True,
    }
