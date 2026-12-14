"""ProcessManager 的远程门面。

AgentService 历史上直接持有 ProcessManager。AI 搬到 8800 后，进程仍在 8804，
这里用同步 HTTP 实现同样的一组方法，让现有工具/工作区代码尽量不改。
"""

import os
import threading
import time
from urllib.parse import quote

import httpx

from .client import DEFAULT_URL, SupervisorError
from .token import TOKEN_HEADER, load_token


class SupervisorProcessFacade:
    def __init__(self, base_url=None, token=None, cache_ttl=2.0):
        self.base_url = (
            base_url
            or os.environ.get("DRAGON_SUPERVISOR_URL")
            or DEFAULT_URL
        ).rstrip("/")
        self.token = token or load_token()
        self.cache_ttl = float(cache_ttl)
        self._client = httpx.Client(
            base_url=self.base_url,
            timeout=httpx.Timeout(60.0, connect=5.0),
        )
        self._cache = None
        self._cache_at = 0.0
        self._lock = threading.RLock()
        self.notify_chain = []
        self.log_callbacks = []

    # ---------- transport ----------
    def _request(self, method, path, **kwargs):
        headers = {TOKEN_HEADER: self.token}
        try:
            response = self._client.request(method, path, headers=headers, **kwargs)
        except httpx.HTTPError as exc:
            raise SupervisorError(f"监管服务不可用: {exc}") from exc
        if response.status_code >= 400:
            detail = response.text
            try:
                payload = response.json()
                if isinstance(payload, dict) and payload.get("detail"):
                    detail = payload["detail"]
            except Exception:
                pass
            raise SupervisorError(str(detail), status=response.status_code)
        if response.status_code == 204:
            return None
        try:
            return response.json()
        except ValueError:
            return None

    # ---------- programs ----------
    def _load_programs(self):
        data = self._request("GET", "/api/supervisor/programs")
        return {
            str(item.get("name")): item
            for item in (data or {}).get("programs") or []
            if item.get("name")
        }

    @property
    def programs(self):
        now = time.time()
        with self._lock:
            if self._cache is None or now - self._cache_at > self.cache_ttl:
                self._cache = self._load_programs()
                self._cache_at = now
            return self._cache

    def _invalidate(self):
        with self._lock:
            self._cache = None
            self._cache_at = 0.0

    def has_program(self, name):
        return name in self.programs

    # ---------- services ----------
    def get_service_snapshot(self, name):
        try:
            return self._request("GET", f"/api/supervisor/services/{name}")
        except SupervisorError as exc:
            if exc.status == 404:
                return None
            raise

    def get_service_logs(self, name, lines=100):
        return self._request(
            "GET",
            f"/api/supervisor/services/{name}/logs",
            params={"lines": int(lines)},
        )

    def is_program_running(self, name):
        snapshot = self.get_service_snapshot(name)
        return bool(snapshot and snapshot.get("running"))

    def start_process_by_name(self, name):
        data = self._request(
            "POST", f"/api/supervisor/services/{name}/action", json={"action": "start"}
        )
        return bool((data or {}).get("ok"))

    def stop_process_by_name(self, name, retry=1, reason="manual"):
        data = self._request(
            "POST", f"/api/supervisor/services/{name}/action", json={"action": "stop"}
        )
        return bool((data or {}).get("ok"))

    def restart_process_by_name(self, name, reason="restart"):
        data = self._request(
            "POST", f"/api/supervisor/services/{name}/action", json={"action": "restart"}
        )
        return bool((data or {}).get("ok"))

    # ---------- scheduled tasks ----------
    def list_tasks(self):
        data = self._request("GET", "/api/supervisor/tasks")
        return (data or {}).get("tasks") or []

    def get_task(self, task_id):
        try:
            return self._request(
                "GET", f"/api/supervisor/tasks/{quote(str(task_id), safe='')}"
            )
        except SupervisorError as exc:
            if exc.status == 404:
                return None
            raise

    def add_task(self, payload):
        return self._request("POST", "/api/supervisor/tasks", json=dict(payload))

    def update_task(self, task_id, updates):
        return self._request(
            "PATCH",
            f"/api/supervisor/tasks/{quote(str(task_id), safe='')}",
            json=dict(updates),
        )

    def remove_task(self, task_id):
        self._request(
            "DELETE", f"/api/supervisor/tasks/{quote(str(task_id), safe='')}"
        )
        return True

    def run_task(self, task_id):
        data = self._request(
            "POST", f"/api/supervisor/tasks/{quote(str(task_id), safe='')}/run"
        )
        return bool((data or {}).get("started"))

    def stop_task(self, task_id):
        data = self._request(
            "POST", f"/api/supervisor/tasks/{quote(str(task_id), safe='')}/stop"
        )
        return bool((data or {}).get("stopped"))

    def get_task_logs(self, task_id, lines=100):
        return self._request(
            "GET",
            f"/api/supervisor/tasks/{quote(str(task_id), safe='')}/logs",
            params={"lines": int(lines)},
        )

    # ---------- config ----------
    def add_program(self, program):
        self._request("POST", "/api/supervisor/programs", json=dict(program))
        self._invalidate()

    def remove_program(self, program_name):
        self._request("DELETE", f"/api/supervisor/programs/{program_name}")
        self._invalidate()

    def update_program(self, program_name, updates):
        result = self._request(
            "PATCH",
            f"/api/supervisor/programs/{program_name}",
            json=dict(updates),
        )
        self._invalidate()
        return result or {}

    # ---------- compatibility ----------
    def register_notify(self, callback):
        self.notify_chain.append(callback)

    def register_log_callback(self, callback):
        self.log_callbacks.append(callback)

    def infer_port(self, program):
        try:
            return int((program or {}).get("port"))
        except (TypeError, ValueError):
            return None
