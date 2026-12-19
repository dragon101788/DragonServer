"""P2P 在线状态、信令转发与 WebSocket 中继。

所有连接都是客户端主动出站连到主服务器（/api/p2p/ws），由 device_id + 设备令牌认证。
服务器只做信令/中继转发，并校验两端存在可访问关系（同账号设备或跨用户授权）。
中继二进制帧格式：
  上行（设备→服务器）: b"\\x01" + to_id_len(2, 大端) + to_id(ascii) + payload
  下行（服务器→设备）: b"\\x02" + from_len(2, 大端) + from_id(ascii) + payload
"""

from __future__ import annotations

import asyncio
import json
import os
import time
from collections import deque
from typing import Optional

from . import store

MAX_TEXT_BYTES = 512 * 1024
MAX_RELAY_FRAME = 8 * 1024 * 1024
MAX_SEND_QUEUE_FRAMES = 256
MAX_SEND_QUEUE_BYTES = 16 * 1024 * 1024
RELAY_UP = 0x01
RELAY_DOWN = 0x02
ALLOWED_CACHE_TTL = 3.0
PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def _as_bool(value):
    if isinstance(value, str):
        return value.strip().lower() in ("1", "true", "yes", "on")
    return bool(value)


def _account_ai_permissions(name: str) -> dict:
    """读取账号资料里的 AI 能力授权；失败时回退到直接读 profile.json。"""
    try:
        from src.account import get_ai_permissions
        return get_ai_permissions(name)
    except Exception:
        path = os.path.join(PROJECT_ROOT, "account", name, "profile.json")
        try:
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, ValueError):
            return {"server_ai": False, "local_ai": False, "p2p_ai": False}
        if not isinstance(data, dict):
            return {"server_ai": False, "local_ai": False, "p2p_ai": False}
        keys = ("ai_server_enabled", "ai_local_enabled", "ai_p2p_enabled")
        if any(key in data for key in keys):
            return {
                "server_ai": _as_bool(data.get("ai_server_enabled")),
                "local_ai": _as_bool(data.get("ai_local_enabled")),
                "p2p_ai": _as_bool(data.get("ai_p2p_enabled")),
            }
        legacy = _as_bool(data.get("ai_chat_enabled"))
        return {"server_ai": legacy, "local_ai": legacy, "p2p_ai": legacy}


def user_ai_p2p_enabled(username: str) -> bool:
    """账号被授权并开启了「客户端 AI（P2P）」且具备只读诊断能力。"""
    name = str(username or "")
    if not name or name in (".", "..") or os.path.basename(name) != name:
        return False
    permissions = _account_ai_permissions(name)
    if not permissions.get("p2p_ai"):
        return False
    path = os.path.join(PROJECT_ROOT, "account", name, "agent_settings.json")
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return False
    if not isinstance(data, dict):
        return False
    if not _as_bool(data.get("p2p_ai")):
        return False
    caps = data.get("client_ai_caps")
    if not isinstance(caps, dict):
        return True
    return any(
        _as_bool(caps.get(name))
        for name in ("diagnose", "files", "command", "registry", "admin")
    )


class Connection:
    def __init__(self, device_id: str, websocket):
        self.device_id = device_id
        self.websocket = websocket
        self.closed = False
        self._socket_closed = False
        self._queue: deque[tuple[str, object]] = deque()
        self._queued_bytes = 0
        self._wakeup = asyncio.Event()
        self._writer_task: Optional[asyncio.Task] = None

    def start(self) -> None:
        if self._writer_task is None and not self.closed:
            self._writer_task = asyncio.create_task(self._writer())

    def _enqueue(self, kind: str, payload) -> bool:
        if self.closed:
            return False
        size = len(payload)
        # 慢设备/断开设备的发送队列有界，避免阻塞其它设备的中继转发。
        if len(self._queue) >= MAX_SEND_QUEUE_FRAMES or self._queued_bytes + size > MAX_SEND_QUEUE_BYTES:
            self.closed = True
            self._queue.clear()
            self._queued_bytes = 0
            self._wakeup.set()
            try:
                asyncio.create_task(self.close(4008))
            except RuntimeError:
                pass
            return False
        self._queue.append((kind, payload))
        self._queued_bytes += size
        self._wakeup.set()
        return True

    async def _writer(self) -> None:
        try:
            while True:
                await self._wakeup.wait()
                self._wakeup.clear()
                while self._queue and not self.closed:
                    kind, payload = self._queue.popleft()
                    self._queued_bytes -= len(payload)
                    if kind == "text":
                        await self.websocket.send_text(payload)
                    else:
                        await self.websocket.send_bytes(payload)
                if self.closed:
                    self._queue.clear()
                    self._queued_bytes = 0
                    return
        except asyncio.CancelledError:
            pass
        except Exception:
            self.closed = True
            self._queue.clear()
            self._queued_bytes = 0

    async def send_json(self, payload: dict) -> bool:
        if self.closed:
            return False
        try:
            text = json.dumps(payload, ensure_ascii=False)
        except Exception:
            return False
        return self._enqueue("text", text)

    async def send_bytes(self, payload: bytes) -> bool:
        return self._enqueue("bytes", payload)

    def shutdown(self) -> None:
        self.closed = True
        self._queue.clear()
        self._queued_bytes = 0
        self._wakeup.set()
        task = self._writer_task
        if task is not None and not task.done() and task is not asyncio.current_task():
            task.cancel()

    async def close(self, code: int = 4001) -> None:
        self.shutdown()
        if self._socket_closed:
            return
        self._socket_closed = True
        try:
            await self.websocket.close(code=code)
        except Exception:
            pass


class Hub:
    def __init__(self):
        self._connections: dict[str, Connection] = {}
        self._allowed_cache: dict[tuple[str, str], tuple[float, bool]] = {}

    def clear(self) -> None:
        for conn in self._connections.values():
            conn.shutdown()
        self._connections.clear()
        self._allowed_cache.clear()

    def invalidate_access(self) -> None:
        """授权/开关变化后立即生效，不用等缓存过期。"""
        self._allowed_cache.clear()

    # ---------------- 在线状态 ----------------

    def is_online(self, device_id: str) -> bool:
        conn = self._connections.get(device_id)
        return conn is not None and not conn.closed

    def online_ids(self) -> list[str]:
        return [device_id for device_id, conn in self._connections.items() if not conn.closed]

    async def register(self, device_id: str, websocket) -> Connection:
        previous = self._connections.get(device_id)
        conn = Connection(device_id, websocket)
        conn.start()
        self._connections[device_id] = conn
        if previous is not None and not previous.closed:
            asyncio.create_task(previous.close(4001))
        store.touch_device(device_id)
        return conn

    def unregister(self, device_id: str, conn: Connection) -> None:
        current = self._connections.get(device_id)
        if current is conn:
            self._connections.pop(device_id, None)
        conn.shutdown()

    # ---------------- 关系校验 ----------------

    def can_connect(self, device_a: str, device_b: str) -> bool:
        if not device_a or not device_b or device_a == device_b:
            return False
        key = (device_a, device_b) if device_a < device_b else (device_b, device_a)
        now = time.monotonic()
        cached = self._allowed_cache.get(key)
        if cached is not None and now - cached[0] < ALLOWED_CACHE_TTL:
            return cached[1]
        allowed = False
        try:
            if store.peer_access(device_a, device_b)["access"]:
                allowed = True
            elif store.peer_access(device_b, device_a)["access"]:
                allowed = True
        except Exception:
            allowed = False
        if not allowed:
            # 客户端 AI（P2P）：同账号设备在账号设置开启 p2p_ai 后允许建立通道，
            # 具体 ai.tool 调用还会在目标设备上校验权限。
            try:
                dev_a = store.get_device(device_a)
                dev_b = store.get_device(device_b)
                if (
                    dev_a
                    and dev_b
                    and dev_a.get("username")
                    and dev_a.get("username") == dev_b.get("username")
                    and user_ai_p2p_enabled(dev_a.get("username"))
                ):
                    allowed = True
            except Exception:
                pass
        if len(self._allowed_cache) > 4096:
            self._allowed_cache.clear()
        self._allowed_cache[key] = (now, allowed)
        return allowed

    # ---------------- 文本信令 ----------------

    async def handle_text(self, conn: Connection, text: str) -> None:
        if len(text.encode("utf-8", errors="ignore")) > MAX_TEXT_BYTES:
            await conn.send_json({"type": "error", "error": "消息过大"})
            return
        try:
            message = json.loads(text)
        except Exception:
            await conn.send_json({"type": "error", "error": "无效的 JSON 消息"})
            return
        if not isinstance(message, dict):
            return
        msg_type = message.get("type")
        if msg_type == "ping":
            await conn.send_json({"type": "pong", "ts": time.time()})
            return
        if msg_type == "signal":
            target_id = str(message.get("to") or "")
            session = str(message.get("session") or "")
            data = message.get("data")
            if not target_id or not isinstance(data, dict):
                await conn.send_json({"type": "signal-error", "to": target_id, "session": session, "error": "信令格式错误"})
                return
            if not self.can_connect(conn.device_id, target_id):
                await conn.send_json({"type": "signal-error", "to": target_id, "session": session, "error": "无权连接该设备"})
                return
            target = self._connections.get(target_id)
            if target is None or target.closed:
                await conn.send_json({"type": "signal-error", "to": target_id, "session": session, "error": "设备不在线"})
                return
            ok = await target.send_json(
                {
                    "type": "signal",
                    "from": conn.device_id,
                    "session": session,
                    "data": data,
                }
            )
            if not ok:
                await conn.send_json({"type": "signal-error", "to": target_id, "session": session, "error": "设备连接已断开"})
            return
        await conn.send_json({"type": "error", "error": "未知消息类型"})

    # ---------------- 二进制中继 ----------------

    async def handle_binary(self, conn: Connection, payload: bytes) -> None:
        if len(payload) > MAX_RELAY_FRAME:
            await conn.send_json({"type": "error", "error": "中继帧过大"})
            return
        if len(payload) < 4 or payload[0] != RELAY_UP:
            await conn.send_json({"type": "error", "error": "无效的中继帧"})
            return
        target_len = int.from_bytes(payload[1:3], "big")
        if target_len <= 0 or len(payload) < 3 + target_len:
            await conn.send_json({"type": "error", "error": "无效的中继目标"})
            return
        try:
            target_id = payload[3 : 3 + target_len].decode("ascii")
        except UnicodeDecodeError:
            await conn.send_json({"type": "error", "error": "无效的中继目标"})
            return
        data = payload[3 + target_len :]
        if not self.can_connect(conn.device_id, target_id):
            await conn.send_json({"type": "relay-error", "to": target_id, "error": "无权连接该设备"})
            return
        target = self._connections.get(target_id)
        if target is None or target.closed:
            await conn.send_json({"type": "relay-error", "to": target_id, "error": "设备不在线"})
            return
        from_bytes = conn.device_id.encode("ascii")
        header = bytes([RELAY_DOWN]) + len(from_bytes).to_bytes(2, "big") + from_bytes
        ok = await target.send_bytes(header + data)
        if not ok:
            await conn.send_json({"type": "relay-error", "to": target_id, "error": "设备连接已断开"})

    async def forward_to_device(self, target_id: str, payload: dict) -> bool:
        target = self._connections.get(target_id)
        if target is None or target.closed:
            return False
        return await target.send_json(payload)


hub = Hub()


def parse_relay_incoming(payload: bytes) -> Optional[tuple[str, bytes]]:
    """解析服务器下发的二进制帧（客户端/测试使用）。"""
    if len(payload) < 4 or payload[0] != RELAY_DOWN:
        return None
    from_len = int.from_bytes(payload[1:3], "big")
    if from_len <= 0 or len(payload) < 3 + from_len:
        return None
    try:
        from_id = payload[3 : 3 + from_len].decode("ascii")
    except UnicodeDecodeError:
        return None
    return from_id, payload[3 + from_len :]


def build_relay_frame(target_id: str, data: bytes) -> bytes:
    target = target_id.encode("ascii")
    return bytes([RELAY_UP]) + len(target).to_bytes(2, "big") + target + data
