"""普通用户 AI 调试自己轻服务（service/main.js）的服务端工具实现。

- request: 通过 8806 运行时直接调用自己站点的 /api/*，返回状态码/响应头/响应体；
- logs: 读取 8806 运行时保存的该用户最近日志（console 输出、加载错误、房间事件）；
- room_test: 建立临时 WebSocket 客户端按脚本走一遍房间钩子，验证房间逻辑。

所有操作都固定使用当前会话的用户名，不能访问其他用户或主机资源。
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import re
import time
import urllib.parse

import httpx

from src.user_runtime import config as runtime_config
from src.user_runtime.token import TOKEN_HEADER, load_token

ALLOWED_METHODS = {"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"}
RESERVED_API_PREFIXES = ("/api/vfs", "/api/list_files", "/api/check_path")
HOP_HEADERS = {
    "host", "content-length", "connection", "keep-alive", "proxy-authenticate",
    "proxy-authorization", "te", "trailers", "transfer-encoding", "upgrade",
    TOKEN_HEADER, "x-dragon-user",
}
MAX_RESPONSE_CHARS = 60000
ROOM_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,40}$")
MAX_ROOM_ACTIONS = 40
MAX_ROOM_CLIENTS = 8
MAX_ROOM_MESSAGES = 40
MAX_ROOM_MESSAGE_CHARS = 1500


def runtime_url() -> str:
    return (
        os.environ.get("DRAGON_USER_RUNTIME_URL")
        or str(runtime_config.get("url") or "http://127.0.0.1:8806")
    ).rstrip("/")


def runtime_ws_url() -> str:
    env = os.environ.get("DRAGON_USER_RUNTIME_WS_URL")
    if env:
        return env.rstrip("/")
    url = runtime_url()
    if url.startswith("https://"):
        return "wss://" + url[8:]
    if url.startswith("http://"):
        return "ws://" + url[7:]
    return url


def _clean_query(value) -> dict:
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ValueError("query 必须是对象")
    if len(value) > 100:
        raise ValueError("query 参数过多")
    result = {}
    for key, item in value.items():
        if item is None:
            continue
        name = str(key)[:200]
        if isinstance(item, (dict, list)):
            text = json.dumps(item, ensure_ascii=False)
        elif isinstance(item, bool):
            text = "true" if item else "false"
        else:
            text = str(item)
        result[name] = text[:2000]
    return result


def _clean_headers(value) -> dict:
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ValueError("headers 必须是对象")
    if len(value) > 50:
        raise ValueError("headers 过多")
    result = {}
    for key, item in value.items():
        name = str(key).strip().lower()
        if not name or name in HOP_HEADERS:
            continue
        if item is None:
            continue
        result[name[:200]] = str(item)[:4000]
    return result


def _site_url_prefix(username: str) -> str:
    try:
        from src.site_hosting import public_site

        url = str((public_site(username) or {}).get("url") or "").rstrip("/")
        if url:
            return url
    except Exception:
        pass
    return f"http://{username}.local"


class UserServiceDev:
    """绑定到单个用户的轻服务调试入口。"""

    def __init__(self, username: str):
        self.username = str(username or "")

    async def request(
        self,
        method: str = "GET",
        path: str = "/api",
        query=None,
        headers=None,
        body=None,
    ) -> dict:
        verb = str(method or "GET").strip().upper()
        if verb not in ALLOWED_METHODS:
            raise ValueError(f"不支持的方法: {verb}")
        raw_path = str(path or "").strip()
        if not raw_path.startswith("/"):
            raise ValueError("path 必须以 / 开头")
        if "?" in raw_path or "#" in raw_path:
            raise ValueError("path 不要带查询串，请用 query 参数")
        if len(raw_path) > 2000:
            raise ValueError("path 过长")
        if not (raw_path == "/api" or raw_path.startswith("/api/")):
            raise ValueError("只能测试 /api 或 /api/ 下的轻服务接口")
        for prefix in RESERVED_API_PREFIXES:
            if raw_path == prefix or raw_path.startswith(prefix + "/"):
                raise ValueError(f"{prefix} 是平台保留路径，不会转发到轻服务")

        if body is None:
            body_text = ""
        elif isinstance(body, str):
            body_text = body
        else:
            try:
                body_text = json.dumps(body, ensure_ascii=False)
            except (TypeError, ValueError) as exc:
                raise ValueError(f"body 无法序列化为 JSON: {exc}")
        max_body = runtime_config.as_int(runtime_config.get("max_body_bytes"), 65536)
        if len(body_text.encode("utf-8")) > max_body:
            raise ValueError(f"请求体过大（上限 {max_body} 字节）")

        clean_headers = _clean_headers(headers)
        if body_text and "content-type" not in clean_headers:
            clean_headers["content-type"] = "application/json"
        payload = {
            "user": self.username,
            "request": {
                "method": verb,
                "path": raw_path,
                "url": _site_url_prefix(self.username) + raw_path,
                "query": _clean_query(query),
                "headers": clean_headers,
                "body": body_text,
                "client_ip": "127.0.0.1",
            },
        }
        timeout_sec = runtime_config.as_float(runtime_config.get("request_timeout"), 3.0)
        timeout = httpx.Timeout(timeout_sec + 4.0, connect=2.0)
        try:
            async with httpx.AsyncClient(timeout=timeout) as client:
                upstream = await client.post(
                    runtime_url() + "/internal/invoke",
                    json=payload,
                    headers={TOKEN_HEADER: load_token()},
                )
        except httpx.TimeoutException:
            raise ValueError("用户轻服务响应超时")
        except httpx.HTTPError:
            raise ValueError("用户轻服务运行时不可用（UserRuntime8806 是否在运行？）")

        if upstream.status_code != 200:
            detail = "用户轻服务运行时错误"
            try:
                data = upstream.json()
                if isinstance(data, dict) and data.get("detail"):
                    detail = str(data.get("detail"))
            except Exception:
                pass
            raise ValueError(detail)

        try:
            data = upstream.json()
            status = int(data.get("status") or 200)
            response_headers = data.get("headers") or {}
            raw_body = base64.b64decode(data.get("body_b64") or "")
        except Exception:
            raise ValueError("用户轻服务运行时返回异常")

        result = {
            "status": status,
            "headers": {
                str(key): str(value)[:1000]
                for key, value in (response_headers.items() if isinstance(response_headers, dict) else [])
            },
        }
        try:
            text = raw_body.decode("utf-8")
        except UnicodeDecodeError:
            result.update({
                "binary": True,
                "body_bytes": len(raw_body),
                "body_base64": base64.b64encode(raw_body[:3000]).decode("ascii"),
            })
            return result
        result["binary"] = False
        result["body_bytes"] = len(raw_body)
        if len(text) > MAX_RESPONSE_CHARS:
            result["body"] = text[:MAX_RESPONSE_CHARS]
            result["truncated"] = True
        else:
            result["body"] = text
            result["truncated"] = False
        return result

    async def logs(self, limit: int = 50) -> dict:
        try:
            count = max(1, min(int(limit or 50), 200))
        except (TypeError, ValueError):
            count = 50
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(5.0, connect=2.0)) as client:
                upstream = await client.get(
                    runtime_url() + "/internal/logs",
                    params={"user": self.username, "limit": count},
                    headers={TOKEN_HEADER: load_token()},
                )
        except httpx.TimeoutException:
            raise ValueError("读取轻服务日志超时")
        except httpx.HTTPError:
            raise ValueError("用户轻服务运行时不可用（UserRuntime8806 是否在运行？）")
        if upstream.status_code != 200:
            detail = "读取轻服务日志失败"
            try:
                data = upstream.json()
                if isinstance(data, dict) and data.get("detail"):
                    detail = str(data.get("detail"))
            except Exception:
                pass
            raise ValueError(detail)
        try:
            data = upstream.json()
        except Exception:
            raise ValueError("用户轻服务运行时返回异常")
        lines = data.get("lines") if isinstance(data, dict) else None
        return {
            "user": self.username,
            "count": len(lines) if isinstance(lines, list) else 0,
            "lines": lines if isinstance(lines, list) else [],
        }

    async def room_test(self, room: str, actions) -> dict:
        room_id = str(room or "").strip()
        if not ROOM_ID_RE.match(room_id):
            raise ValueError("房间号需为 1-40 位字母、数字、下划线或短横线")
        if not isinstance(actions, list) or not actions:
            raise ValueError("actions 不能为空")
        if len(actions) > MAX_ROOM_ACTIONS:
            raise ValueError(f"actions 最多 {MAX_ROOM_ACTIONS} 步")

        try:
            from websockets.asyncio.client import connect as ws_connect
        except Exception:
            raise ValueError("当前环境缺少 websockets 依赖，无法模拟房间客户端")

        ws_url = runtime_ws_url() + "/ws/room/" + urllib.parse.quote(room_id, safe="")
        base_headers = {
            TOKEN_HEADER: load_token(),
            "x-dragon-user": self.username,
        }
        clients: list[dict] = []
        started = time.monotonic()

        async def reader(state: dict, ws):
            try:
                async for raw in ws:
                    text = raw if isinstance(raw, str) else raw.decode("utf-8", "replace")
                    if len(state["messages"]) < MAX_ROOM_MESSAGES:
                        state["messages"].append({
                            "t_ms": int((time.monotonic() - started) * 1000),
                            "data": text[:MAX_ROOM_MESSAGE_CHARS],
                        })
                    else:
                        state["truncated"] = True
            except Exception as exc:
                state["error"] = str(exc)[:300]
            finally:
                state["closed"] = True
                try:
                    state["close_code"] = ws.close_code
                    state["close_reason"] = str(ws.close_reason or "")[:300]
                except Exception:
                    pass

        async def close_client(entry: dict):
            try:
                await asyncio.wait_for(entry["ws"].close(), timeout=2.0)
            except Exception:
                pass
            task = entry["task"]
            if task is not None and not task.done():
                try:
                    await asyncio.wait_for(asyncio.shield(task), timeout=2.0)
                except Exception:
                    task.cancel()

        try:
            for step in actions:
                if not isinstance(step, dict):
                    raise ValueError("每个 action 必须是对象")
                action = str(step.get("action") or "").strip().lower()
                if action == "join":
                    if len(clients) >= MAX_ROOM_CLIENTS:
                        raise ValueError(f"最多模拟 {MAX_ROOM_CLIENTS} 个客户端")
                    query = _clean_query(step.get("query"))
                    extra_headers = _clean_headers(step.get("headers"))
                    extra_headers.update(base_headers)
                    url = ws_url
                    if query:
                        url += "?" + urllib.parse.urlencode(query)
                    try:
                        ws = await asyncio.wait_for(
                            ws_connect(
                                url,
                                additional_headers=extra_headers,
                                max_size=65536,
                                open_timeout=5,
                                close_timeout=2,
                            ),
                            timeout=6.0,
                        )
                    except Exception as exc:
                        raise ValueError(f"连接房间失败: {exc}")
                    state = {
                        "index": len(clients),
                        "messages": [],
                        "closed": False,
                        "truncated": False,
                        "error": None,
                    }
                    task = asyncio.create_task(reader(state, ws))
                    clients.append({"ws": ws, "task": task, "state": state})
                    await asyncio.sleep(0.15)
                elif action == "send":
                    index = int(step.get("client", 0))
                    if index < 0 or index >= len(clients):
                        raise ValueError(f"客户端 {index} 不存在，请先 join")
                    message = step.get("message")
                    if isinstance(message, str):
                        text = message
                    else:
                        if message is None:
                            message = {}
                        text = json.dumps(message, ensure_ascii=False)
                    try:
                        await asyncio.wait_for(clients[index]["ws"].send(text), timeout=2.0)
                    except Exception as exc:
                        raise ValueError(f"客户端 {index} 发送失败: {exc}")
                    await asyncio.sleep(0.12)
                elif action == "wait":
                    try:
                        ms = int(step.get("ms") or 200)
                    except (TypeError, ValueError):
                        ms = 200
                    ms = max(10, min(ms, 3000))
                    await asyncio.sleep(ms / 1000.0)
                elif action == "leave":
                    index = int(step.get("client", 0))
                    if index < 0 or index >= len(clients):
                        raise ValueError(f"客户端 {index} 不存在，请先 join")
                    await close_client(clients[index])
                    await asyncio.sleep(0.1)
                else:
                    raise ValueError(f"未知 action: {action}")
        finally:
            for entry in clients:
                if not entry["state"]["closed"]:
                    await close_client(entry)

        output = []
        for entry in clients:
            state = entry["state"]
            output.append({
                "client": state["index"],
                "closed": state["closed"],
                "close_code": state.get("close_code"),
                "close_reason": state.get("close_reason") or "",
                "messages": state["messages"],
                "truncated": state["truncated"],
                "error": state["error"],
            })
        return {"room": room_id, "clients": output}
