"""用户轻服务运行时管理器：按用户管理沙箱子进程与超时回收。"""

from __future__ import annotations

import base64
import collections
import json
import os
import queue
import stat
import subprocess
import sys
import threading
import time
from dataclasses import dataclass

import Resource
import src.account as account
import src.webdav.WebdavService as WebdavService
from src.user_runtime import config as runtime_config

CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


@dataclass
class ServiceSpec:
    user: str
    root: str
    service_dir: str
    entry: str
    db_path: str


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


def _json_error(status: int, detail: str) -> tuple[int, dict, bytes]:
    body = json.dumps({"detail": detail}, ensure_ascii=False).encode("utf-8")
    return status, {"content-type": "application/json; charset=utf-8", "cache-control": "no-store"}, body


def resolve_spec(username: str) -> ServiceSpec | None:
    """解析用户轻服务入口，要求全部落在该用户自己的 WebDAV 主目录内。"""
    try:
        username = account.validate_username(username)
    except ValueError:
        return None
    try:
        user_config = WebdavService.get_user_config(username)
    except Exception:
        return None
    root = user_config.get("path") if user_config else None
    if not root:
        return None
    root_abs = os.path.realpath(os.path.abspath(root))
    service_name = str(runtime_config.get("service_dir") or "service")
    entry_name = str(runtime_config.get("entry") or "main.js")
    service_dir = os.path.abspath(os.path.join(root_abs, service_name))
    if not _within(root_abs, service_dir) or os.path.normcase(service_dir) == os.path.normcase(root_abs):
        return None
    if os.path.lexists(service_dir) and _is_reparse_point(service_dir):
        return None
    real_service_dir = os.path.realpath(service_dir)
    if not _within(root_abs, real_service_dir):
        return None
    entry = os.path.abspath(os.path.join(real_service_dir, entry_name))
    if not _within(real_service_dir, entry):
        return None
    if not os.path.isfile(entry):
        return None
    real_entry = os.path.realpath(entry)
    if not _within(real_service_dir, real_entry) or _is_reparse_point(entry):
        return None
    if os.path.dirname(os.path.normcase(entry)) != os.path.normcase(real_service_dir):
        return None
    try:
        account_dir = os.path.abspath(os.path.join(Resource.get_executable_path(), account.ACCOUNT_DIR))
        data_dir = os.path.join(account_dir, username, "service_data")
        os.makedirs(data_dir, exist_ok=True)
    except OSError:
        return None
    return ServiceSpec(
        user=username,
        root=root_abs,
        service_dir=real_service_dir,
        entry=real_entry,
        db_path=os.path.join(data_dir, "service.db"),
    )


class SandboxProcess:
    def __init__(self, spec: ServiceSpec, on_log=None):
        self.spec = spec
        self.on_log = on_log
        self.lock = threading.Lock()
        self.proc: subprocess.Popen | None = None
        self.queue: queue.Queue | None = None
        self.entry_mtime = None
        self.last_used = time.time()
        self.msg_id = 0
        self.stderr_tail: collections.deque[str] = collections.deque(maxlen=20)
        self._stderr_thread = None

    def _entry_signature(self):
        try:
            info = os.stat(self.spec.entry)
        except OSError:
            return None
        return (info.st_mtime_ns, info.st_size)

    def _log(self, message: str):
        try:
            print(f"[user-service:{self.spec.user}] {message}", flush=True)
        except Exception:
            pass
        if self.on_log is not None:
            try:
                self.on_log(message)
            except Exception:
                pass

    def _reader(self, proc, out_queue):
        try:
            for line in proc.stdout:
                line = line.strip()
                if not line:
                    continue
                try:
                    out_queue.put(json.loads(line))
                except ValueError:
                    out_queue.put({"__bad__": line[:300]})
        except Exception:
            pass
        finally:
            out_queue.put({"__eof__": True})

    def _stderr_reader(self, proc):
        try:
            for line in proc.stderr:
                text = line.rstrip()
                if not text:
                    continue
                self.stderr_tail.append(text)
                self._log(text)
        except Exception:
            pass

    def kill(self):
        proc = self.proc
        self.proc = None
        self.queue = None
        if proc is None:
            return
        try:
            if proc.poll() is None:
                try:
                    proc.stdin.write(json.dumps({"op": "shutdown"}) + "\n")
                    proc.stdin.flush()
                except Exception:
                    pass
                try:
                    proc.wait(timeout=0.5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    try:
                        proc.wait(timeout=1.0)
                    except subprocess.TimeoutExpired:
                        pass
        except Exception:
            pass
        for stream in (proc.stdin, proc.stdout, proc.stderr):
            try:
                if stream:
                    stream.close()
            except Exception:
                pass

    def _start(self) -> str | None:
        self.kill()
        settings = {
            "max_memory": runtime_config.as_int(runtime_config.get("max_memory_bytes"), 64 * 1024 * 1024),
            "max_rows": runtime_config.as_int(runtime_config.get("max_rows"), 1000),
            "max_db_bytes": runtime_config.as_int(runtime_config.get("max_db_bytes"), 20 * 1024 * 1024),
            "startup_timeout": runtime_config.as_float(runtime_config.get("startup_timeout"), 5.0),
        }
        argv = [
            sys.executable,
            "-u",
            "-m",
            "src.user_runtime.runner",
            "--user",
            self.spec.user,
            "--service-dir",
            self.spec.service_dir,
            "--entry",
            self.spec.entry,
            "--db",
            self.spec.db_path,
            "--max-memory",
            str(settings["max_memory"]),
            "--max-rows",
            str(settings["max_rows"]),
            "--max-db-bytes",
            str(settings["max_db_bytes"]),
        ]
        env = os.environ.copy()
        env["PYTHONIOENCODING"] = "utf-8"
        env["PYTHONUTF8"] = "1"
        env.pop("PYTHONPATH", None)
        try:
            proc = subprocess.Popen(
                argv,
                cwd=Resource.get_executable_path(),
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                creationflags=CREATE_NO_WINDOW,
                env=env,
            )
        except Exception as exc:
            return f"无法启动沙箱进程: {exc}"
        out_queue: queue.Queue = queue.Queue()
        self.stderr_tail.clear()
        self._stderr_thread = threading.Thread(
            target=self._stderr_reader, args=(proc,), daemon=True
        )
        self._stderr_thread.start()
        threading.Thread(target=self._reader, args=(proc, out_queue), daemon=True).start()

        try:
            message = out_queue.get(timeout=settings["startup_timeout"])
        except queue.Empty:
            try:
                proc.kill()
            except Exception:
                pass
            return "用户服务启动超时"
        if message.get("ready") is True:
            self.proc = proc
            self.queue = out_queue
            self.entry_mtime = self._entry_signature()
            return None
        try:
            proc.kill()
        except Exception:
            pass
        error = message.get("error") or " ".join(self.stderr_tail) or "未知错误"
        return f"用户服务加载失败: {error}"

    def _ensure_started(self) -> str | None:
        signature = self._entry_signature()
        if signature is None:
            return "service/main.js 不存在"
        if self.proc is not None and self.proc.poll() is None and self.entry_mtime == signature:
            return None
        return self._start()

    def _rpc(self, op: str, fields: dict, timeout: float):
        """在持有 self.lock 的前提下调用沙箱子进程，返回 (200, message) 或 (错误码, 说明)。"""
        error = self._ensure_started()
        if error:
            self.kill()
            return 500, error
        self.last_used = time.time()
        self.msg_id += 1
        message_id = self.msg_id
        message = {"id": message_id, "op": op}
        message.update(fields)
        line = json.dumps(message, ensure_ascii=False) + "\n"
        try:
            self.proc.stdin.write(line)
            self.proc.stdin.flush()
        except Exception:
            tail = " ".join(self.stderr_tail)
            self.kill()
            return 502, f"用户服务进程异常退出: {tail}"[:500]

        deadline = time.time() + max(0.2, timeout)
        while True:
            remaining = deadline - time.time()
            if remaining <= 0:
                self.kill()
                return 504, "用户服务执行超时"
            try:
                incoming = self.queue.get(timeout=remaining)
            except queue.Empty:
                self.kill()
                return 504, "用户服务执行超时"
            if incoming.get("__eof__"):
                tail = " ".join(self.stderr_tail)
                self.kill()
                return 502, f"用户服务进程异常退出: {tail}"[:500]
            if incoming.get("id") != message_id:
                continue
            if not incoming.get("ok"):
                error_text = incoming.get("error") or "服务内部错误"
                if incoming.get("fatal"):
                    self.kill()
                return 500, error_text
            return 200, incoming

    def invoke(self, request: dict) -> tuple[int, dict, bytes]:
        timeout = runtime_config.as_float(runtime_config.get("request_timeout"), 3.0)
        max_response = runtime_config.as_int(runtime_config.get("max_response_bytes"), 2 * 1024 * 1024)
        with self.lock:
            status, payload = self._rpc("invoke", {"request": request}, timeout)
            if status != 200:
                return _json_error(status, payload)
            response = payload.get("response") or {}
            try:
                response_status = int(response.get("status", 200))
            except (TypeError, ValueError):
                response_status = 200
            if response_status < 100 or response_status > 599:
                response_status = 200
            headers = response.get("headers")
            headers = dict(headers) if isinstance(headers, dict) else {}
            try:
                body = base64.b64decode(response.get("body_b64") or "")
            except Exception:
                return _json_error(502, "用户服务响应无法解码")
            if len(body) > max_response:
                return _json_error(502, "用户服务响应过大")
            return response_status, headers, body

    def room_describe(self) -> dict:
        timeout = runtime_config.as_float(runtime_config.get("request_timeout"), 3.0)
        with self.lock:
            status, payload = self._rpc("room_describe", {}, timeout)
            if status != 200:
                return {"ok": False, "error": payload}
            result = payload.get("result")
            return result if isinstance(result, dict) else {"ok": False, "error": "房间配置异常"}

    def room_event(self, event: dict) -> dict:
        timeout = runtime_config.as_float(runtime_config.get("request_timeout"), 3.0)
        with self.lock:
            status, payload = self._rpc("room_event", {"event": event}, timeout)
            if status != 200:
                return {"ok": False, "error": payload}
            result = payload.get("result")
            return result if isinstance(result, dict) else {"ok": False, "error": "房间钩子返回异常"}


class UserRuntimeManager:
    # 每个用户最近的运行日志条数（内存环，运行时重启后清空）。
    LOG_BUFFER_LINES = 500

    def __init__(self):
        self._lock = threading.Lock()
        self._processes: dict[str, SandboxProcess] = {}
        self._logs_lock = threading.Lock()
        self._logs: dict[str, collections.deque] = {}
        self._closed = False
        self._reaper = threading.Thread(target=self._reap_loop, daemon=True)
        self._reaper.start()

    def record_log(self, username: str, message: str):
        """记录某用户的运行日志（控制台输出、加载错误、房间事件），供开发调试读取。"""
        name = str(username or "").strip()
        if not name:
            return
        text = str(message or "")
        if len(text) > 4000:
            text = text[:4000] + "...(truncated)"
        entry = {"ts": int(time.time() * 1000), "text": text}
        with self._logs_lock:
            buffer = self._logs.get(name)
            if buffer is None:
                buffer = collections.deque(maxlen=self.LOG_BUFFER_LINES)
                self._logs[name] = buffer
            buffer.append(entry)

    def logs(self, username: str, limit: int = 100) -> list[dict]:
        try:
            name = account.validate_username(str(username or "").strip())
        except Exception:
            return []
        try:
            count = max(1, min(int(limit), self.LOG_BUFFER_LINES))
        except (TypeError, ValueError):
            count = 100
        with self._logs_lock:
            buffer = self._logs.get(name)
            if not buffer:
                return []
            return list(buffer)[-count:]

    def _reap_loop(self):
        while not self._closed:
            time.sleep(30)
            try:
                self._reap_once()
            except Exception:
                pass

    def _reap_once(self):
        idle_limit = runtime_config.as_float(runtime_config.get("idle_seconds"), 300)
        max_children = runtime_config.as_int(runtime_config.get("max_children"), 16)
        now = time.time()
        stale = []
        with self._lock:
            items = list(self._processes.items())
        for user, proc in items:
            if now - proc.last_used < idle_limit:
                continue
            if proc.lock.acquire(blocking=False):
                try:
                    if now - proc.last_used >= idle_limit:
                        proc.kill()
                        stale.append(user)
                finally:
                    proc.lock.release()
        if stale:
            with self._lock:
                for user in stale:
                    current = self._processes.get(user)
                    if current is not None and current.proc is None:
                        self._processes.pop(user, None)
        if len(items) > max_children:
            ordered = sorted(items, key=lambda pair: pair[1].last_used)[: len(items) - max_children]
            for user, proc in ordered:
                if now - proc.last_used < 5:
                    continue
                if proc.lock.acquire(blocking=False):
                    try:
                        proc.kill()
                    finally:
                        proc.lock.release()
                    with self._lock:
                        if self._processes.get(user) is proc:
                            self._processes.pop(user, None)

    def _get_process(self, spec: ServiceSpec) -> SandboxProcess:
        with self._lock:
            proc = self._processes.get(spec.user)
            if (
                proc is None
                or proc.spec.entry != spec.entry
                or proc.spec.db_path != spec.db_path
                or proc.spec.service_dir != spec.service_dir
            ):
                if proc is not None:
                    proc.kill()
                proc = SandboxProcess(
                    spec,
                    on_log=lambda text, user=spec.user: self.record_log(user, text),
                )
                self._processes[spec.user] = proc
            return proc

    def invoke(self, username: str, request: dict) -> tuple[int, dict, bytes]:
        if not bool(runtime_config.get("enabled", True)):
            return _json_error(503, "用户轻服务未启用")
        spec = resolve_spec(username)
        if spec is None:
            return _json_error(404, "Not Found")
        proc = self._get_process(spec)
        status, headers, body = proc.invoke(request)
        if status == 404 and not os.path.isfile(spec.entry):
            with self._lock:
                if self._processes.get(spec.user) is proc:
                    self._processes.pop(spec.user, None)
            proc.kill()
        return status, headers, body

    def room_describe(self, username: str) -> dict:
        if not bool(runtime_config.get("enabled", True)):
            return {"ok": False, "error": "用户轻服务未启用"}
        spec = resolve_spec(username)
        if spec is None:
            return {"ok": False, "error": "该站点未配置轻服务"}
        proc = self._get_process(spec)
        return proc.room_describe()

    def room_event(self, username: str, event: dict) -> dict:
        if not bool(runtime_config.get("enabled", True)):
            return {"ok": False, "error": "用户轻服务未启用"}
        spec = resolve_spec(username)
        if spec is None:
            return {"ok": False, "error": "该站点未配置轻服务"}
        proc = self._get_process(spec)
        return proc.room_event(event)

    def shutdown(self):
        self._closed = True
        with self._lock:
            items = list(self._processes.values())
            self._processes.clear()
        for proc in items:
            proc.kill()
