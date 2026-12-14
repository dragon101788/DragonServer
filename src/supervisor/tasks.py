"""8804 通用计划任务调度器。

定位：
- 长驻服务仍由 ProcessManager 管理（健康检查、失败重启、端口）。
- 本模块管理一次性/定时/启动项任务：python 脚本、命令行、维护作业等。

任务定义保存在 config/tasks.json（gitignored），运行状态在 data/tasks/。
不依赖任何系统计划任务，随 8804 启动/退出。
"""

from __future__ import annotations

import copy
import datetime as dt
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import threading
import time
from typing import Optional

import Resource

TASKS_REL = os.path.join("config", "tasks.json")
STATE_REL = os.path.join("data", "tasks", "state.json")
HISTORY_REL = os.path.join("data", "tasks", "history.jsonl")
LOG_REL = os.path.join("log", "tasks")
CREATE_NO_WINDOW = 0x08000000 if os.name == "nt" else 0
ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")

SCHEDULE_TYPES = ("manual", "startup", "interval", "daily", "weekly", "cron", "once")
KINDS = ("python", "command")
MAX_CONCURRENT = 5

DEFAULT_TASK = {
    "id": "",
    "name": "",
    "enabled": True,
    "kind": "command",
    "path": "",
    "args": "",
    "command": "",
    "argv": [],
    "cwd": "",
    "env": {},
    "timeout_sec": 1200,
    "concurrency": "skip",
    "schedule": {
        "type": "manual",
        "hour": 3,
        "minute": 30,
        "weekday": 0,
        "interval_sec": 3600,
        "cron": "",
        "at": "",
        "run_on_start": True,
        "startup_delay_sec": 120,
    },
}


def _log(message: str) -> None:
    line = f"{time.strftime('%Y-%m-%d %H:%M:%S')} {message}"
    try:
        path = os.path.join(Resource.get_executable_path(), "log", "tasks", "scheduler.log")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(line + "\n")
    except OSError:
        pass
    try:
        print(f"[tasks] {line}")
    except Exception:
        pass


def _decode_output(data: bytes) -> str:
    for encoding in ("utf-8", "gbk", "latin-1"):
        try:
            return data.decode(encoding)
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="replace")


def _clean_line(line: str) -> str:
    return CONTROL_RE.sub("", ANSI_RE.sub("", line)).replace("\r", "")[:2000]


def _slug(text: str) -> str:
    value = re.sub(r"[^a-z0-9_-]+", "-", str(text or "").strip().lower())
    value = value.strip("-")[:64]
    return value or f"task-{int(time.time())}"


def _iso(ts) -> Optional[str]:
    if not ts:
        return None
    try:
        return dt.datetime.fromtimestamp(float(ts)).astimezone().isoformat(timespec="seconds")
    except (TypeError, ValueError, OSError):
        return None


def _as_int(value, default, low, high):
    try:
        number = int(value)
    except (TypeError, ValueError):
        number = default
    return max(low, min(high, number))


def _as_bool(value, default=False) -> bool:
    if value is None:
        return default
    if isinstance(value, str):
        return value.strip().lower() in ("1", "true", "yes", "on")
    return bool(value)


def _parse_datetime(value) -> tuple[dt.datetime, str]:
    """解析本地执行时间，返回 (本地 naive datetime, 标准化 ISO 字符串)。"""
    if isinstance(value, (int, float)):
        moment = dt.datetime.fromtimestamp(float(value))
        return moment, moment.isoformat(timespec="seconds")
    text = str(value or "").strip()
    if not text:
        raise ValueError("一次性任务需要执行时间 schedule.at")
    if re.fullmatch(r"\d+(\.\d+)?", text):
        moment = dt.datetime.fromtimestamp(float(text))
        return moment, moment.isoformat(timespec="seconds")
    candidate = text[:-1] + "+00:00" if text.endswith(("Z", "z")) else text
    parsed = None
    for attempt in (candidate, candidate.replace(" ", "T", 1)):
        try:
            parsed = dt.datetime.fromisoformat(attempt)
            break
        except ValueError:
            continue
    if parsed is None:
        raise ValueError(f"无法解析执行时间: {value}（示例 2026-12-15T08:00:00）")
    if parsed.tzinfo is not None:
        parsed = parsed.astimezone().replace(tzinfo=None)
    return parsed, parsed.isoformat(timespec="seconds")


# ---------------------------------------------------------------- cron

def _parse_cron_field(field: str, low: int, high: int) -> tuple[set, bool]:
    field = str(field or "").strip()
    if not field:
        raise ValueError("cron 字段为空")
    any_value = field == "*"
    values: set[int] = set()
    for part in field.split(","):
        part = part.strip()
        if not part:
            raise ValueError(f"无效 cron 字段: {field}")
        step = 1
        if "/" in part:
            part, step_text = part.split("/", 1)
            step = int(step_text)
            if step <= 0:
                raise ValueError(f"无效 cron 步长: {field}")
        if part == "*":
            start, end = low, high
        elif "-" in part:
            a, b = part.split("-", 1)
            start, end = int(a), int(b)
        else:
            start = end = int(part)
        if start < low or end > high or start > end:
            raise ValueError(f"cron 值超出范围: {field}")
        values.update(range(start, end + 1, step))
    return values, any_value


def parse_cron(expr: str):
    fields = str(expr or "").split()
    if len(fields) != 5:
        raise ValueError("cron 需要 5 段：分 时 日 月 周")
    minutes, _ = _parse_cron_field(fields[0], 0, 59)
    hours, _ = _parse_cron_field(fields[1], 0, 23)
    doms, dom_any = _parse_cron_field(fields[2], 1, 31)
    months, _ = _parse_cron_field(fields[3], 1, 12)
    dows, dow_any = _parse_cron_field(fields[4], 0, 7)
    dows = {0 if value == 7 else value for value in dows}
    return minutes, hours, doms, months, dows, dom_any, dow_any


def _cron_matches(parsed, moment: dt.datetime) -> bool:
    minutes, hours, doms, months, dows, dom_any, dow_any = parsed
    if moment.minute not in minutes or moment.hour not in hours:
        return False
    if moment.month not in months:
        return False
    dom_ok = moment.day in doms
    dow_ok = (moment.isoweekday() % 7) in dows
    if not dom_any and not dow_any:
        return dom_ok and dow_ok
    if not dom_any and dow_any:
        return dom_ok
    if dom_any and not dow_any:
        return dow_ok
    return True


def next_cron(expr: str, after: dt.datetime) -> Optional[dt.datetime]:
    parsed = parse_cron(expr)
    moment = after.replace(second=0, microsecond=0) + dt.timedelta(minutes=1)
    limit = moment + dt.timedelta(days=366)
    while moment < limit:
        if _cron_matches(parsed, moment):
            return moment
        moment += dt.timedelta(minutes=1)
    return None


# ---------------------------------------------------------------- task model

def normalize_task(raw: dict, existing: Optional[dict] = None) -> dict:
    if not isinstance(raw, dict):
        raise ValueError("任务必须是对象")
    base = copy.deepcopy(existing or DEFAULT_TASK)
    task = copy.deepcopy(base)
    for key in ("name", "kind", "path", "args", "command", "argv", "cwd", "env",
                "timeout_sec", "concurrency"):
        if key in raw:
            task[key] = raw[key]
    if "enabled" in raw:
        task["enabled"] = _as_bool(raw["enabled"], True)

    raw_schedule = raw.get("schedule")
    if isinstance(raw_schedule, dict):
        task["schedule"] = {**(task.get("schedule") or {}), **raw_schedule}
    schedule = task["schedule"]
    schedule["type"] = str(schedule.get("type") or "manual")
    if schedule["type"] not in SCHEDULE_TYPES:
        raise ValueError(f"不支持的 schedule.type: {schedule['type']}")
    schedule["hour"] = _as_int(schedule.get("hour"), 3, 0, 23)
    schedule["minute"] = _as_int(schedule.get("minute"), 30, 0, 59)
    schedule["weekday"] = _as_int(schedule.get("weekday"), 0, 0, 6)
    schedule["interval_sec"] = _as_int(schedule.get("interval_sec"), 3600, 30, 31_536_000)
    schedule["startup_delay_sec"] = _as_int(
        schedule.get("startup_delay_sec"), 120, 0, 86_400
    )
    schedule["run_on_start"] = _as_bool(schedule.get("run_on_start"), True)
    schedule["cron"] = str(schedule.get("cron") or "").strip()
    if schedule["type"] == "cron":
        parse_cron(schedule["cron"])  # 校验
    if schedule["type"] == "once":
        raw_at = schedule.get("at") or schedule.get("run_at") or schedule.get("datetime")
        if not raw_at:
            raise ValueError("一次性任务需要执行时间 schedule.at（例如 2026-12-15T08:00:00）")
        _, schedule["at"] = _parse_datetime(raw_at)
    else:
        schedule["at"] = str(schedule.get("at") or "").strip()

    task["kind"] = str(task.get("kind") or "command").lower()
    if task["kind"] not in KINDS:
        raise ValueError(f"不支持的 kind: {task['kind']}")
    task["name"] = str(task.get("name") or "").strip()
    if not task["name"]:
        raise ValueError("任务名称不能为空")
    task["path"] = str(task.get("path") or "").strip()
    task["args"] = str(task.get("args") or "")
    task["command"] = str(task.get("command") or "").strip()
    task["cwd"] = str(task.get("cwd") or "").strip()
    task["argv"] = [str(item) for item in (task.get("argv") or [])]
    task["env"] = task.get("env") if isinstance(task.get("env"), dict) else {}
    task["timeout_sec"] = _as_int(task.get("timeout_sec"), 1200, 10, 86_400)
    task["concurrency"] = str(task.get("concurrency") or "skip").lower()
    if task["concurrency"] not in ("skip", "queue"):
        task["concurrency"] = "skip"

    if task["kind"] == "python":
        if not task["path"]:
            raise ValueError("python 任务需要 path")
    else:
        if not task["command"] and not task["argv"]:
            raise ValueError("command 任务需要 command 或 argv")

    existing_id = (existing or {}).get("id") or ""
    task_id = str(raw.get("id") or existing_id).strip().lower()
    if existing_id:
        task["id"] = existing_id
    else:
        task["id"] = _slug(task_id or task["name"])
        if not ID_RE.match(task["id"]):
            raise ValueError("任务 id 只能包含小写字母、数字、-、_")
        task["created_at"] = int(time.time())
    task["updated_at"] = int(time.time())
    return task


# ---------------------------------------------------------------- runner

class TaskRun:
    def __init__(self, scheduler, task: dict, trigger: str):
        self.scheduler = scheduler
        self.task = copy.deepcopy(task)
        self.trigger = trigger
        self.stop_event = threading.Event()
        self.proc: Optional[subprocess.Popen] = None
        self.started_at = time.time()
        self.thread = threading.Thread(
            target=self._run, name=f"task-{task['id']}", daemon=True
        )

    def start(self):
        self.thread.start()

    def stop(self):
        self.stop_event.set()

    def _kill(self):
        proc = self.proc
        if proc is None or proc.poll() is not None:
            return
        try:
            if os.name == "nt":
                subprocess.run(
                    ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                    capture_output=True,
                    creationflags=CREATE_NO_WINDOW,
                    timeout=10,
                )
            else:
                import signal

                os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass

    def _run(self):
        task = self.task
        task_id = task["id"]
        log_path = self.scheduler.log_path(task_id)
        self.scheduler._rotate_log(log_path)
        started = time.time()
        timed_out = False
        stopped = False
        exit_code = None
        error = ""

        try:
            argv, cwd = self.scheduler.build_command(task)
            env = os.environ.copy()
            env.update({str(k): str(v) for k, v in (task.get("env") or {}).items()})
            env["PYTHONIOENCODING"] = "utf-8"
            env["PYTHONUTF8"] = "1"

            self.scheduler._write_log(
                log_path,
                f"\n===== {time.strftime('%Y-%m-%d %H:%M:%S')} 开始执行（{self.trigger}） =====\n"
                f"命令: {' '.join(argv)}\n",
            )
            self.scheduler._publish_log(task_id, f"===== {time.strftime('%H:%M:%S')} 开始执行 =====")

            kwargs = {}
            if os.name == "nt":
                kwargs["creationflags"] = CREATE_NO_WINDOW
            else:
                kwargs["start_new_session"] = True
            self.proc = subprocess.Popen(
                argv,
                cwd=cwd,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                **kwargs,
            )

            def reader():
                if self.proc is None or self.proc.stdout is None:
                    return
                for raw in iter(self.proc.stdout.readline, b""):
                    if not raw:
                        break
                    line = _decode_output(raw).rstrip("\r\n")
                    if not line:
                        continue
                    clean = _clean_line(line)
                    # 脚本自己带时间戳时不再重复加前缀
                    prefix = ""
                    if not re.match(r"^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}", clean):
                        prefix = f"[{time.strftime('%H:%M:%S')}] "
                    self.scheduler._write_log(log_path, f"{prefix}{clean}\n")
                    self.scheduler._publish_log(task_id, clean)

            reader_thread = threading.Thread(target=reader, daemon=True)
            reader_thread.start()

            while self.proc.poll() is None:
                if self.stop_event.is_set():
                    stopped = True
                    self._kill()
                    break
                if time.time() - started > int(task["timeout_sec"]):
                    timed_out = True
                    self._kill()
                    break
                time.sleep(0.5)

            try:
                exit_code = self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self._kill()
            reader_thread.join(timeout=3)
        except Exception as exc:
            error = f"{type(exc).__name__}: {exc}"
            self.scheduler._write_log(log_path, f"[{time.strftime('%H:%M:%S')}] 启动失败: {error}\n")
            self.scheduler._publish_log(task_id, f"启动失败: {error}")
        finally:
            duration = int(time.time() - started)
            if timed_out:
                result = "timeout"
            elif stopped:
                result = "stopped"
            elif error:
                result = "failed"
            elif exit_code == 0:
                result = "ok"
            else:
                result = "failed"
            if exit_code is None and not error and not timed_out and not stopped:
                exit_code = self.proc.poll() if self.proc else None
            self.scheduler._write_log(
                log_path,
                f"===== {time.strftime('%Y-%m-%d %H:%M:%S')} 结束 result={result} "
                f"exit={exit_code} duration={duration}s =====\n",
            )
            self.scheduler._on_finished(self, result, exit_code, duration, error)


# ---------------------------------------------------------------- scheduler

class TaskScheduler:
    def __init__(self, root: str = None, hub=None):
        self.root = os.path.abspath(root or Resource.get_executable_path())
        self.tasks_path = os.path.join(self.root, TASKS_REL)
        self.state_path = os.path.join(self.root, STATE_REL)
        self.history_path = os.path.join(self.root, HISTORY_REL)
        self.hub = hub
        self._tasks: dict[str, dict] = {}
        self._state: dict[str, dict] = {}
        self._runners: dict[str, TaskRun] = {}
        self._next_runs: dict[str, Optional[float]] = {}
        self._startup_ran: set[str] = set()
        self._started_ts = time.time()
        self._running = False
        self._thread = None
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._lock = threading.RLock()

    # ---------- lifecycle ----------
    def start(self):
        if self._running:
            return False
        os.makedirs(os.path.join(self.root, LOG_REL), exist_ok=True)
        os.makedirs(os.path.dirname(self.state_path), exist_ok=True)
        self._load_tasks()
        self._load_state()
        self._started_ts = time.time()
        self._recompute_all()
        self._running = True
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name="task-scheduler", daemon=True)
        self._thread.start()
        _log(f"任务调度器已启动，共 {len(self._tasks)} 个任务")
        return True

    def stop(self):
        self._running = False
        self._stop.set()
        self._wake.set()
        with self._lock:
            runners = list(self._runners.values())
        for runner in runners:
            runner.stop()
        for runner in runners:
            if runner.thread.is_alive():
                runner.thread.join(timeout=3)
        if self._thread is not None and self._thread.is_alive():
            self._thread.join(timeout=3)
        self._thread = None
        _log("任务调度器已停止")

    def set_hub(self, hub):
        self.hub = hub

    def _publish_log(self, task_id: str, line: str):
        if self.hub is not None:
            try:
                self.hub.publish_task_log(task_id, line)
            except Exception:
                pass

    def _publish_status(self, task_id: str, **event):
        if self.hub is not None:
            try:
                self.hub.publish_task_status(task_id, **event)
            except Exception:
                pass

    # ---------- persistence ----------
    def _load_tasks(self):
        if not os.path.exists(self.tasks_path):
            seed = self._seed_tasks()
            self._tasks = {task["id"]: task for task in seed}
            self._persist_tasks()
            return
        try:
            with open(self.tasks_path, "r", encoding="utf-8") as handle:
                data = json.load(handle)
        except (OSError, ValueError) as exc:
            _log(f"读取 {self.tasks_path} 失败: {exc}")
            self._tasks = {}
            return
        raw = data.get("tasks") if isinstance(data, dict) else data
        tasks = {}
        for item in raw if isinstance(raw, list) else []:
            try:
                task = normalize_task(item)
                # 加载时保留原时间戳，避免每次重启都把“首次运行基线”推到当前时间。
                for key in ("created_at", "updated_at"):
                    if item.get(key):
                        try:
                            task[key] = int(item[key])
                        except (TypeError, ValueError):
                            pass
                tasks[task["id"]] = task
            except Exception as exc:
                _log(f"忽略无效任务 {item!r}: {exc}")
        self._tasks = tasks

    def _seed_tasks(self) -> list[dict]:
        # 没有阿里云/证书配置的机器不凭空创建 SSL 任务。
        if not os.path.exists(os.path.join(self.root, "config", "aliyun.py")):
            return []
        return [normalize_task({
            "id": "ssl-renew",
            "name": "SSL 证书续期",
            "enabled": True,
            "kind": "python",
            "path": "scripts/ssl_renew.py",
            "schedule": {
                "type": "daily",
                "hour": 3,
                "minute": 30,
                "run_on_start": True,
                "startup_delay_sec": 120,
            },
            "timeout_sec": 1200,
        })]

    def _persist_tasks(self):
        try:
            os.makedirs(os.path.dirname(self.tasks_path), exist_ok=True)
            payload = {"version": 1, "tasks": list(self._tasks.values())}
            tmp = self.tasks_path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as handle:
                json.dump(payload, handle, ensure_ascii=False, indent=2)
            os.replace(tmp, self.tasks_path)
        except OSError as exc:
            _log(f"保存任务失败: {exc}")

    def _load_state(self):
        try:
            with open(self.state_path, "r", encoding="utf-8") as handle:
                data = json.load(handle)
            raw = data.get("tasks") if isinstance(data, dict) else {}
            self._state = raw if isinstance(raw, dict) else {}
            # 上次 8804 退出时可能留下 running=true，启动时统一复位。
            for item in self._state.values():
                if isinstance(item, dict):
                    item["running"] = False
        except (OSError, ValueError):
            self._state = {}

    def _save_state(self):
        try:
            os.makedirs(os.path.dirname(self.state_path), exist_ok=True)
            tmp = self.state_path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as handle:
                json.dump({"tasks": self._state}, handle, ensure_ascii=False, indent=2)
            os.replace(tmp, self.state_path)
        except OSError:
            pass

    def _append_history(self, record: dict):
        try:
            os.makedirs(os.path.dirname(self.history_path), exist_ok=True)
            with open(self.history_path, "a", encoding="utf-8") as handle:
                handle.write(json.dumps(record, ensure_ascii=False) + "\n")
        except OSError:
            pass

    # ---------- CRUD ----------
    def list_tasks(self) -> list[dict]:
        with self._lock:
            tasks = [copy.deepcopy(task) for task in self._tasks.values()]
        return [self._decorate(task) for task in tasks]

    def get_task(self, task_id: str) -> Optional[dict]:
        with self._lock:
            task = self._tasks.get(task_id)
            return copy.deepcopy(task) if task else None

    def describe_task(self, task_id: str) -> Optional[dict]:
        task = self.get_task(task_id)
        return self._decorate(task) if task else None

    def get_state(self, task_id: str) -> dict:
        with self._lock:
            return copy.deepcopy(self._state.get(task_id) or {})

    def add_task(self, raw: dict) -> dict:
        task = normalize_task(raw)
        with self._lock:
            if task["id"] in self._tasks:
                raise ValueError(f"任务已存在: {task['id']}")
            self._tasks[task["id"]] = task
            self._next_runs[task["id"]] = self._compute_next_ts(task)
            self._persist_tasks()
        _log(f"新增任务: {task['id']} ({task['name']})")
        return self._decorate(task)

    def update_task(self, task_id: str, raw: dict) -> dict:
        with self._lock:
            existing = self._tasks.get(task_id)
            if existing is None:
                raise KeyError(task_id)
            task = normalize_task(raw, existing)
            self._tasks[task_id] = task
            self._next_runs[task_id] = self._compute_next_ts(task)
            self._persist_tasks()
        _log(f"更新任务: {task_id}")
        return self._decorate(task)

    def remove_task(self, task_id: str) -> bool:
        with self._lock:
            if task_id not in self._tasks:
                return False
            runner = self._runners.get(task_id)
        if runner and runner.thread.is_alive():
            runner.stop()
            runner.thread.join(timeout=3)
        with self._lock:
            self._tasks.pop(task_id, None)
            self._state.pop(task_id, None)
            self._next_runs.pop(task_id, None)
            self._runners.pop(task_id, None)
            self._persist_tasks()
            self._save_state()
        _log(f"删除任务: {task_id}")
        return True

    def run_now(self, task_id: str) -> bool:
        with self._lock:
            task = self._tasks.get(task_id)
            if task is None:
                raise KeyError(task_id)
            if not task.get("enabled", True):
                raise ValueError("任务已禁用")
            runner = self._runners.get(task_id)
            if runner is not None and runner.thread.is_alive():
                return False
            runner = TaskRun(self, task, "manual")
            self._runners[task_id] = runner
            self._state.setdefault(task_id, {})["running"] = True
        self._publish_status(task_id, running=True, trigger="manual")
        runner.start()
        return True

    def stop_task(self, task_id: str) -> bool:
        with self._lock:
            runner = self._runners.get(task_id)
        if runner is None or not runner.thread.is_alive():
            return False
        runner.stop()
        return True

    def is_running(self, task_id: str) -> bool:
        with self._lock:
            runner = self._runners.get(task_id)
            return runner is not None and runner.thread.is_alive()

    # ---------- execution helpers ----------
    def _python_executable(self) -> str:
        if os.name == "nt":
            candidate = os.path.join(self.root, ".venv", "Scripts", "python.exe")
        else:
            candidate = os.path.join(self.root, ".venv", "bin", "python")
        return candidate if os.path.exists(candidate) else sys.executable

    def _resolve(self, path: str) -> str:
        if not path:
            return self.root
        return os.path.normpath(
            path if os.path.isabs(path) else os.path.join(self.root, path)
        )

    def build_command(self, task: dict) -> tuple[list[str], str]:
        cwd = self._resolve(task.get("cwd") or "")
        if task["kind"] == "python":
            path = self._resolve(task["path"])
            args = shlex.split(task.get("args") or "", posix=(os.name != "nt"))
            return [self._python_executable(), "-u", path, *args], cwd
        argv = task.get("argv") or []
        if argv:
            return [str(item) for item in argv], cwd
        if os.name == "nt":
            return ["cmd", "/d", "/s", "/c", task["command"]], cwd
        return ["/bin/sh", "-c", task["command"]], cwd

    def log_path(self, task_id: str) -> str:
        safe = re.sub(r"[^A-Za-z0-9_-]", "_", task_id)[:80] or "task"
        return os.path.join(self.root, LOG_REL, f"{safe}.log")

    def _rotate_log(self, path: str, max_bytes: int = 5 * 1024 * 1024):
        try:
            if os.path.exists(path) and os.path.getsize(path) > max_bytes:
                backup = path + ".1"
                if os.path.exists(backup):
                    os.remove(backup)
                shutil.move(path, backup)
        except OSError:
            pass

    def _write_log(self, path: str, text: str):
        try:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "a", encoding="utf-8") as handle:
                handle.write(text)
        except OSError:
            pass

    def get_logs(self, task_id: str, lines: int = 300) -> dict:
        if self.get_task(task_id) is None:
            raise KeyError(task_id)
        path = self.log_path(task_id)
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as handle:
                content = handle.readlines()
            return {"id": task_id, "lines": [line.rstrip("\n") for line in content[-int(lines):]]}
        except OSError:
            return {"id": task_id, "lines": []}

    # ---------- scheduling ----------
    def _decorate(self, task: dict) -> dict:
        task_id = task["id"]
        state = self.get_state(task_id)
        running = self.is_running(task_id)
        next_ts = self._next_runs.get(task_id)
        return {
            **task,
            "running": running,
            "state": state,
            "next_run": _iso(next_ts),
            "schedule_text": self.schedule_text(task),
            "log_file": os.path.relpath(self.log_path(task_id), self.root).replace("\\", "/"),
        }

    def _loop(self):
        while not self._stop.is_set():
            try:
                self._tick()
            except Exception as exc:
                _log(f"调度循环异常: {exc}")
            self._stop.wait(2)

    def _tick(self):
        now = time.time()
        # 给 8804 的 HTTP 服务和受管服务一点启动时间，避免任务在 API 尚未就绪时运行。
        if now - self._started_ts < 10:
            return
        with self._lock:
            tasks = [copy.deepcopy(task) for task in self._tasks.values()]
            runners = dict(self._runners)
        alive = sum(1 for runner in runners.values() if runner.thread.is_alive())

        for task in tasks:
            task_id = task["id"]
            if not task.get("enabled", True):
                continue
            if alive >= MAX_CONCURRENT:
                break
            runner = runners.get(task_id)
            if runner is not None and runner.thread.is_alive():
                continue
            with self._lock:
                next_ts = self._next_runs.get(task_id)
                if next_ts is None:
                    next_ts = self._compute_next_ts(task)
                    self._next_runs[task_id] = next_ts
            if next_ts is None or now < next_ts:
                continue
            with self._lock:
                if task_id in self._runners and self._runners[task_id].thread.is_alive():
                    continue
                runner = TaskRun(self, task, "schedule")
                self._runners[task_id] = runner
                self._state.setdefault(task_id, {})["running"] = True
                if task["schedule"]["type"] == "startup":
                    self._startup_ran.add(task_id)
                alive += 1
            self._publish_status(task_id, running=True, trigger="schedule")
            runner.start()

    def _compute_next_ts(self, task: dict) -> Optional[float]:
        sched = task["schedule"]
        kind = sched["type"]
        task_id = task["id"]
        now = time.time()
        if kind == "manual":
            return None
        if kind == "startup":
            if task_id in self._startup_ran:
                return None
            return self._started_ts + int(sched["startup_delay_sec"])
        if kind == "once":
            state = self._state.get(task_id) or {}
            if state.get("last_run_ts") or state.get("last_result"):
                return None
            try:
                moment, _ = _parse_datetime(sched.get("at"))
            except ValueError:
                return None
            # 到期后即触发；若 8804 当时未运行，重启后立即补跑一次。
            return moment.timestamp()

        state = self._state.get(task_id) or {}
        last = state.get("last_run_ts")
        run_on_start = bool(sched.get("run_on_start", True))
        created = task.get("updated_at") or task.get("created_at") or self._started_ts

        if kind == "interval":
            interval = int(sched["interval_sec"])
            if last:
                return float(last) + interval
            if run_on_start:
                return time.time()
            return float(created) + interval

        # 从未跑过且允许启动补跑：直接视为到期，不用 1970 年做基准
        # （Windows 上部分 1970 日期 timestamp() 会抛 OSError）。
        if not last and run_on_start:
            return time.time()

        after = dt.datetime.fromtimestamp(float(last or created))
        if kind == "daily":
            hour, minute = int(sched["hour"]), int(sched["minute"])
            candidate = after.replace(hour=hour, minute=minute, second=0, microsecond=0)
            if candidate <= after:
                candidate += dt.timedelta(days=1)
            return candidate.timestamp()
        if kind == "weekly":
            hour, minute = int(sched["hour"]), int(sched["minute"])
            weekday = int(sched["weekday"])  # 0=周一
            candidate = after.replace(hour=hour, minute=minute, second=0, microsecond=0)
            delta = (weekday - candidate.weekday()) % 7
            candidate += dt.timedelta(days=delta)
            if candidate <= after:
                candidate += dt.timedelta(days=7)
            return candidate.timestamp()
        if kind == "cron":
            candidate = next_cron(sched["cron"], after)
            return candidate.timestamp() if candidate else None
        return None

    def _recompute_all(self):
        with self._lock:
            for task in self._tasks.values():
                self._next_runs[task["id"]] = self._compute_next_ts(task)

    def _on_finished(self, runner: TaskRun, result: str, exit_code, duration, error):
        task_id = runner.task["id"]
        finished = time.time()
        with self._lock:
            if self._runners.get(task_id) is runner:
                self._runners.pop(task_id, None)
            state = self._state.setdefault(task_id, {})
            state.update({
                "running": False,
                "last_run": time.strftime("%Y-%m-%d %H:%M:%S"),
                "last_run_ts": int(runner.started_at),
                "last_finished_ts": int(finished),
                "last_result": result,
                "last_exit_code": exit_code,
                "last_duration_sec": duration,
                "last_trigger": runner.trigger,
                "last_error": error,
            })
            current = self._tasks.get(task_id)
            if result == "ok":
                state["last_success"] = state["last_run"]
            once = current is not None and (current.get("schedule") or {}).get("type") == "once"
            if once:
                # 一次性任务执行完即删除配置（日志与历史保留）。
                self._tasks.pop(task_id, None)
                self._next_runs.pop(task_id, None)
                self._state.pop(task_id, None)
                self._persist_tasks()
                self._save_state()
                _log(f"一次性任务已执行并自动删除: {task_id}")
            else:
                if current is not None:
                    self._next_runs[task_id] = self._compute_next_ts(current)
                else:
                    self._next_runs.pop(task_id, None)
                self._save_state()
        record = {
            "task": task_id,
            "started_at": int(runner.started_at),
            "finished_at": int(finished),
            "trigger": runner.trigger,
            "result": result,
            "exit_code": exit_code,
            "duration_sec": duration,
            "error": error,
        }
        self._append_history(record)
        self._publish_status(
            task_id,
            running=False,
            last_run=state.get("last_run"),
            last_result=result,
            last_exit_code=exit_code,
            last_duration_sec=duration,
            next_run=_iso(self._next_runs.get(task_id)),
        )
        _log(f"任务结束 {task_id}: result={result} exit={exit_code} duration={duration}s")

    def schedule_text(self, task: dict) -> str:
        sched = task["schedule"]
        kind = sched["type"]
        if kind == "manual":
            return "手动"
        if kind == "startup":
            return f"启动后 {int(sched['startup_delay_sec'])}s"
        if kind == "interval":
            seconds = int(sched["interval_sec"])
            if seconds % 3600 == 0:
                return f"每 {seconds // 3600} 小时"
            if seconds % 60 == 0:
                return f"每 {seconds // 60} 分钟"
            return f"每 {seconds} 秒"
        if kind == "daily":
            return f"每天 {int(sched['hour']):02d}:{int(sched['minute']):02d}"
        if kind == "weekly":
            names = ["一", "二", "三", "四", "五", "六", "日"]
            return f"每周{names[int(sched['weekday'])]} {int(sched['hour']):02d}:{int(sched['minute']):02d}"
        if kind == "cron":
            return f"cron: {sched['cron']}"
        if kind == "once":
            text = str(sched.get("at") or "")
            return f"一次性 {text[:16].replace('T', ' ')}" if text else "一次性"
        return kind


# ---------------------------------------------------------------- hub glue

def attach_hub(scheduler: TaskScheduler, hub):
    scheduler.set_hub(hub)
