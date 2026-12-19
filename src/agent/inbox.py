"""通用消息中心：会话（Thread）、消息、参与者与未读状态。

独立于 Agent 对话（conversations/messages）的 SQLite 存储，用于：
- AI / 脚本 / 系统主动通知与提问（kind=question，可回复）；
- 以后的用户↔用户私信（type=direct）与群聊（type=group）。

同一个存储实例由 8805 进程独占写入；所有变更通过 AgentBroker 推送给
参与者的在线连接（tag=msg_event）。
"""

import json
import os
import re
import sqlite3
import threading
import time
import uuid

from . import events

THREAD_TYPES = {"assistant", "task", "system", "direct", "group"}
MESSAGE_KINDS = {"text", "question", "answer", "notice", "alert", "result"}
SENDER_TYPES = {"user", "agent", "system"}
THREAD_ID_RE = re.compile(r"^[A-Za-z0-9_.\-]{1,64}$")

MAX_BODY_CHARS = 20000
MAX_LIMIT = 200


def _now_ms():
    return int(time.time() * 1000)


def _json_loads(raw, default=None):
    if not raw:
        return default
    try:
        return json.loads(raw)
    except Exception:
        return default


def _json_dumps(value):
    if value is None:
        return None
    try:
        return json.dumps(value, ensure_ascii=False)
    except Exception:
        return None


def _clean_text(value, limit=MAX_BODY_CHARS):
    text = str(value or "")
    if len(text) > limit:
        text = text[:limit]
    return text.strip()


SCHEMA = """
CREATE TABLE IF NOT EXISTS msg_threads(
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL DEFAULT 'task',
    title TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL DEFAULT '',
    agent_conversation_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    meta_json TEXT
);

CREATE TABLE IF NOT EXISTS msg_participants(
    thread_id TEXT NOT NULL,
    username TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    joined_at INTEGER NOT NULL,
    muted INTEGER NOT NULL DEFAULT 0,
    last_read_seq INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(thread_id, username)
);
CREATE INDEX IF NOT EXISTS idx_msg_part_user ON msg_participants(username, thread_id);

CREATE TABLE IF NOT EXISTS msg_messages(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    sender_type TEXT NOT NULL,
    sender_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'text',
    body TEXT NOT NULL DEFAULT '',
    payload_json TEXT,
    reply_to INTEGER,
    status TEXT,
    resolved_at INTEGER,
    resolved_by TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE(thread_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_msg_thread_seq ON msg_messages(thread_id, seq);
CREATE INDEX IF NOT EXISTS idx_msg_message_id ON msg_messages(id);
"""


class InboxStorage:
    """消息中心 SQLite 存储（线程安全）。"""

    def __init__(self, db_path):
        self.db_path = db_path
        os.makedirs(os.path.dirname(db_path), exist_ok=True)
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(db_path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        with self._lock:
            self._conn.execute("PRAGMA journal_mode=WAL")
            self._conn.execute("PRAGMA synchronous=NORMAL")
            self._conn.execute("PRAGMA busy_timeout=5000")
            self._conn.executescript(SCHEMA)
            self._conn.commit()

    def close(self):
        with self._lock:
            try:
                self._conn.close()
            except Exception:
                pass

    # ---------- row serializers ----------
    def _message_dict(self, row):
        data = {
            "id": row["id"],
            "thread_id": row["thread_id"],
            "seq": row["seq"],
            "sender_type": row["sender_type"],
            "sender_id": row["sender_id"],
            "kind": row["kind"],
            "body": row["body"],
            "payload": _json_loads(row["payload_json"], None),
            "reply_to": row["reply_to"],
            "status": row["status"],
            "resolved_at": row["resolved_at"],
            "resolved_by": row["resolved_by"],
            "created_at": row["created_at"],
        }
        return data

    def _thread_dict(self, row):
        return {
            "id": row["id"],
            "type": row["type"],
            "title": row["title"],
            "created_by": row["created_by"],
            "agent_conversation_id": row["agent_conversation_id"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
            "meta": _json_loads(row["meta_json"], None) or {},
        }

    # ---------- thread queries ----------
    def get_thread(self, thread_id):
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM msg_threads WHERE id=?", (thread_id,)
            ).fetchone()
        return self._thread_dict(row) if row else None

    def get_participant(self, thread_id, username):
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM msg_participants WHERE thread_id=? AND username=?",
                (thread_id, username),
            ).fetchone()
        return dict(row) if row else None

    def list_participants(self, thread_id):
        with self._lock:
            rows = self._conn.execute(
                "SELECT username, role, joined_at, muted FROM msg_participants "
                "WHERE thread_id=? ORDER BY joined_at ASC",
                (thread_id,),
            ).fetchall()
        return [dict(row) for row in rows]

    def _thread_summary(self, username, thread_row, participant):
        thread = self._thread_dict(thread_row)
        with self._lock:
            last = self._conn.execute(
                "SELECT * FROM msg_messages WHERE thread_id=? ORDER BY seq DESC LIMIT 1",
                (thread["id"],),
            ).fetchone()
            max_seq_row = self._conn.execute(
                "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM msg_messages WHERE thread_id=?",
                (thread["id"],),
            ).fetchone()
            unread_row = self._conn.execute(
                "SELECT COUNT(*) AS count FROM msg_messages "
                "WHERE thread_id=? AND seq > ? "
                "AND NOT (sender_type='user' AND sender_id=?)",
                (thread["id"], participant["last_read_seq"], username),
            ).fetchone()
            pending_row = self._conn.execute(
                "SELECT COUNT(*) AS count FROM msg_messages "
                "WHERE thread_id=? AND kind='question' AND status='pending'",
                (thread["id"],),
            ).fetchone()
        thread["last_message"] = self._message_dict(last) if last else None
        thread["max_seq"] = int(max_seq_row["max_seq"] or 0) if max_seq_row else 0
        thread["unread_count"] = int(unread_row["count"] or 0) if unread_row else 0
        thread["pending_count"] = int(pending_row["count"] or 0) if pending_row else 0
        thread["last_read_seq"] = int(participant["last_read_seq"] or 0)
        thread["muted"] = bool(participant["muted"])
        thread["role"] = participant["role"]
        with self._lock:
            thread["participants"] = [
                {"username": row["username"], "role": row["role"]}
                for row in self._conn.execute(
                    "SELECT username, role FROM msg_participants "
                    "WHERE thread_id=? ORDER BY joined_at ASC",
                    (thread["id"],),
                ).fetchall()
            ]
        return thread

    def list_threads(self, username):
        with self._lock:
            rows = self._conn.execute(
                "SELECT t.*, p.last_read_seq, p.muted, p.role "
                "FROM msg_threads t JOIN msg_participants p ON p.thread_id=t.id "
                "WHERE p.username=? ORDER BY t.updated_at DESC, t.created_at DESC",
                (username,),
            ).fetchall()
            result = []
            for row in rows:
                participant = {
                    "username": username,
                    "role": row["role"],
                    "last_read_seq": row["last_read_seq"],
                    "muted": row["muted"],
                }
                result.append(self._thread_summary(username, row, participant))
        return result

    def thread_for_user(self, thread_id, username):
        with self._lock:
            participant = self.get_participant(thread_id, username)
            if not participant:
                return None
            row = self._conn.execute(
                "SELECT * FROM msg_threads WHERE id=?", (thread_id,)
            ).fetchone()
            if not row:
                return None
            return self._thread_summary(username, row, participant)

    def find_direct_thread(self, username, other):
        """查找两位用户之间已有的 direct 会话，返回 thread_id 或 None。"""
        with self._lock:
            row = self._conn.execute(
                "SELECT t.id FROM msg_threads t "
                "JOIN msg_participants p1 ON p1.thread_id=t.id AND p1.username=? "
                "JOIN msg_participants p2 ON p2.thread_id=t.id AND p2.username=? "
                "WHERE t.type='direct' "
                "AND (SELECT COUNT(*) FROM msg_participants x WHERE x.thread_id=t.id)=2 "
                "ORDER BY t.updated_at DESC LIMIT 1",
                (username, other),
            ).fetchone()
        return row["id"] if row else None

    def create_thread(
        self,
        type,
        title,
        created_by,
        participants,
        thread_id=None,
        agent_conversation_id=None,
        meta=None,
    ):
        thread_type = type if type in THREAD_TYPES else "task"
        if thread_id is None:
            thread_id = "th_" + uuid.uuid4().hex[:16]
        elif not THREAD_ID_RE.match(thread_id):
            raise ValueError("thread_id 只能包含字母、数字、下划线、点和短横线")
        clean_participants = []
        for item in participants or []:
            name = str(item or "").strip()
            if name and name not in clean_participants:
                clean_participants.append(name)
        if created_by and created_by not in clean_participants:
            clean_participants.append(created_by)
        if not clean_participants:
            raise ValueError("至少需要一个参与者")
        now = _now_ms()
        with self._lock:
            existing = self._conn.execute(
                "SELECT * FROM msg_threads WHERE id=?", (thread_id,)
            ).fetchone()
            if existing:
                caller = self._conn.execute(
                    "SELECT 1 FROM msg_participants WHERE thread_id=? AND username=?",
                    (thread_id, created_by),
                ).fetchone()
                if not caller:
                    raise PermissionError("不是该会话的参与者")
                # 已存在的会话由参与者继续使用；把新参与者补进来。
                for name in clean_participants:
                    self._conn.execute(
                        "INSERT OR IGNORE INTO msg_participants"
                        "(thread_id, username, role, joined_at, muted, last_read_seq) "
                        "VALUES(?,?,?,?,0,0)",
                        (thread_id, name, "owner" if name == created_by else "member", now),
                    )
                if title and not existing["title"]:
                    self._conn.execute(
                        "UPDATE msg_threads SET title=? WHERE id=?", (title, thread_id)
                    )
                self._conn.commit()
                return self.get_thread(thread_id)
            self._conn.execute(
                "INSERT INTO msg_threads(id, type, title, created_by, "
                "agent_conversation_id, created_at, updated_at, meta_json) "
                "VALUES(?,?,?,?,?,?,?,?)",
                (
                    thread_id,
                    thread_type,
                    _clean_text(title, 200),
                    created_by or clean_participants[0],
                    agent_conversation_id,
                    now,
                    now,
                    _json_dumps(meta),
                ),
            )
            for name in clean_participants:
                self._conn.execute(
                    "INSERT OR IGNORE INTO msg_participants"
                    "(thread_id, username, role, joined_at, muted, last_read_seq) "
                    "VALUES(?,?,?,?,0,0)",
                    (
                        thread_id,
                        name,
                        "owner" if name == created_by else "member",
                        now,
                    ),
                )
            self._conn.commit()
        return self.get_thread(thread_id)

    # ---------- messages ----------
    def add_message(
        self,
        thread_id,
        sender_type,
        sender_id,
        kind,
        body,
        payload=None,
        reply_to=None,
        status=None,
    ):
        if sender_type not in SENDER_TYPES:
            raise ValueError("无效的 sender_type")
        if kind not in MESSAGE_KINDS:
            raise ValueError("无效的消息类型")
        text = _clean_text(body)
        now = _now_ms()
        with self._lock:
            seq_row = self._conn.execute(
                "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM msg_messages WHERE thread_id=?",
                (thread_id,),
            ).fetchone()
            seq = int(seq_row["max_seq"] or 0) + 1
            resolved_status = status
            if kind == "question" and resolved_status is None:
                resolved_status = "pending"
            cursor = self._conn.execute(
                "INSERT INTO msg_messages(thread_id, seq, sender_type, sender_id, "
                "kind, body, payload_json, reply_to, status, created_at) "
                "VALUES(?,?,?,?,?,?,?,?,?,?)",
                (
                    thread_id,
                    seq,
                    sender_type,
                    sender_id,
                    kind,
                    text,
                    _json_dumps(payload),
                    reply_to,
                    resolved_status,
                    now,
                ),
            )
            message_id = cursor.lastrowid
            self._conn.execute(
                "UPDATE msg_threads SET updated_at=? WHERE id=?",
                (now, thread_id),
            )
            # 发送者自己的未读游标推进到最新，避免自己的消息算未读。
            self._conn.execute(
                "UPDATE msg_participants SET last_read_seq=? "
                "WHERE thread_id=? AND username=? AND last_read_seq < ?",
                (seq, thread_id, sender_id, seq),
            )
            self._conn.commit()
            row = self._conn.execute(
                "SELECT * FROM msg_messages WHERE id=?", (message_id,)
            ).fetchone()
        return self._message_dict(row)

    def get_message(self, message_id):
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM msg_messages WHERE id=?", (message_id,)
            ).fetchone()
        return self._message_dict(row) if row else None

    def get_messages(self, thread_id, before_seq=None, limit=50):
        try:
            limit = max(1, min(MAX_LIMIT, int(limit)))
        except (TypeError, ValueError):
            limit = 50
        sql = "SELECT * FROM msg_messages WHERE thread_id=?"
        params = [thread_id]
        if before_seq is not None:
            try:
                sql += " AND seq < ?"
                params.append(int(before_seq))
            except (TypeError, ValueError):
                pass
        sql += " ORDER BY seq DESC LIMIT ?"
        params.append(limit + 1)
        with self._lock:
            rows = self._conn.execute(sql, params).fetchall()
        has_more = len(rows) > limit
        rows = rows[:limit]
        messages = [self._message_dict(row) for row in reversed(rows)]
        return messages, has_more

    def mark_read(self, thread_id, username, seq=None):
        with self._lock:
            if seq is None:
                row = self._conn.execute(
                    "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM msg_messages WHERE thread_id=?",
                    (thread_id,),
                ).fetchone()
                seq = int(row["max_seq"] or 0)
            try:
                seq = int(seq)
            except (TypeError, ValueError):
                seq = 0
            row = self._conn.execute(
                "SELECT last_read_seq FROM msg_participants WHERE thread_id=? AND username=?",
                (thread_id, username),
            ).fetchone()
            if not row:
                return None
            last_read = max(int(row["last_read_seq"] or 0), seq)
            self._conn.execute(
                "UPDATE msg_participants SET last_read_seq=? "
                "WHERE thread_id=? AND username=?",
                (last_read, thread_id, username),
            )
            self._conn.commit()
        return last_read

    def resolve_question(self, thread_id, message_id, username, answer_text=None):
        """把 question 标记为 answered；返回 (question, answer_message)。"""
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM msg_messages WHERE id=? AND thread_id=?",
                (message_id, thread_id),
            ).fetchone()
            if not row:
                raise ValueError("消息不存在")
            if row["kind"] != "question":
                raise ValueError("该消息不是需要回答的问题")
            if row["status"] and row["status"] != "pending":
                raise ValueError("该问题已经处理过或已过期")
            now = _now_ms()
            self._conn.execute(
                "UPDATE msg_messages SET status='answered', resolved_at=?, resolved_by=? "
                "WHERE id=?",
                (now, username, message_id),
            )
            self._conn.commit()
        question = self.get_message(message_id)
        answer = None
        if answer_text:
            payload = {"question_id": message_id, "question_seq": question["seq"]}
            answer = self.add_message(
                thread_id,
                "user",
                username,
                "answer",
                answer_text,
                payload=payload,
                reply_to=message_id,
            )
        return question, answer

    def mark_question_answered(self, message_id, username):
        with self._lock:
            self._conn.execute(
                "UPDATE msg_messages SET status='answered', resolved_at=?, resolved_by=? "
                "WHERE id=? AND kind='question' AND status='pending'",
                (_now_ms(), username, message_id),
            )
            self._conn.commit()


class InboxService:
    """在存储之上封装业务规则与事件推送。"""

    def __init__(self, db_path, broker_getter=None):
        self.storage = InboxStorage(db_path)
        # broker 在 AgentService.start() 里才创建，用 getter 延迟获取。
        self._broker_getter = broker_getter or (lambda: None)

    def close(self):
        self.storage.close()

    @property
    def broker(self):
        try:
            return self._broker_getter()
        except Exception:
            return None

    # ---------- push ----------
    def _push_thread_event(self, thread_id, action, message=None, extra=None):
        broker = self.broker
        if broker is None:
            return
        participants = self.storage.list_participants(thread_id)
        for participant in participants:
            username = participant["username"]
            thread = self.storage.thread_for_user(thread_id, username)
            body = {"action": action, "thread_id": thread_id, "thread": thread}
            if message is not None:
                body["message"] = message
            if extra:
                body.update(extra)
            try:
                broker.publish_user(username, events.EV_MSG_EVENT, body)
            except Exception:
                pass

    # ---------- commands ----------
    def create_thread(self, username, body, allow_other_participants=False):
        participants = body.get("participants") or [username]
        if isinstance(participants, str):
            participants = [participants]
        participants = [str(item).strip() for item in participants if str(item).strip()]
        if username not in participants:
            participants.insert(0, username)
        if not allow_other_participants:
            others = [item for item in participants if item != username]
            if others:
                raise PermissionError("当前仅允许创建只包含自己的会话")
        thread = self.storage.create_thread(
            type=str(body.get("type") or "task"),
            title=body.get("title") or "",
            created_by=username,
            participants=participants,
            thread_id=body.get("id") or body.get("thread_id") or None,
            agent_conversation_id=body.get("agent_conversation_id"),
            meta=body.get("meta") if isinstance(body.get("meta"), dict) else None,
        )
        self._push_thread_event(thread["id"], "thread_update")
        return thread

    def create_direct(self, username, body):
        """用户↔用户私信：选择对方用户名，复用已有 direct 会话或新建。"""
        from src import account as account_mod

        raw_other = body.get("username") if isinstance(body, dict) else body
        try:
            other = account_mod.validate_username(str(raw_other or "").strip())
        except ValueError:
            raise ValueError("用户名不合法")
        if other == username:
            raise ValueError("不能给自己发私信")
        if other == "guest":
            raise ValueError("不能给 guest 发私信")
        account_dir = os.path.join(account_mod.ACCOUNT_DIR, other)
        if not os.path.isdir(account_dir):
            raise ValueError("用户不存在")
        existing = self.storage.find_direct_thread(username, other)
        if existing:
            return self.storage.thread_for_user(existing, username)
        thread = self.storage.create_thread(
            type="direct",
            title="",
            created_by=username,
            participants=[username, other],
        )
        self._push_thread_event(thread["id"], "thread_update")
        return self.storage.thread_for_user(thread["id"], username)

    def publish(self, username, body, allow_other_participants=False):
        """脚本 / 服务 / AI 发布一条通知或提问。"""
        sender_type = str(body.get("sender_type") or "system")
        if sender_type not in ("agent", "system"):
            raise ValueError("publish 的 sender_type 只能是 agent 或 system")
        kind = str(body.get("kind") or "notice")
        if kind in ("answer", "question", "text"):
            # 脚本侧显式提问也要走 question；text 交给普通发送接口。
            if kind == "text":
                kind = "notice"
        if kind not in MESSAGE_KINDS or kind == "answer":
            raise ValueError("无效的消息类型")
        text = _clean_text(body.get("body") if body.get("body") is not None else body.get("text"))
        if not text and kind != "question":
            raise ValueError("消息内容不能为空")
        thread_id = str(body.get("thread_id") or body.get("thread") or "").strip() or None
        requested_participants = body.get("participants") or body.get("to") or []
        if isinstance(requested_participants, str):
            requested_participants = [requested_participants]
        requested_participants = [
            str(item).strip() for item in requested_participants if str(item).strip()
        ]
        if requested_participants and not allow_other_participants:
            others = [item for item in requested_participants if item != username]
            if others:
                raise PermissionError("当前仅允许向自己的消息中心发布")
        if thread_id:
            existing = self.storage.get_thread(thread_id)
            if existing is None:
                if not THREAD_ID_RE.match(thread_id):
                    raise ValueError("thread_id 只能包含字母、数字、下划线、点和短横线")
                participants = [username] + requested_participants
                self.storage.create_thread(
                    type=str(body.get("thread_type") or "task"),
                    title=body.get("thread_title") or body.get("title") or "",
                    created_by=username,
                    participants=participants,
                    thread_id=thread_id,
                    agent_conversation_id=body.get("agent_conversation_id"),
                    meta=body.get("meta") if isinstance(body.get("meta"), dict) else None,
                )
            else:
                participant = self.storage.get_participant(thread_id, username)
                if not participant:
                    raise PermissionError("不是该会话的参与者")
                # 目标参与者已存在时不重复添加；新成员只在允许时加入。
                for name in requested_participants:
                    if name != username:
                        self.storage.create_thread(
                            type=existing["type"],
                            title=existing["title"],
                            created_by=username,
                            participants=[name],
                            thread_id=thread_id,
                        )
        else:
            participants = [username] + requested_participants
            thread = self.storage.create_thread(
                type=str(body.get("thread_type") or "task"),
                title=body.get("thread_title") or body.get("title") or "",
                created_by=username,
                participants=participants,
                agent_conversation_id=body.get("agent_conversation_id"),
                meta=body.get("meta") if isinstance(body.get("meta"), dict) else None,
            )
            thread_id = thread["id"]

        payload = body.get("payload") if isinstance(body.get("payload"), dict) else None
        if body.get("require_reply") and kind == "notice":
            kind = "question"
        message = self.storage.add_message(
            thread_id,
            sender_type,
            str(body.get("sender_id") or sender_type),
            kind,
            text,
            payload=payload,
            status="pending" if kind == "question" else None,
        )
        self._push_thread_event(thread_id, "message", message=message)
        return {
            "thread": self.storage.thread_for_user(thread_id, username),
            "message": message,
        }

    def send_message(self, username, thread_id, body):
        participant = self.storage.get_participant(thread_id, username)
        if not participant:
            raise PermissionError("不是该会话的参与者")
        text = _clean_text(body.get("body") if body.get("body") is not None else body.get("text"))
        if not text:
            raise ValueError("消息内容不能为空")
        kind = str(body.get("kind") or "text")
        if kind not in ("text", "notice"):
            raise ValueError("普通发送只支持 text / notice")
        payload = body.get("payload") if isinstance(body.get("payload"), dict) else None
        message = self.storage.add_message(
            thread_id, "user", username, kind, text, payload=payload
        )
        self._push_thread_event(thread_id, "message", message=message)
        return {"thread": self.storage.thread_for_user(thread_id, username), "message": message}

    def answer(self, username, thread_id, body):
        participant = self.storage.get_participant(thread_id, username)
        if not participant:
            raise PermissionError("不是该会话的参与者")
        try:
            message_id = int(body.get("message_id") or body.get("id") or 0)
        except (TypeError, ValueError):
            message_id = 0
        if not message_id:
            raise ValueError("缺少 message_id")
        text = _clean_text(body.get("body") if body.get("body") is not None else body.get("text"))
        if not text and body.get("answers") is not None:
            answers = body.get("answers")
            if isinstance(answers, dict):
                text = "\n".join(f"{key}: {value}" for key, value in answers.items())
            elif isinstance(answers, list):
                text = "\n".join(str(item) for item in answers)
            else:
                text = str(answers)
        if not text:
            raise ValueError("回答内容不能为空")
        question, answer_message = self.storage.resolve_question(
            thread_id, message_id, username, text
        )
        self._push_thread_event(
            thread_id, "question_resolved", message=question, extra={"answer": answer_message}
        )
        if answer_message is not None:
            self._push_thread_event(thread_id, "message", message=answer_message)
        return {
            "question": question,
            "answer": answer_message,
            "thread": self.storage.thread_for_user(thread_id, username),
        }

    def mark_read(self, username, thread_id, seq=None):
        participant = self.storage.get_participant(thread_id, username)
        if not participant:
            raise PermissionError("不是该会话的参与者")
        last_read = self.storage.mark_read(thread_id, username, seq)
        self._push_thread_event(
            thread_id, "read", extra={"username": username, "last_read_seq": last_read}
        )
        return self.storage.thread_for_user(thread_id, username)
