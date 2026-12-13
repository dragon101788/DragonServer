"""监管 API 客户端：供 8800 的 AI 运行时调用 8804。"""

import os

import httpx

from .token import TOKEN_HEADER, load_token

DEFAULT_URL = "http://127.0.0.1:8804"


class SupervisorError(RuntimeError):
    def __init__(self, message, status=None):
        super().__init__(message)
        self.status = status


class SupervisorClient:
    def __init__(self, base_url=None, token=None, timeout=15.0):
        self.base_url = (
            base_url
            or os.environ.get("DRAGON_SUPERVISOR_URL")
            or DEFAULT_URL
        ).rstrip("/")
        self.token = token or load_token()
        self._client = httpx.AsyncClient(
            base_url=self.base_url,
            timeout=httpx.Timeout(timeout, connect=5.0),
        )

    async def close(self):
        try:
            await self._client.aclose()
        except Exception:
            pass

    async def _request(self, method, path, json=None, params=None):
        headers = {TOKEN_HEADER: self.token}
        try:
            response = await self._client.request(
                method, path, headers=headers, json=json, params=params
            )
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

    async def health(self):
        return await self._request("GET", "/api/supervisor/health")

    async def list_services(self):
        data = await self._request("GET", "/api/supervisor/services")
        return (data or {}).get("services") or []

    async def get_service(self, name):
        try:
            return await self._request(
                "GET", f"/api/supervisor/services/{name}"
            )
        except SupervisorError as exc:
            if exc.status == 404:
                return None
            raise

    async def get_logs(self, name, lines=100):
        return await self._request(
            "GET",
            f"/api/supervisor/services/{name}/logs",
            params={"lines": int(lines)},
        )

    async def ssl_status(self):
        return await self._request("GET", "/api/supervisor/ssl/status")

    async def ssl_check(self):
        return await self._request("POST", "/api/supervisor/ssl/check")

    async def action(self, name, action):
        return await self._request(
            "POST",
            f"/api/supervisor/services/{name}/action",
            json={"action": action},
        )

    async def list_programs(self):
        data = await self._request("GET", "/api/supervisor/programs")
        return (data or {}).get("programs") or []

    async def program_names(self):
        return {
            str(item.get("name"))
            for item in await self.list_programs()
            if item.get("name")
        }

    async def has_program(self, name):
        return name in await self.program_names()

    async def is_running(self, name):
        snapshot = await self.get_service(name)
        return bool(snapshot and snapshot.get("running"))

    async def add_program(self, entry):
        return await self._request(
            "POST", "/api/supervisor/programs", json=dict(entry)
        )

    async def update_program(self, name, updates):
        return await self._request(
            "PATCH", f"/api/supervisor/programs/{name}", json=dict(updates)
        )

    async def remove_program(self, name):
        return await self._request(
            "DELETE", f"/api/supervisor/programs/{name}"
        )

    async def allocate_port(self, start, end, reserved=()):
        reserved_text = ",".join(str(port) for port in reserved)
        data = await self._request(
            "GET",
            "/api/supervisor/ports/allocate",
            params={"start": int(start), "end": int(end), "reserved": reserved_text},
        )
        return int((data or {})["port"])
