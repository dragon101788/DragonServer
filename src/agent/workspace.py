"""workspace 托管：安全解压、克隆、识别、安装与端口分配。"""

import json
import os
import re
import shutil
import socket
import stat
import subprocess
import sys
import uuid
import zipfile

RESERVED_NAMES = {
    "con", "prn", "aux", "nul",
    *(f"com{i}" for i in range(1, 10)),
    *(f"lpt{i}" for i in range(1, 10)),
}
SLUG_RE = re.compile(r"^[a-z][a-z0-9-]{1,40}$")
URL_RE = re.compile(r"^(https://|ssh://git@|git@[A-Za-z0-9._-]+:)")

MAX_ENTRIES = 50000
MAX_TOTAL_BYTES = 1024 * 1024 * 1024
MAX_FILE_BYTES = 200 * 1024 * 1024


class WorkspaceError(Exception):
    pass


def _run(argv, cwd, timeout, env=None):
    merged = os.environ.copy()
    merged.update(env or {})
    result = subprocess.run(
        argv,
        cwd=cwd,
        env=merged,
        capture_output=True,
        text=True,
        errors="replace",
        timeout=timeout,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    return result


def _tail(text, limit=4000):
    text = text or ""
    return text[-limit:]


def _rmtree(path):
    """删除目录，遇到 .git 里的只读文件时先去掉只读属性。"""
    def handle(func, target, exc):
        try:
            os.chmod(target, stat.S_IWRITE)
            func(target)
        except Exception:
            pass
    try:
        shutil.rmtree(path, onexc=handle)
    except TypeError:
        shutil.rmtree(path, onerror=lambda f, p, e: handle(f, p, e))


def _within(base, target):
    base = os.path.normcase(os.path.realpath(base))
    target = os.path.normcase(os.path.realpath(target))
    return target == base or target.startswith(base + os.sep)


class WorkspaceManager:
    def __init__(self, config, storage, process_manager, broker=None):
        self.config = config
        self.storage = storage
        self.process_manager = process_manager
        self.broker = broker
        self.root = config.workspace_root

    # ---------- names ----------
    def validate_slug(self, name):
        slug = (name or "").strip().lower()
        slug = re.sub(r"[^a-z0-9-]+", "-", slug).strip("-")
        if not slug or slug in RESERVED_NAMES or not SLUG_RE.match(slug):
            raise WorkspaceError("项目名需为小写字母/数字/短横线，2-41 个字符")
        return slug

    def unique_slug(self, base):
        base = self.validate_slug(base)
        slug = base
        index = 2
        while os.path.exists(os.path.join(self.root, slug)):
            slug = f"{base}-{index}"
            index += 1
            if index > 99:
                raise WorkspaceError("同名项目过多")
        return slug

    def path_for(self, slug):
        return os.path.join(self.root, slug)

    def list_workspace(self):
        items = []
        if not os.path.isdir(self.root):
            return items
        for name in sorted(os.listdir(self.root)):
            path = os.path.join(self.root, name)
            if os.path.isdir(path) and not name.startswith("."):
                meta_path = os.path.join(path, ".dragon.json")
                meta = {}
                if os.path.exists(meta_path):
                    try:
                        meta = json.load(open(meta_path, "r", encoding="utf-8"))
                    except Exception:
                        meta = {}
                items.append({"name": name, "path": path, "meta": meta})
        return items

    # ---------- zip ----------
    def safe_extract_zip(self, zip_path, dest):
        if not os.path.exists(zip_path):
            raise WorkspaceError(f"zip 不存在: {zip_path}")
        os.makedirs(dest, exist_ok=True)
        count = 0
        total = 0
        with zipfile.ZipFile(zip_path) as zf:
            for info in zf.infolist():
                if info.is_dir():
                    continue
                count += 1
                total += int(info.file_size or 0)
                if count > MAX_ENTRIES:
                    raise WorkspaceError("zip 条目过多")
                if total > MAX_TOTAL_BYTES:
                    raise WorkspaceError("zip 解压后总大小超限")
                if int(info.file_size or 0) > MAX_FILE_BYTES:
                    raise WorkspaceError(f"单个文件过大: {info.filename}")
                mode = (info.external_attr >> 16) & 0o170000
                if mode == 0o120000:
                    raise WorkspaceError(f"不允许符号链接: {info.filename}")
                name = info.filename.replace("\\", "/")
                parts = [p for p in name.split("/") if p not in ("", ".")]
                if name.startswith("/") or re.match(r"^[A-Za-z]:", name) or any(p == ".." for p in parts):
                    raise WorkspaceError(f"非法路径: {info.filename}")
                target = os.path.join(dest, *parts)
                if not _within(dest, target):
                    raise WorkspaceError(f"路径越界: {info.filename}")
                os.makedirs(os.path.dirname(target), exist_ok=True)
                with zf.open(info) as src, open(target, "wb") as out:
                    shutil.copyfileobj(src, out)

    def _strip_single_root(self, dest):
        entries = [e for e in os.listdir(dest) if e not in (".DS_Store",)]
        if len(entries) != 1:
            return
        only = os.path.join(dest, entries[0])
        if not os.path.isdir(only):
            return
        temp = os.path.join(dest, ".strip-tmp")
        os.makedirs(temp, exist_ok=True)
        for name in os.listdir(only):
            shutil.move(os.path.join(only, name), os.path.join(temp, name))
        os.rmdir(only)
        for name in os.listdir(temp):
            shutil.move(os.path.join(temp, name), os.path.join(dest, name))
        os.rmdir(temp)

    def host_from_zip(self, zip_path, name=None):
        source = os.path.abspath(zip_path)
        if not os.path.exists(source):
            raise WorkspaceError(f"zip 不存在: {source}")
        slug = self.unique_slug(name or os.path.splitext(os.path.basename(source))[0])
        staging = os.path.join(self.root, ".tmp", uuid.uuid4().hex)
        final = self.path_for(slug)
        try:
            os.makedirs(staging, exist_ok=True)
            self.safe_extract_zip(source, staging)
            self._strip_single_root(staging)
            os.replace(staging, final)
        except Exception:
            _rmtree(staging)
            raise
        detection = self.detect_project(final)
        self._write_meta(final, {
            "slug": slug, "source": {"type": "zip", "path": source},
            "detection": detection, "created_at": __import__("time").time(),
        })
        return {"slug": slug, "path": final, "detection": detection}

    # ---------- git ----------
    def clone_repo(self, url, name=None, branch=None):
        url = (url or "").strip()
        if not URL_RE.match(url) or url.startswith("-"):
            raise WorkspaceError("仅支持公开的 https/ssh git 地址")
        if url.startswith("https://"):
            hostpart = url.split("://", 1)[1].split("/", 1)[0]
            if "@" in hostpart:
                raise WorkspaceError("URL 中不允许内嵌凭据")
        base = name or re.sub(r"\.git$", "", url.rstrip("/").split("/")[-1].split(":")[-1])
        slug = self.unique_slug(base)
        staging = os.path.join(self.root, ".tmp", uuid.uuid4().hex)
        final = self.path_for(slug)
        try:
            os.makedirs(staging, exist_ok=True)
            argv = ["git", "clone", "--depth", "1"]
            if branch:
                argv += ["--branch", branch]
            argv += ["--", url, staging]
            result = _run(argv, self.config.project_root,
                          self.config.cfg.get("git_timeout_sec", 180),
                          env={"GIT_TERMINAL_PROMPT": "0"})
            if result.returncode != 0:
                raise WorkspaceError("git clone 失败: " + _tail(result.stderr or result.stdout, 2000))
            _rmtree(os.path.join(staging, ".git"))
            self._strip_single_root(staging)
            os.replace(staging, final)
        except Exception:
            _rmtree(staging)
            raise
        detection = self.detect_project(final)
        self._write_meta(final, {
            "slug": slug, "source": {"type": "git", "url": url, "branch": branch},
            "detection": detection, "created_at": __import__("time").time(),
        })
        return {"slug": slug, "path": final, "detection": detection}

    def _write_meta(self, path, data):
        try:
            with open(os.path.join(path, ".dragon.json"), "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
        except Exception:
            pass

    # ---------- detection ----------
    def detect_project(self, path):
        detection = {"type": "unknown", "name": os.path.basename(path),
                     "path": path, "notes": []}
        package_json = os.path.join(path, "package.json")
        if os.path.exists(package_json):
            try:
                pkg = json.load(open(package_json, "r", encoding="utf-8"))
            except Exception:
                pkg = {}
            scripts = pkg.get("scripts") or {}
            script = next((s for s in ("dev", "start", "serve") if s in scripts), None)
            manager = "npm"
            if os.path.exists(os.path.join(path, "pnpm-lock.yaml")):
                manager = "pnpm"
            elif os.path.exists(os.path.join(path, "yarn.lock")):
                manager = "yarn"
            deps = {**(pkg.get("dependencies") or {}), **(pkg.get("devDependencies") or {})}
            detection.update({
                "type": "node", "manager": manager, "script": script,
                "framework": "vite" if "vite" in deps else ("next" if "next" in deps else ""),
            })
            return detection

        if os.path.exists(os.path.join(path, "manage.py")):
            detection.update({"type": "python", "framework": "django"})
            return detection

        if os.path.exists(os.path.join(path, "requirements.txt")) or \
                os.path.exists(os.path.join(path, "pyproject.toml")):
            detection.update({"type": "python", "framework": "generic"})
            return detection

        for entry in ("main.py", "app.py", "server.py"):
            if os.path.exists(os.path.join(path, entry)):
                detection.update({"type": "python", "framework": "generic", "entry": entry})
                return detection

        if os.path.exists(os.path.join(path, "start.bat")):
            detection.update({"type": "bat"})
            return detection

        exes = [f for f in os.listdir(path) if f.lower().endswith(".exe")]
        if len(exes) == 1:
            detection.update({"type": "exe", "file": exes[0]})
            return detection
        return detection

    # ---------- install ----------
    def venv_python(self, path):
        candidate = os.path.join(path, ".venv", "Scripts", "python.exe")
        return candidate if os.path.exists(candidate) else None

    def install_dependencies(self, path, detection=None, progress=None):
        detection = detection or self.detect_project(path)
        timeout = int(self.config.cfg.get("install_timeout_sec", 900))
        logs = []

        def emit(text):
            logs.append(text)
            if progress:
                try:
                    progress(text)
                except Exception:
                    pass

        if detection.get("type") == "node":
            manager = detection.get("manager") or "npm"
            argv = [manager, "install"]
            if manager == "npm":
                argv += ["--no-audit", "--no-fund", "--ignore-scripts"]
            else:
                argv += ["--ignore-scripts"]
            emit("$ " + " ".join(argv))
            result = _run(["cmd", "/d", "/s", "/c", *argv], path, timeout)
            emit(_tail(result.stdout + result.stderr))
            if result.returncode != 0:
                raise WorkspaceError("依赖安装失败: " + _tail(result.stderr or result.stdout, 2000))
            return {"ok": True, "log": "\n".join(logs)}

        if detection.get("type") == "python":
            venv = os.path.join(path, ".venv")
            python = self.venv_python(path)
            if python is None:
                emit("创建独立虚拟环境 .venv")
                result = _run([sys.executable, "-m", "venv", venv], path, 300)
                emit(_tail(result.stdout + result.stderr))
                if result.returncode != 0:
                    raise WorkspaceError("创建虚拟环境失败")
                python = self.venv_python(path)
            if os.path.exists(os.path.join(path, "requirements.txt")):
                argv = [python, "-m", "pip", "install", "-r", "requirements.txt"]
            elif os.path.exists(os.path.join(path, "pyproject.toml")):
                argv = [python, "-m", "pip", "install", "-e", "."]
            else:
                return {"ok": True, "log": "没有发现依赖文件，跳过安装"}
            emit("$ " + " ".join(argv))
            result = _run(argv, path, timeout)
            emit(_tail(result.stdout + result.stderr))
            if result.returncode != 0:
                raise WorkspaceError("依赖安装失败: " + _tail(result.stderr or result.stdout, 2000))
            return {"ok": True, "log": "\n".join(logs)}

        return {"ok": True, "log": "该类型项目无需安装依赖"}

    # ---------- ports ----------
    def allocate_port(self):
        start, end = self.config.port_range
        reserved = set(self.config.reserved_ports)
        used = set()
        for program in self.process_manager.programs.values():
            try:
                if program.get("port"):
                    used.add(int(program["port"]))
            except Exception:
                pass
        for port in range(start, end + 1):
            if port in reserved or port in used:
                continue
            try:
                with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
                    sock.settimeout(0.2)
                    if sock.connect_ex(("127.0.0.1", port)) == 0:
                        continue
                with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
                    sock.bind(("127.0.0.1", port))
                return port
            except OSError:
                continue
        raise WorkspaceError("没有可用端口（9000-9999）")

    # ---------- service entry ----------
    def build_start(self, detection, path, port):
        kind = detection.get("type")
        if kind == "node":
            manager = detection.get("manager") or "npm"
            script = detection.get("script")
            if not script:
                raise WorkspaceError("package.json 中没有 dev/start/serve 脚本")
            argv = ["cmd", "/d", "/s", "/c", manager, "run", script]
            if detection.get("framework") == "vite":
                argv += ["--", "--port", str(port), "--host", "127.0.0.1"]
            elif detection.get("framework") == "next":
                argv += ["--", "-p", str(port), "-H", "127.0.0.1"]
            return {"argv": argv, "env": {"PORT": str(port)}, "cwd": path}

        if kind == "python":
            python = self.venv_python(path) or sys.executable
            if detection.get("framework") == "django":
                return {"argv": [python, "manage.py", "runserver", f"127.0.0.1:{port}", "--noreload"],
                        "env": {"PORT": str(port)}, "cwd": path}
            entry = next(
                (name for name in ("main.py", "app.py", "server.py")
                 if os.path.exists(os.path.join(path, name))),
                None,
            )
            if not entry:
                raise WorkspaceError("没有找到 main.py/app.py/server.py 入口")
            return {"argv": [python, "-u", entry], "env": {"PORT": str(port)}, "cwd": path}

        if kind == "bat":
            return {"argv": ["cmd", "/d", "/s", "/c", "start.bat"],
                    "env": {"PORT": str(port)}, "cwd": path}

        if kind == "exe":
            return {"argv": [os.path.join(path, detection["file"])],
                    "env": {"PORT": str(port)}, "cwd": path}

        raise WorkspaceError("无法识别项目类型，请手动创建托管服务")

    def build_service_entry(self, slug, path, detection, port):
        start = self.build_start(detection, path, port)
        return {
            "name": f"WS-{slug}",
            "display_name": slug,
            "kind": "command",
            "path": start["argv"][0],
            "argv": start["argv"],
            "args": "",
            "cwd": path,
            "env": start.get("env") or {},
            "port": port,
            "health": {"type": "tcp", "timeout": 30},
            "url": f"http://127.0.0.1:{port}",
            "log_file": f"log/services/{slug}.log",
            "workspace": True,
            "startup_with_windows": False,
        }

    def remove_workspace(self, slug):
        path = self.path_for(slug)
        if os.path.isdir(path) and _within(self.root, path):
            _rmtree(path)
            return True
        return False
