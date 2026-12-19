"""WebSocket 订阅与事件分发（按会话隔离）。"""

import asyncio
import collections

from src.account import is_superadmin

from . import events


class AgentConnection:
    def __init__(self, websocket, username, session_id, is_admin=False):
        self.websocket = websocket
        self.username = username
        self.session_id = session_id
        self.is_admin = bool(is_admin)
        self.queue = asyncio.Queue(maxsize=1000)
        self.subscriptions = set()
        self.alive = True
        self.last_seq = {}
        # 页面在线画像（当前查看的会话、是否桌面客户端、平台、设备标识），
        # 用于客户端 AI 工具选择正确的执行窗口。
        self.presence = {}

    def push(self, message):
        if not self.alive:
            return
        try:
            self.queue.put_nowait(message)
        except asyncio.QueueFull:
            self.alive = False


class AgentBroker:
    """把事件分发给订阅了对应会话的连接，并保留短期重放缓冲。"""

    def __init__(self, loop):
        self.loop = loop
        self.connections = set()
        self._seq = {}
        self._ring = collections.defaultdict(lambda: collections.deque(maxlen=2000))

    # ---------- connection lifecycle ----------
    def register(self, websocket, username, session_id):
        try:
            admin = is_superadmin(username)
        except Exception:
            admin = False
        conn = AgentConnection(websocket, username, session_id, admin)
        self.connections.add(conn)
        return conn

    def unregister(self, conn):
        conn.alive = False
        self.connections.discard(conn)

    def subscribe(self, conn, conversation_id):
        conn.subscriptions.add(conversation_id)

    def unsubscribe(self, conn, conversation_id):
        conn.subscriptions.discard(conversation_id)

    def subscribers(self, conversation_id):
        return [c for c in self.connections if c.alive and conversation_id in c.subscriptions]

    # ---------- publishing ----------
    def _next_seq(self, conversation_id):
        seq = self._seq.get(conversation_id, 0) + 1
        self._seq[conversation_id] = seq
        return seq

    def publish(self, conversation_id, tag, body):
        seq = self._next_seq(conversation_id)
        payload = dict(body or {})
        payload.setdefault("conversation_id", conversation_id)
        payload["seq"] = seq
        payload.setdefault("ts", events.now_ms())
        message = {"tag": tag, "body": events.redact_obj(payload)}
        self._ring[conversation_id].append(message)
        for conn in self.subscribers(conversation_id):
            conn.push(message)
        return message

    def publish_all(self, tag, body):
        payload = dict(body or {})
        payload.setdefault("ts", events.now_ms())
        message = {"tag": tag, "body": events.redact_obj(payload)}
        for conn in list(self.connections):
            if conn.alive:
                conn.push(message)
        return message

    def publish_threadsafe(self, conversation_id, tag, body):
        self.loop.call_soon_threadsafe(self.publish, conversation_id, tag, body)

    def publish_all_threadsafe(self, tag, body):
        self.loop.call_soon_threadsafe(self.publish_all, tag, body)

    def publish_user(self, username, tag, body):
        """只推送给指定用户的连接，避免对话标题等跨用户泄露。"""
        payload = dict(body or {})
        payload.setdefault("ts", events.now_ms())
        message = {"tag": tag, "body": events.redact_obj(payload)}
        for conn in list(self.connections):
            if conn.alive and conn.username == username:
                conn.push(message)
        return message

    def publish_user_threadsafe(self, username, tag, body):
        self.loop.call_soon_threadsafe(self.publish_user, username, tag, body)

    def publish_admins(self, tag, body):
        """只推送给 SuperAdmin 连接，避免服务名/日志泄露给普通用户。"""
        payload = dict(body or {})
        payload.setdefault("ts", events.now_ms())
        message = {"tag": tag, "body": events.redact_obj(payload)}
        for conn in list(self.connections):
            if conn.alive and conn.is_admin:
                conn.push(message)
        return message

    def publish_admins_threadsafe(self, tag, body):
        self.loop.call_soon_threadsafe(self.publish_admins, tag, body)

    def replay(self, conversation_id, after_seq=0):
        return [m for m in self._ring.get(conversation_id, []) if m["body"].get("seq", 0) > after_seq]
