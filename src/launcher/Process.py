"""进程/托管服务管理模块。

支持 python / exe / bat / command 四类服务，带日志捕获、健康检查和失败重启。
"""

import collections
import copy
import os
import re
import socket
import ssl
import subprocess
import sys
import threading
import time
import urllib.request
from typing import Any, Dict
from urllib.parse import urlparse, urlunparse

import psutil

import Resource
from src.config import PythonConfig


def _decode_output(data):
    """子进程输出统一转文本：优先 UTF-8，回退 GBK，最后 latin-1。"""
    if isinstance(data, str):
        return data
    for encoding in ("utf-8", "gbk", "latin-1"):
        try:
            return data.decode(encoding)
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="replace")


def _rewrite_port_tokens(tokens, new_port):
    """把 --port N / --port=N / -pN 里的端口替换成 new_port。"""
    result = [str(token) for token in tokens]
    changed = False
    for index, token in enumerate(result):
        if token in ("--port", "-p", "-P") and index + 1 < len(result):
            result[index + 1] = str(new_port)
            changed = True
        elif token.startswith("--port="):
            result[index] = "--port=" + str(new_port)
            changed = True
        elif re.match(r"^-p\d+$", token):
            result[index] = "-p" + str(new_port)
            changed = True
    return result, changed


class ProcessManager:
    """托管服务的启动、停止、监控与配置管理。"""

    def __init__(self):
        self.notify_chain = []
        self.log_callbacks = []
        self.process_status_cache = {}
        self.monitor_thread = None
        self.monitor_interval = 5
        # 健康探测：单次失败不判定不健康，连续失败达到阈值或持续超时确认窗口才告警
        self.health_probe_timeout = 5.0
        self.health_fail_threshold = 3
        self.health_confirm_sec = 15.0
        self.running = False
        self.child_processes: Dict[str, subprocess.Popen] = {}
        self.service_state: Dict[str, Dict[str, Any]] = {}
        self.manual_stop = set()
        self.log_buffers: Dict[str, collections.deque] = {}
        self.log_files: Dict[str, Any] = {}
        self.restart_counts: Dict[str, int] = {}
        self.programs = PythonConfig("config/launcher.py", default_config={})
        self.start_process_monitor()

    # ---------- notifications ----------
    def register_notify(self, callback):
        self.notify_chain.append(callback)

    def register_log_callback(self, callback):
        self.log_callbacks.append(callback)

    def notify_status(self, **kwargs):
        for callback in list(self.notify_chain):
            try:
                callback(**kwargs)
            except Exception:
                pass

    def log(self, message: str):
        print(message)

    # ---------- monitor ----------
    def start_process_monitor(self):
        if self.monitor_thread and self.monitor_thread.is_alive():
            self.running = False
            self.monitor_thread.join(timeout=2)
        self.running = True
        self.monitor_thread = threading.Thread(target=self.check_process_status, daemon=True)
        self.monitor_thread.start()
        self.log("进程监控后台线程已启动")

    def stop_process_monitor(self):
        self.running = False
        if self.monitor_thread and self.monitor_thread.is_alive():
            self.monitor_thread.join(timeout=2)

    def check_process_status(self):
        while self.running:
            try:
                for name in list(self.programs.keys()):
                    program = self.programs[name]
                    was_running = self.process_status_cache.get(name)
                    is_running = self.is_program_running(name)
                    healthy = self.check_health(name) if is_running else None
                    previous_health = (self.service_state.get(name) or {}).get("healthy")

                    if was_running is True and is_running is False:
                        self.log(f"检测到进程已结束: {name}")
                        if name not in self.manual_stop:
                            state = self.service_state.setdefault(name, {})
                            self.notify_status(
                                status="stopped", name=name, reason="exited",
                                exit_code=state.get("exit_code"),
                                started_at=state.get("started_at"),
                                restart_count=self.restart_counts.get(name, 0),
                            )
                        self._maybe_restart(name, program)
                    elif was_running is False and is_running is True:
                        self.log(f"检测到进程已启动: {name}")
                        self.notify_status(status="running", name=name)

                    if is_running and healthy is not None and healthy != previous_health:
                        self.notify_status(status="healthy" if healthy else "unhealthy", name=name)

                    if is_running and healthy is False:
                        self._maybe_health_restart(name, program)
                    elif healthy:
                        self.service_state.setdefault(name, {}).pop("unhealthy_since", None)

                    self.process_status_cache[name] = is_running
                    state = self.service_state.setdefault(name, {})
                    state.update({
                        "running": is_running,
                        "healthy": healthy if is_running else False,
                        "port": self.infer_port(program),
                        "url": self.service_url(program),
                    })
                    # 稳定运行 2 分钟后重置重启计数，避免历史失败次数导致永久放弃重启
                    if is_running and healthy is not False:
                        started_at = state.get("started_at") or 0
                        if started_at and time.time() * 1000 - started_at >= 120000:
                            if self.restart_counts.get(name):
                                self.restart_counts[name] = 0
            except Exception as e:
                self.log(f"进程监控循环出错: {e}")
            time.sleep(self.monitor_interval)
        self.log("进程监控后台线程已停止")

    def _maybe_health_restart(self, name, program):
        """进程还活着但端口不再响应时自动重启。

        Windows 的 Proactor accept 偶发 WinError 64，会让 uvicorn 的监听循环退出，
        但进程本身还在；健康检查持续失败时重启服务即可恢复。
        """
        if name in self.manual_stop or not self.running:
            return
        state = self.service_state.setdefault(name, {})
        if state.get("health_restart_running"):
            return
        now = time.time()
        since = state.get("unhealthy_since")
        if not since:
            state["unhealthy_since"] = now
            return
        if now - since < 30:
            return
        if now - state.get("last_health_restart", 0) < 60:
            return
        state["last_health_restart"] = now
        state["unhealthy_since"] = None
        state["health_restart_running"] = True
        self.log(f"服务 '{name}' 健康检查持续失败，自动重启")
        self.notify_status(status="health_restart", name=name)

        def _run():
            try:
                self.restart_process_by_name(name, reason="health_restart")
            finally:
                state["health_restart_running"] = False

        threading.Thread(target=_run, daemon=True).start()

    def _maybe_restart(self, name, program):
        policy = (program.get("restart") or {}).get("policy", "none")
        if policy != "on-failure" or name in self.manual_stop or not self.running:
            return
        max_retries = int((program.get("restart") or {}).get("max_retries", 3))
        count = self.restart_counts.get(name, 0)
        if count >= max_retries:
            self.notify_status(status="restart_given_up", name=name)
            return
        self.restart_counts[name] = count + 1
        delay = float((program.get("restart") or {}).get("backoff_sec", 3))
        self.log(f"服务 '{name}' 异常退出，{delay}s 后尝试重启 ({count + 1}/{max_retries})")
        threading.Timer(
            delay,
            lambda: self.running and name not in self.manual_stop
            and self.start_process_by_name(name),
        ).start()

    # ---------- helpers ----------
    @staticmethod
    def is_python_script(path: str) -> bool:
        return str(path).lower().endswith(".py")

    @staticmethod
    def resolve_path(path: str) -> str:
        if not path:
            return path
        if os.path.isabs(path):
            return os.path.normpath(path)
        return os.path.normpath(os.path.join(Resource.get_executable_path(), path))

    def get_python_executable(self) -> str:
        base = Resource.get_executable_path()
        candidates = [
            os.environ.get("LAUNCHER_PROGRAM_PYTHON"),
            os.path.join(base, ".venv", "Scripts", "python.exe"),
            os.path.join(base, "venv", "Scripts", "python.exe"),
        ]
        for candidate in candidates:
            if candidate and os.path.exists(candidate):
                return candidate
        return sys.executable

    def infer_port(self, program):
        """配置里没写 port 时，从 env/args/argv/command 推断。"""
        raw = program.get("port")
        if raw:
            try:
                return int(raw)
            except (TypeError, ValueError):
                pass
        env = program.get("env") or {}
        if env.get("PORT"):
            try:
                return int(env["PORT"])
            except (TypeError, ValueError):
                pass
        tokens = []
        if program.get("args"):
            tokens.extend(str(program["args"]).split())
        if program.get("argv"):
            tokens.extend(str(x) for x in program["argv"])
        if program.get("command"):
            tokens.extend(str(program["command"]).split())
        for index, token in enumerate(tokens):
            value = None
            if token in ("--port", "-p") and index + 1 < len(tokens):
                value = tokens[index + 1]
            elif token.startswith("--port="):
                value = token.split("=", 1)[1]
            if value and str(value).isdigit():
                return int(value)
        return None

    def service_url(self, program):
        url = program.get("url")
        if url:
            return url
        port = self.infer_port(program)
        return f"http://127.0.0.1:{port}" if port else None

    @staticmethod
    def infer_kind(program) -> str:
        kind = (program.get("kind") or "").strip().lower()
        if kind in ("python", "exe", "bat", "command"):
            return kind
        path = str(program.get("path") or "").lower()
        if path.endswith(".py"):
            return "python"
        if path.endswith(".bat") or path.endswith(".cmd"):
            return "bat"
        if path.endswith(".exe"):
            return "exe"
        return "command"

    def _log_path(self, name, program):
        raw = program.get("log_file") or f"log/services/{name}.log"
        return self.resolve_path(raw)

    def _env_for(self, program):
        env = os.environ.copy()
        for key, value in (program.get("env") or {}).items():
            env[str(key)] = str(value)
        return env

    def _build_launch(self, name, program):
        kind = self.infer_kind(program)
        path = self.resolve_path(program.get("path")) if program.get("path") else ""
        args = program.get("args") or ""
        argv = None

        if kind == "python":
            if not os.path.exists(path):
                raise FileNotFoundError(f"程序文件不存在: {path}")
            argv = [self.get_python_executable(), "-u", path] + args.split()
        elif kind == "bat":
            if not os.path.exists(path):
                raise FileNotFoundError(f"程序文件不存在: {path}")
            argv = ["cmd", "/d", "/s", "/c", path] + args.split()
        elif kind == "exe":
            if not os.path.exists(path):
                raise FileNotFoundError(f"程序文件不存在: {path}")
            argv = [path] + args.split()
        else:
            explicit = program.get("argv")
            if explicit:
                argv = [str(x) for x in explicit]
            elif program.get("command"):
                argv = ["cmd", "/d", "/s", "/c", str(program["command"])]
            elif path:
                argv = ["cmd", "/d", "/s", "/c", path] + args.split()
            else:
                raise ValueError("command 类型服务需要 argv 或 command")

        cwd = program.get("cwd") or None
        if cwd:
            cwd = self.resolve_path(cwd)
        elif path:
            cwd = os.path.dirname(os.path.abspath(path)) if os.path.isfile(path) else None
        return kind, argv, cwd

    # ---------- start ----------
    def start_process_by_name(self, name: str) -> bool:
        try:
            program = self.programs[name]
            if self.is_program_running(name):
                self.log(f"程序 '{name}' 已经在运行")
                return False

            kind, argv, cwd = self._build_launch(name, program)
            self.manual_stop.discard(name)
            log_path = self._log_path(name, program)
            os.makedirs(os.path.dirname(log_path), exist_ok=True)

            self.log(f"启动服务: {argv}")
            creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
            popen = subprocess.Popen(
                argv,
                cwd=cwd,
                env=self._env_for(program),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                creationflags=creationflags,
            )
            self.child_processes[name] = popen
            self.log_buffers.setdefault(name, collections.deque(maxlen=2000))
            self.log_files[name] = log_path

            state = self.service_state.setdefault(name, {})
            state.update({
                "running": True, "pid": popen.pid, "kind": kind,
                "started_at": int(time.time() * 1000), "exit_code": None,
                "healthy": None, "_grace_done": False, "unhealthy_since": None,
                "port": self.infer_port(program), "url": self.service_url(program),
            })
            # 让监控线程即使错过短暂的运行窗口，也能在下一次轮询时看到 True→False
            self.process_status_cache[name] = True

            threading.Thread(target=self._pump_output, args=(name, popen, log_path),
                             daemon=True).start()

            self.log(f"程序 '{name}' 已启动")
            self.notify_status(status="running", name=name, pid=popen.pid)
            return True
        except Exception as e:
            self.log(f"启动程序 '{name}' 失败: {e}")
            return False

    def _pump_output(self, name, popen, log_path):
        buffer = self.log_buffers.setdefault(name, collections.deque(maxlen=2000))
        try:
            with open(log_path, "a", encoding="utf-8", errors="replace") as fh:
                for raw in iter(popen.stdout.readline, b""):
                    if not raw:
                        break
                    line = _decode_output(raw).rstrip("\r\n")
                    buffer.append(line)
                    fh.write(line + "\n")
                    fh.flush()
                    if fh.tell() > 10 * 1024 * 1024:
                        fh.close()
                        self._rotate_log(log_path)
                        fh = open(log_path, "a", encoding="utf-8", errors="replace")
                    for callback in list(self.log_callbacks):
                        try:
                            callback(name, line)
                        except Exception:
                            pass
            code = popen.poll()
            if code is not None:
                self.service_state.setdefault(name, {})["exit_code"] = code
        except Exception:
            pass

    @staticmethod
    def _rotate_log(log_path):
        try:
            for index in (3, 2, 1):
                src = f"{log_path}.{index}"
                dst = f"{log_path}.{index + 1}"
                if os.path.exists(dst):
                    os.remove(dst)
                if os.path.exists(src):
                    os.replace(src, dst)
            if os.path.exists(log_path):
                os.replace(log_path, log_path + ".1")
        except Exception:
            pass

    # ---------- discovery ----------
    def is_program_running(self, name) -> bool:
        if isinstance(name, dict):
            name = name.get("name")
        if name not in self.programs:
            return False
        return self.find_process_by_name(name) is not None

    def find_process_by_name(self, name):
        if name not in self.programs:
            return None
        program = self.programs[name]

        popen = self.child_processes.get(name)
        if popen is not None:
            if popen.poll() is None:
                try:
                    return psutil.Process(popen.pid)
                except Exception:
                    pass
            else:
                code = popen.poll()
                if code is not None:
                    self.service_state.setdefault(name, {})["exit_code"] = code
                self.child_processes.pop(name, None)

        path = self.resolve_path(program.get("path")) if program.get("path") else ""
        args = program.get("args") or ""
        kind = self.infer_kind(program)

        if kind == "python" and path:
            return self._find_python_process(path, args)

        if kind == "exe" and path:
            proc = self._find_process_by_exe(path, args)
            if proc:
                return proc

        port = self.infer_port(program)
        if port:
            return self._find_listener_pid(port)
        return None

    def _find_process_by_exe(self, path, args):
        path_norm = os.path.normcase(os.path.normpath(path))
        arg_tokens = args.split()
        for proc in psutil.process_iter(['name', 'exe', 'cmdline']):
            try:
                exe = proc.info['exe']
                if not exe or os.path.normcase(os.path.normpath(exe)) != path_norm:
                    continue
                cmdline = proc.info['cmdline'] or []
                if all(token in cmdline for token in arg_tokens):
                    return proc
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                continue
        return None

    def _find_python_process(self, script_path: str, args: str):
        script_abs = os.path.normcase(os.path.abspath(script_path))
        arg_tokens = args.split()
        for proc in psutil.process_iter(['name', 'exe', 'cmdline']):
            try:
                cmdline = proc.info['cmdline'] or []
                if len(cmdline) < 2:
                    continue
                if 'python' not in os.path.basename(cmdline[0]).lower():
                    continue
                matched = False
                for arg in cmdline[1:]:
                    if arg.startswith('-'):
                        continue
                    if os.path.normcase(os.path.abspath(arg)) == script_abs:
                        matched = True
                        break
                if matched and all(token in cmdline for token in arg_tokens):
                    return proc
            except (psutil.NoSuchProcess, psutil.AccessDenied, ValueError, OSError):
                continue
        return None

    @staticmethod
    def _find_listener_pid(port):
        try:
            for conn in psutil.net_connections(kind="tcp"):
                if conn.status == psutil.CONN_LISTEN and conn.laddr and conn.laddr.port == int(port) and conn.pid:
                    try:
                        return psutil.Process(conn.pid)
                    except Exception:
                        return None
        except Exception:
            return None
        return None

    # ---------- health ----------
    def infer_ssl(self, program):
        url = str(program.get("url") or "").lower()
        if url.startswith("https://"):
            return True
        tokens = []
        if program.get("args"):
            tokens.extend(str(program["args"]).split())
        if program.get("argv"):
            tokens.extend(str(x) for x in program["argv"])
        if program.get("command"):
            tokens.extend(str(program["command"]).split())
        return any(token == "--ssl" or token.startswith("--ssl=") for token in tokens)

    def check_health(self, name):
        program = self.programs.get(name) or {}
        port = self.infer_port(program)
        health = program.get("health") or {}
        health_type = health.get("type") or ("http" if port else "none")
        if health_type == "none" or not port:
            return None
        state = self.service_state.setdefault(name, {})
        started_at = state.get("started_at") or 0
        grace = float(health.get("timeout", 30)) * 1000
        if started_at and (time.time() * 1000 - started_at) < grace and not state.get("_grace_done"):
            # 启动宽限期内探测失败只表示“尚未就绪”，不标记为不健康
            ok = self._health_probe(port, health_type, program, health)
            if ok:
                state["_grace_done"] = True
                self._reset_health_failures(state)
                return True
            return None
        ok = self._health_probe(port, health_type, program, health)
        if ok:
            self._reset_health_failures(state)
            return True
        if ok is None:
            return None
        # 防抖：需要连续失败达到阈值，或失败持续超过确认窗口，才判定为不健康
        now = time.time()
        fails = int(state.get("health_fail_count") or 0) + 1
        state["health_fail_count"] = fails
        first_fail = state.get("health_first_fail_at") or now
        state["health_first_fail_at"] = first_fail
        threshold = int(health.get("fail_threshold") or self.health_fail_threshold)
        confirm_sec = float(health.get("confirm_sec") or self.health_confirm_sec)
        if fails < threshold and (now - float(first_fail)) < confirm_sec:
            previous = state.get("healthy")
            return previous if previous is not None else None
        return False

    @staticmethod
    def _reset_health_failures(state):
        state["health_fail_count"] = 0
        state["health_first_fail_at"] = None

    def _health_probe(self, port, health_type, program, health):
        try:
            if health_type == "tcp":
                with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
                    sock.settimeout(1.0)
                    return sock.connect_ex(("127.0.0.1", int(port))) == 0
            if health_type == "http":
                scheme = "https" if self.infer_ssl(program) else "http"
                base = program.get("url") or f"{scheme}://127.0.0.1:{port}"
                if scheme == "https" and base.startswith("http://"):
                    base = "https://" + base[len("http://"):]
                path = health.get("path") or "/"
                url = base.rstrip("/") + (path if path.startswith("/") else "/" + path)
                context = ssl._create_unverified_context()
                with urllib.request.urlopen(url, timeout=self.health_probe_timeout, context=context) as response:
                    status = int(response.status)
                if "expect_status" in health:
                    return status == int(health["expect_status"])
                # 能正常响应（含 401/404）即视为服务健康
                return status < 500
        except Exception:
            return False
        return None

    # ---------- stop ----------
    def _notify_stopped(self, name, reason):
        self.process_status_cache[name] = False
        state = self.service_state.get(name) or {}
        self.notify_status(
            status="stopped", name=name, reason=reason,
            exit_code=state.get("exit_code"),
            started_at=state.get("started_at"),
            restart_count=self.restart_counts.get(name, 0),
        )

    def stop_process_by_name(self, name: str, retry: int = 1,
                             reason: str = "manual") -> bool:
        try:
            self.manual_stop.add(name)
            popen = self.child_processes.pop(name, None)
            proc = None
            if popen is not None and popen.poll() is None:
                try:
                    proc = psutil.Process(popen.pid)
                except Exception:
                    proc = None
            if proc is None:
                proc = self.find_process_by_name(name)
            if proc is None:
                self.log(f"未找到进程: {name}")
                self._notify_stopped(name, reason)
                self.service_state.setdefault(name, {})["running"] = False
                return True

            try:
                procs = [proc] + proc.children(recursive=True)
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                procs = [proc]

            self.log(f"终止进程: {', '.join(str(p.pid) for p in procs)}")
            for p in procs:
                try:
                    p.terminate()
                except Exception:
                    pass

            _, alive = psutil.wait_procs(procs, timeout=3)
            if alive:
                for p in alive:
                    try:
                        p.kill()
                    except Exception:
                        pass
                _, alive = psutil.wait_procs(alive, timeout=2)
                if alive:
                    self.log(f"无法终止进程: {name}")
                    self._notify_stopped(name, reason)
                    return False

            self.log(f"已终止程序: {name}")
            self.service_state.setdefault(name, {})["running"] = False
            self.service_state.setdefault(name, {})["healthy"] = False
            self._notify_stopped(name, reason)
            return True
        except Exception as e:
            self.log(f"终止程序 '{name}' 时出错: {e}")
            if retry > 0:
                time.sleep(0.5)
                return self.stop_process_by_name(name, retry - 1, reason)
            self._notify_stopped(name, reason)
            return False

    def restart_process_by_name(self, name, reason="restart"):
        self.manual_stop.add(name)
        try:
            self.stop_process_by_name(name, 2, reason=reason)
            time.sleep(1)
            return self.start_process_by_name(name)
        finally:
            # 启动失败时也不要留下陈旧的 manual_stop，否则后续崩溃会被误判为手动停止
            self.manual_stop.discard(name)

    # ---------- logs / snapshots ----------
    def get_service_logs(self, name, lines=100):
        buffer = self.log_buffers.get(name)
        if buffer:
            return {"name": name, "lines": list(buffer)[-int(lines):]}
        program = self.programs.get(name) or {}
        path = self._log_path(name, program)
        if os.path.exists(path):
            try:
                with open(path, "r", encoding="utf-8", errors="replace") as fh:
                    content = fh.readlines()
                return {"name": name, "lines": [line.rstrip("\n") for line in content[-int(lines):]]}
            except Exception as e:
                return {"error": str(e)}
        return {"name": name, "lines": []}

    def get_service_snapshot(self, name):
        program = self.programs.get(name)
        if program is None:
            return None
        state = dict(self.service_state.get(name) or {})
        state.update({
            "name": name,
            "display_name": program.get("display_name") or name,
            "kind": self.infer_kind(program),
            "path": program.get("path"),
            "args": program.get("args"),
            "argv": program.get("argv"),
            "command": program.get("command"),
            "cwd": program.get("cwd"),
            "env": program.get("env") or {},
            "port": self.infer_port(program),
            "url": self.service_url(program),
            "health": program.get("health") or {},
            "startup_with_windows": bool(program.get("startup_with_windows", False)),
            "log_file": self._log_path(name, program),
            "running": self.is_program_running(name),
        })
        return state

    # ---------- bulk ----------
    def start_all_programs(self) -> int:
        count = 0
        for name in list(self.programs.keys()):
            if not self.is_program_running(name) and self.start_process_by_name(name):
                count += 1
                time.sleep(0.5)
        return count

    def stop_all_running_programs(self) -> int:
        count = 0
        for name in list(self.programs.keys()):
            if self.is_program_running(name) and self.stop_process_by_name(name):
                count += 1
                time.sleep(0.3)
        return count

    def start_startup_programs(self) -> int:
        count = 0
        for program in list(self.programs.values()):
            if not program.get("startup_with_windows", False):
                continue
            name = program.get("name", "未命名")
            if not self.is_program_running(name) and self.start_process_by_name(name):
                count += 1
                time.sleep(0.5)
        return count

    def get_program_status(self) -> list:
        result = []
        for name, program in self.programs.items():
            result.append({
                "name": name,
                "display_name": program.get("display_name") or name,
                "running": self.is_program_running(name),
                "path": program.get("path", ""),
                "startup": program.get("startup_with_windows", False),
                "kind": self.infer_kind(program),
                "port": self.infer_port(program),
                "url": self.service_url(program),
                "healthy": (self.service_state.get(name) or {}).get("healthy"),
            })
        return result

    # ---------- config ----------
    def add_program(self, program: Dict[str, Any]):
        name = program.get("name") or f"未命名程序_{len(self.programs)}"
        self.programs[name] = program
        self.notify_status(status="added", name=name)

    def remove_program(self, program_name: str):
        try:
            if self.is_program_running(program_name):
                self.stop_process_by_name(program_name)
            del self.programs[program_name]
            self.notify_status(status="removed", name=program_name)
        except Exception as e:
            self.log(f"删除程序时出错: {e}")

    def _port_taken(self, port, exclude_name=None):
        """端口是否已被其他托管服务或本机进程占用。"""
        for name, program in list(self.programs.items()):
            if name == exclude_name:
                continue
            try:
                if self.infer_port(program) == int(port):
                    return name
            except (TypeError, ValueError):
                continue
        try:
            listener = self._find_listener_pid(int(port))
        except Exception:
            listener = None
        if listener is not None:
            # 如果是这个服务自己的进程（例如端口只写在项目配置里），不算冲突
            if exclude_name:
                own = self.find_process_by_name(exclude_name)
                if own is not None:
                    try:
                        own_pids = {own.pid} | {
                            child.pid for child in own.children(recursive=True)
                        }
                    except Exception:
                        own_pids = {own.pid}
                    if listener.pid in own_pids:
                        return None
            return "本机其他进程"
        return None

    def _apply_port_change(self, program, new_port, rewrite_url=True):
        """更新 program 的端口，并尽量同步启动参数、环境变量和 URL。"""
        old_port = self.infer_port(program)
        rewritten = False

        argv = program.get("argv")
        if isinstance(argv, list) and argv:
            new_argv, changed = _rewrite_port_tokens(argv, new_port)
            if changed:
                program["argv"] = new_argv
                rewritten = True

        args = program.get("args")
        if isinstance(args, str) and args.strip():
            tokens, changed = _rewrite_port_tokens(args.split(), new_port)
            if changed:
                program["args"] = " ".join(tokens)
                rewritten = True

        command = program.get("command")
        if isinstance(command, str) and command.strip():
            tokens, changed = _rewrite_port_tokens(command.split(), new_port)
            if changed:
                program["command"] = " ".join(tokens)
                rewritten = True

        env = program.get("env")
        if isinstance(env, dict):
            for key in list(env.keys()):
                if str(key).upper() == "PORT":
                    env[key] = str(new_port)
                    rewritten = True

        program["port"] = int(new_port)

        if rewrite_url:
            url = program.get("url")
            if isinstance(url, str) and url:
                try:
                    parsed = urlparse(url)
                    if parsed.hostname in ("127.0.0.1", "localhost", "0.0.0.0") and \
                            (parsed.port == old_port or parsed.port is None):
                        program["url"] = urlunparse(
                            parsed._replace(netloc=f"{parsed.hostname}:{new_port}")
                        )
                except ValueError:
                    pass
        return rewritten

    def update_program(self, program_name: str, updates: Dict[str, Any]):
        """更新托管服务配置；端口变化会同步改写启动参数并返回是否成功改写。"""
        if program_name not in self.programs:
            raise ValueError("程序不存在")
        updates = dict(updates or {})
        original = copy.deepcopy(dict(self.programs[program_name]))
        program = copy.deepcopy(original)
        was_running = self.is_program_running(program_name)

        new_name = str(updates.get("name") or program_name).strip()
        if not new_name:
            raise ValueError("程序名称不能为空")
        if new_name != program_name and new_name in self.programs:
            raise ValueError(f"程序名称已存在: {new_name}")

        new_port = None
        if "port" in updates:
            try:
                new_port = int(updates["port"])
            except (TypeError, ValueError):
                raise ValueError("端口必须是整数")
            if not 1 <= new_port <= 65535:
                raise ValueError("端口必须在 1-65535 之间")
            if new_port != self.infer_port(program):
                taken = self._port_taken(new_port, exclude_name=program_name)
                if taken:
                    raise ValueError(f"端口 {new_port} 已被占用: {taken}")

        for key, value in updates.items():
            if key == "port":
                continue
            program[key] = value

        port_rewritten = True
        if new_port is not None:
            port_rewritten = self._apply_port_change(
                program, new_port, rewrite_url=("url" not in updates)
            )

        # 只有真正影响启动的字段变化才需要重启
        launch_changed = False
        if new_port is not None and new_port != self.infer_port(original):
            launch_changed = True
        for key in ("name", "kind", "path", "args", "argv", "command", "cwd", "env"):
            if key in updates and updates[key] != original.get(key):
                launch_changed = True

        program["name"] = new_name
        if new_name != program_name:
            del self.programs[program_name]
        # 通过 __setitem__ 写入，触发 PythonConfig 持久化
        self.programs[new_name] = program
        self.notify_status(status="updated", name=new_name)
        return {
            "name": new_name,
            "port_rewritten": port_rewritten,
            "restart_required": was_running and launch_changed,
        }
