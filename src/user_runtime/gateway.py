"""用户轻服务实时房间网关（运行在 8806 运行时进程内）。

平台负责：WebSocket 连接、房间表、固定节拍 tick、广播、断线清理。
用户代码只提供 service/main.js 里的 room 钩子（init/onJoin/onMessage/onLeave/tick），
由沙箱子进程执行；房间状态由网关持有并在每次钩子调用时传入，因此子进程重启不丢房间状态。
"""

from __future__ import annotations

import asyncio
import json
import re
import secrets
import time

from src.user_runtime import config as runtime_config
from src.user_runtime.token import TOKEN_HEADER

ROOM_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,40}$")
USERNAME_RE = re.compile(r"^[\w.\-]{1,64}$", re.UNICODE)
WS_HOP_HEADERS = {
    "host", "connection", "upgrade", "sec-websocket-key", "sec-websocket-version",
    "sec-websocket-extensions", "sec-websocket-protocol", "sec-websocket-accept",
    TOKEN_HEADER, "x-dragon-user",
}


class Client:
    __slots__ = ("id", "ws", "query", "headers", "ip")

    def __init__(self, client_id, ws, query, headers, ip):
        self.id = client_id
        self.ws = ws
        self.query = query
        self.headers = headers
        self.ip = ip

    def public(self):
        return {
            "id": self.id,
            "query": self.query,
            "headers": self.headers,
            "ip": self.ip,
        }


class Room:
    def __init__(self, gateway, user: str, room_id: str, tick_ms: int, max_clients: int):
        self.gateway = gateway
        self.user = user
        self.id = room_id
        self.tick_ms = tick_ms
        self.max_clients = max_clients
        self.clients: dict[str, Client] = {}
        self.state = None
        self.lock = asyncio.Lock()
        self.tick_task: asyncio.Task | None = None
        self.closed = False
        self.consecutive_errors = 0
        self.last_tick = time.monotonic()

    def client_list(self):
        return [client.public() for client in self.clients.values()]

    async def call(self, event: str, client: Client | None = None, message=None, dt: float = 0.0) -> dict:
        payload = {
            "event": event,
            "room_id": self.id,
            "state": self.state,
            "clients": self.client_list(),
            "client": client.public() if client else None,
            "message": message,
            "dt": dt,
        }
        result = await asyncio.to_thread(self.gateway.manager.room_event, self.user, payload)
        if not isinstance(result, dict) or not result.get("ok"):
            return result if isinstance(result, dict) else {"ok": False, "error": "房间钩子无响应"}
        self.state = result.get("state")
        return result


class RoomGateway:
    def __init__(self, manager):
        self.manager = manager
        self.rooms: dict[tuple[str, str], Room] = {}
        self._closed = False

    def _log(self, message: str):
        try:
            print(f"[room-gateway] {message}", flush=True)
        except Exception:
            pass

    def _record(self, username: str, message: str):
        """把房间事件记入该用户的轻服务日志，便于 AI/开发者调试。"""
        try:
            self.manager.record_log(username, message)
        except Exception:
            pass

    async def _safe_send(self, ws, text: str):
        try:
            await asyncio.wait_for(ws.send_text(text), timeout=2.0)
            return True
        except Exception:
            return False

    async def _close_ws(self, ws, code: int = 1000, reason: str = ""):
        try:
            await asyncio.wait_for(ws.close(code=code, reason=reason[:100]), timeout=1.0)
        except Exception:
            pass

    async def _error_close(self, ws, detail: str, code: int = 1008):
        await self._safe_send(ws, json.dumps({"type": "error", "detail": detail}, ensure_ascii=False))
        await self._close_ws(ws, code=code, reason=detail)

    def _drop_room_if_empty_locked(self, room: Room):
        if room.clients:
            return None
        if self.rooms.get((room.user, room.id)) is room:
            self.rooms.pop((room.user, room.id), None)
        room.closed = True
        task = room.tick_task
        room.tick_task = None
        return task

    def _ensure_tick(self, room: Room):
        if room.tick_ms <= 0:
            return
        if room.tick_task is None or room.tick_task.done():
            room.last_tick = time.monotonic()
            room.tick_task = asyncio.create_task(self._tick_loop(room))

    async def _apply_result(self, room: Room, result: dict) -> bool:
        """处理用户钩子返回值：更新状态、删除被拒绝的连接、广播消息。返回房间是否要求关闭。"""
        rejects = result.get("rejects")
        if isinstance(rejects, list):
            for item in rejects:
                client = room.clients.pop(str(item.get("id")), None)
                if client is None:
                    continue
                detail = str(item.get("detail") or "连接被拒绝")
                await self._safe_send(
                    client.ws,
                    json.dumps({"type": "error", "detail": detail}, ensure_ascii=False),
                )
                await self._close_ws(client.ws, code=1008, reason=detail)

        out = result.get("out")
        if isinstance(out, list):
            for item in out:
                if not isinstance(item, dict):
                    continue
                msg = item.get("msg")
                text = msg if isinstance(msg, str) else json.dumps(msg, ensure_ascii=False)
                to = item.get("to") or "*"
                if to == "*":
                    except_id = item.get("except")
                    targets = [c for cid, c in room.clients.items() if cid != except_id]
                else:
                    target = room.clients.get(str(to))
                    targets = [target] if target is not None else []
                for client in targets:
                    await self._safe_send(client.ws, text)
        return bool(result.get("closed"))

    async def _end_room_locked(self, room: Room, detail: str = ""):
        if self.rooms.get((room.user, room.id)) is room:
            self.rooms.pop((room.user, room.id), None)
        room.closed = True
        task = room.tick_task
        room.tick_task = None
        if task is not None and task is not asyncio.current_task():
            task.cancel()
        clients = list(room.clients.values())
        room.clients.clear()
        for client in clients:
            await self._close_ws(client.ws, code=1000, reason=detail or "房间已结束")

    async def _tick_loop(self, room: Room):
        room.last_tick = time.monotonic()
        try:
            while not room.closed:
                await asyncio.sleep(max(0.01, room.tick_ms / 1000.0))
                async with room.lock:
                    if room.closed or not room.clients:
                        break
                    now = time.monotonic()
                    dt = max(0.0, (now - room.last_tick) * 1000.0)
                    room.last_tick = now
                    result = await room.call("tick", dt=dt)
                    if not result.get("ok"):
                        room.consecutive_errors += 1
                        self._log(
                            f"room {room.user}/{room.id} tick error: {result.get('error')}"
                        )
                        self._record(
                            room.user,
                            f"[room {room.id}] tick error: {result.get('error')}",
                        )
                        if room.consecutive_errors >= 5:
                            await self._end_room_locked(room, "房间逻辑异常，已关闭")
                            break
                        continue
                    room.consecutive_errors = 0
                    closed = await self._apply_result(room, result)
                    if closed:
                        await self._end_room_locked(room, "房间已结束")
                        break
        except asyncio.CancelledError:
            pass
        except Exception as exc:
            self._log(f"room {room.user}/{room.id} tick loop crashed: {exc}")

    async def handle(self, websocket, username: str, room_id_from_path: str = ""):
        await websocket.accept()
        query: dict[str, str] = {}
        for key, value in websocket.query_params.multi_items():
            if key not in query:
                query[key] = value

        if not username or not USERNAME_RE.match(username):
            await self._error_close(websocket, "无效的用户")
            return
        room_id = str(room_id_from_path or query.get("room") or "").strip()
        if not ROOM_ID_RE.match(room_id):
            await self._error_close(websocket, "房间号需为 1-40 位字母、数字、下划线或短横线")
            return

        max_rooms = runtime_config.as_int(runtime_config.get("max_rooms"), 100)
        max_rooms_per_user = runtime_config.as_int(runtime_config.get("max_rooms_per_user"), 20)
        if len(self.rooms) >= max_rooms:
            await self._error_close(websocket, "房间数量已达上限", code=1013)
            return

        describe = await asyncio.to_thread(self.manager.room_describe, username)
        if not describe.get("ok"):
            await self._error_close(websocket, describe.get("error") or "房间服务不可用", code=1011)
            return
        if not describe.get("has_room"):
            await self._error_close(websocket, "该站点未配置实时房间")
            return
        raw_tick = int(describe.get("tick_ms") or 0)
        tick_ms = max(30, min(raw_tick, 1000)) if raw_tick > 0 else 0
        max_clients = max(1, min(int(describe.get("max_clients") or 2), 16))

        key = (username, room_id)
        room = self.rooms.get(key)
        created = False
        if room is None:
            used = sum(1 for (user, _rid) in self.rooms if user == username)
            if used >= max_rooms_per_user:
                await self._error_close(websocket, "房间数量已达上限", code=1013)
                return
            room = Room(self, username, room_id, tick_ms, max_clients)
            self.rooms[key] = room
            created = True
        else:
            room.tick_ms = tick_ms
            room.max_clients = max_clients
        if len(room.clients) >= room.max_clients:
            if created:
                self.rooms.pop(key, None)
            await self._error_close(websocket, "房间已满")
            return

        headers = {}
        for key_name, value in websocket.headers.items():
            lower = key_name.lower()
            if lower in WS_HOP_HEADERS:
                continue
            headers[lower] = value
        ip = ""
        if websocket.client is not None:
            ip = str(websocket.client.host or "")
        client = Client(
            client_id=secrets.token_hex(4),
            ws=websocket,
            query=query,
            headers=headers,
            ip=ip,
        )
        room.clients[client.id] = client
        self._log(f"connect user={username} room={room_id} client={client.id} ({len(room.clients)}/{room.max_clients})")
        self._record(username, f"[room {room_id}] connect client={client.id} ({len(room.clients)}/{room.max_clients})")

        cleanup_task = None
        async with room.lock:
            if created:
                init_result = await room.call("init")
                if init_result.get("ok"):
                    closed = await self._apply_result(room, init_result)
                    if closed:
                        await self._end_room_locked(room, "房间已结束")
                        return
                else:
                    self._log(f"room {room.user}/{room.id} init error: {init_result.get('error')}")
                    self._record(
                        room.user,
                        f"[room {room.id}] init error: {init_result.get('error')}",
                    )
            join_result = await room.call("join", client=client)
            if not join_result.get("ok"):
                room.clients.pop(client.id, None)
                await self._error_close(
                    websocket,
                    str(join_result.get("error") or "加入房间失败")[:300],
                    code=1011,
                )
                cleanup_task = self._drop_room_if_empty_locked(room)
                join_failed = True
            else:
                join_failed = False
                closed = await self._apply_result(room, join_result)
                if client.id not in room.clients:
                    cleanup_task = self._drop_room_if_empty_locked(room)
                    join_failed = True
                elif closed:
                    await self._end_room_locked(room, "房间已结束")
                    return
                else:
                    self._ensure_tick(room)
        if cleanup_task is not None and cleanup_task is not asyncio.current_task():
            cleanup_task.cancel()
        if join_failed:
            return

        try:
            while True:
                message = await websocket.receive()
                if message.get("type") == "websocket.disconnect":
                    break
                text = message.get("text")
                if text is None and message.get("bytes") is not None:
                    try:
                        text = message["bytes"].decode("utf-8")
                    except UnicodeDecodeError:
                        continue
                if text is None or text == "":
                    continue
                max_ws = runtime_config.as_int(runtime_config.get("max_ws_message_bytes"), 4096)
                if len(text.encode("utf-8")) > max_ws:
                    await self._safe_send(
                        websocket,
                        json.dumps({"type": "error", "detail": "消息过大"}, ensure_ascii=False),
                    )
                    continue
                try:
                    data = json.loads(text)
                except ValueError:
                    await self._safe_send(
                        websocket,
                        json.dumps({"type": "error", "detail": "消息必须是 JSON"}, ensure_ascii=False),
                    )
                    continue
                async with room.lock:
                    if room.closed or client.id not in room.clients:
                        break
                    result = await room.call("message", client=client, message=data)
                    if not result.get("ok"):
                        self._log(
                            f"room {room.user}/{room.id} onMessage error: {result.get('error')}"
                        )
                        self._record(
                            room.user,
                            f"[room {room.id}] onMessage error: {result.get('error')}",
                        )
                        await self._safe_send(
                            websocket,
                            json.dumps({"type": "error", "detail": "房间处理消息失败"}, ensure_ascii=False),
                        )
                        continue
                    closed = await self._apply_result(room, result)
                    if closed:
                        await self._end_room_locked(room, "房间已结束")
                        break
        except Exception:
            pass
        finally:
            cleanup_task = None
            async with room.lock:
                existed = room.clients.pop(client.id, None)
                if existed is not None and not room.closed:
                    leave_result = await room.call("leave", client=client)
                    if leave_result.get("ok"):
                        closed = await self._apply_result(room, leave_result)
                        if closed:
                            await self._end_room_locked(room, "房间已结束")
                    else:
                        self._log(
                            f"room {room.user}/{room.id} onLeave error: {leave_result.get('error')}"
                        )
                        self._record(
                            room.user,
                            f"[room {room.id}] onLeave error: {leave_result.get('error')}",
                        )
                cleanup_task = self._drop_room_if_empty_locked(room)
            if cleanup_task is not None and cleanup_task is not asyncio.current_task():
                cleanup_task.cancel()
            self._log(f"disconnect user={username} room={room_id} client={client.id}")
            self._record(username, f"[room {room_id}] disconnect client={client.id}")

    async def shutdown(self):
        self._closed = True
        rooms = list(self.rooms.values())
        self.rooms.clear()
        for room in rooms:
            task = room.tick_task
            room.tick_task = None
            room.closed = True
            if task is not None and task is not asyncio.current_task():
                task.cancel()
            clients = list(room.clients.values())
            room.clients.clear()
            for client in clients:
                await self._close_ws(client.ws, code=1001, reason="服务重启")
