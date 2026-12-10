"""SQLite 持久化：会话、消息、工具调用、审批、审计。"""

import json
import os
import sqlite3
import threading
import time
import uuid


def now_ms():
    return int(time.time() * 1000)


SCHEMA = """
CREATE TABLE IF NOT EXISTS conversations(
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0,
    cli_session_id TEXT,
    cwd TEXT,
    model TEXT,
    total_cost_usd REAL DEFAULT 0,
    last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_conv_user ON conversations(username, updated_at DESC);

CREATE TABLE IF NOT EXISTS messages(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    turn_id TEXT,
    role TEXT NOT NULL,
    kind TEXT NOT NULL,
    content TEXT NOT NULL,
    cli_uuid TEXT,
    complete INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    UNIQUE(conversation_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_msg_conv ON messages(conversation_id, seq);

CREATE TABLE IF NOT EXISTS tool_calls(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL,
    turn_id TEXT,
    tool_use_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    input_json TEXT,
    status TEXT NOT NULL DEFAULT 'running',
    risk_level TEXT,
    approval_id TEXT,
    result_json TEXT,
    error TEXT,
    started_at INTEGER,
    finished_at INTEGER,
    UNIQUE(conversation_id, tool_use_id)
);
CREATE INDEX IF NOT EXISTS idx_tool_conv ON tool_calls(conversation_id, id);

CREATE TABLE IF NOT EXISTS approvals(
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    tool_call_id TEXT,
    tool_name TEXT NOT NULL,
    input_json TEXT,
    summary TEXT,
    risk_level TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    decided_at INTEGER,
    decided_by TEXT,
    note TEXT
);
CREATE INDEX IF NOT EXISTS idx_approval_conv ON approvals(conversation_id, status);

CREATE TABLE IF NOT EXISTS approval_rules(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT,
    tool_name TEXT NOT NULL,
    matcher TEXT NOT NULL,
    decision TEXT NOT NULL DEFAULT 'allow',
    created_at INTEGER NOT NULL,
    UNIQUE(conversation_id, tool_name, matcher)
);

CREATE TABLE IF NOT EXISTS audit_log(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    username TEXT,
    conversation_id TEXT,
    action TEXT NOT NULL,
    target TEXT,
    risk_level TEXT,
    detail_json TEXT,
    result TEXT
);

CREATE TABLE IF NOT EXISTS service_events(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    service_name TEXT,
    event TEXT,
    detail_json TEXT
);

CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
"""

SCHEMA_VERSION = 1


def _dumps(value):
    return json.dumps(value, ensure_ascii=False, default=str)


def _loads(value, default=None):
    if value is None:
        return default
    try:
        return json.loads(value)
    except Exception:
        return default


class AgentStorage:
    def __init__(self, db_path):
        self.db_path = db_path
        os.makedirs(os.path.dirname(db_path), exist_ok=True)
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(db_path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        with self._lock:
            self._conn.execute("PRAGMA journal_mode=WAL")
            self._conn.execute("PRAGMA synchronous=NORMAL")
            self._conn.execute("PRAGMA foreign_keys=ON")
            self._conn.execute("PRAGMA busy_timeout=5000")
            self._conn.executescript(SCHEMA)
            self._conn.execute(
                "INSERT OR REPLACE INTO meta(key, value) VALUES('schema_version', ?)",
                (str(SCHEMA_VERSION),),
            )
            self._conn.commit()
            self._recover_interrupted()

    def close(self):
        with self._lock:
            try:
                self._conn.close()
            except Exception:
                pass

    def _recover_interrupted(self):
        now = now_ms()
        self._conn.execute(
            "UPDATE messages SET complete=1 WHERE complete=0"
        )
        self._conn.execute(
            "UPDATE approvals SET status='expired', decided_at=? WHERE status='pending'", (now,)
        )
        self._conn.execute(
            "UPDATE tool_calls SET status='error', error='interrupted' WHERE status='running'"
        )
        self._conn.commit()

    def migrate_legacy(self, central_path, username):
        """把旧的中心库中该用户的历史对话复制到当前用户库（只执行一次）。"""
        if not central_path or os.path.abspath(central_path) == os.path.abspath(self.db_path):
            return
        if not os.path.exists(central_path):
            return
        with self._lock:
            row = self._conn.execute(
                "SELECT value FROM meta WHERE key='legacy_migrated'"
            ).fetchone()
            if row and row[0] == "1":
                return
            try:
                self._conn.execute("ATTACH DATABASE ? AS legacy", (central_path,))
                self._conn.execute("BEGIN")
                self._conn.execute(
                    "INSERT OR IGNORE INTO conversations "
                    "SELECT * FROM legacy.conversations WHERE username=?",
                    (username,),
                )
                ids = [r[0] for r in self._conn.execute(
                    "SELECT id FROM legacy.conversations WHERE username=?", (username,)
                )]
                for table in ("messages", "tool_calls", "approvals", "approval_rules"):
                    for conversation_id in ids:
                        self._conn.execute(
                            f"INSERT OR IGNORE INTO {table} "
                            f"SELECT * FROM legacy.{table} WHERE conversation_id=?",
                            (conversation_id,),
                        )
                self._conn.execute(
                    "INSERT OR REPLACE INTO meta(key, value) VALUES('legacy_migrated', '1')"
                )
                self._conn.commit()
            except Exception:
                try:
                    self._conn.rollback()
                except Exception:
                    pass
            finally:
                try:
                    self._conn.execute("DETACH DATABASE legacy")
                except Exception:
                    pass

    # ---------- conversations ----------
    def create_conversation(self, username, title="", cwd=None, model=None):
        conv_id = uuid.uuid4().hex[:12]
        ts = now_ms()
        with self._lock:
            self._conn.execute(
                "INSERT INTO conversations(id, username, title, created_at, updated_at, cwd, model) "
                "VALUES(?,?,?,?,?,?,?)",
                (conv_id, username, title or "新对话", ts, ts, cwd, model),
            )
            self._conn.commit()
        return self.get_conversation(conv_id)

    def get_conversation(self, conversation_id, username=None):
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM conversations WHERE id=?", (conversation_id,)
            ).fetchone()
        if row is None:
            return None
        data = dict(row)
        if username is not None and data.get("username") != username:
            return None
        return data

    def list_conversations(self, username, include_archived=False):
        sql = "SELECT * FROM conversations WHERE username=?"
        if not include_archived:
            sql += " AND archived=0"
        sql += " ORDER BY updated_at DESC"
        with self._lock:
            rows = self._conn.execute(sql, (username,)).fetchall()
        return [dict(r) for r in rows]

    def update_conversation(self, conversation_id, **fields):
        allowed = {
            "title", "archived", "cli_session_id", "cwd", "model",
            "total_cost_usd", "last_error", "updated_at",
        }
        updates = {k: v for k, v in fields.items() if k in allowed}
        if not updates:
            return
        updates.setdefault("updated_at", now_ms())
        cols = ", ".join(f"{k}=?" for k in updates)
        with self._lock:
            self._conn.execute(
                f"UPDATE conversations SET {cols} WHERE id=?",
                (*updates.values(), conversation_id),
            )
            self._conn.commit()

    def touch_conversation(self, conversation_id):
        self.update_conversation(conversation_id, updated_at=now_ms())

    def delete_conversation(self, conversation_id):
        with self._lock:
            for table in ("messages", "tool_calls", "approvals", "approval_rules"):
                self._conn.execute(f"DELETE FROM {table} WHERE conversation_id=?", (conversation_id,))
            self._conn.execute("DELETE FROM conversations WHERE id=?", (conversation_id,))
            self._conn.commit()

    # ---------- messages ----------
    def _next_seq(self, conversation_id):
        row = self._conn.execute(
            "SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM messages WHERE conversation_id=?",
            (conversation_id,),
        ).fetchone()
        return int(row["n"])

    def add_message(self, conversation_id, role, kind, content, turn_id=None,
                    cli_uuid=None, complete=1):
        ts = now_ms()
        with self._lock:
            seq = self._next_seq(conversation_id)
            cur = self._conn.execute(
                "INSERT INTO messages(conversation_id, seq, turn_id, role, kind, content, cli_uuid, complete, created_at) "
                "VALUES(?,?,?,?,?,?,?,?,?)",
                (conversation_id, seq, turn_id, role, kind, _dumps(content), cli_uuid, 1 if complete else 0, ts),
            )
            self._conn.commit()
            message_id = cur.lastrowid
        self.touch_conversation(conversation_id)
        return {
            "id": message_id,
            "conversation_id": conversation_id,
            "seq": seq,
            "turn_id": turn_id,
            "role": role,
            "kind": kind,
            "content": content,
            "complete": bool(complete),
            "created_at": ts,
        }

    def update_message_content(self, message_id, content, complete=None):
        with self._lock:
            if complete is None:
                self._conn.execute(
                    "UPDATE messages SET content=? WHERE id=?", (_dumps(content), message_id)
                )
            else:
                self._conn.execute(
                    "UPDATE messages SET content=?, complete=? WHERE id=?",
                    (_dumps(content), 1 if complete else 0, message_id),
                )
            self._conn.commit()

    def get_messages(self, conversation_id, after_seq=0, limit=1000):
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM messages WHERE conversation_id=? AND seq>? ORDER BY seq ASC LIMIT ?",
                (conversation_id, after_seq, limit),
            ).fetchall()
        result = []
        for row in rows:
            item = dict(row)
            item["content"] = _loads(item.get("content"), {})
            item["complete"] = bool(item.get("complete"))
            result.append(item)
        return result

    # ---------- tool calls ----------
    def upsert_tool_call(self, conversation_id, turn_id, tool_use_id, tool_name,
                         input_data=None, status="running", risk_level=None, approval_id=None):
        ts = now_ms()
        with self._lock:
            self._conn.execute(
                "INSERT INTO tool_calls(conversation_id, turn_id, tool_use_id, tool_name, input_json, status, risk_level, approval_id, started_at) "
                "VALUES(?,?,?,?,?,?,?,?,?) "
                "ON CONFLICT(conversation_id, tool_use_id) DO UPDATE SET "
                "tool_name=excluded.tool_name, input_json=excluded.input_json, status=excluded.status, "
                "risk_level=excluded.risk_level, approval_id=excluded.approval_id",
                (conversation_id, turn_id, tool_use_id, tool_name, _dumps(input_data or {}),
                 status, risk_level, approval_id, ts),
            )
            self._conn.commit()

    def finish_tool_call(self, conversation_id, tool_use_id, result=None, error=None, status="done"):
        ts = now_ms()
        with self._lock:
            self._conn.execute(
                "UPDATE tool_calls SET status=?, result_json=?, error=?, finished_at=? "
                "WHERE conversation_id=? AND tool_use_id=?",
                (status, _dumps(result) if result is not None else None, error, ts,
                 conversation_id, tool_use_id),
            )
            self._conn.commit()

    def get_tool_calls(self, conversation_id):
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM tool_calls WHERE conversation_id=? ORDER BY id ASC",
                (conversation_id,),
            ).fetchall()
        result = []
        for row in rows:
            item = dict(row)
            item["input"] = _loads(item.pop("input_json"), {})
            item["result"] = _loads(item.pop("result_json"), None)
            result.append(item)
        return result

    # ---------- approvals ----------
    def add_approval(self, conversation_id, tool_call_id, tool_name, input_data,
                     summary, risk_level):
        approval_id = uuid.uuid4().hex[:12]
        ts = now_ms()
        with self._lock:
            self._conn.execute(
                "INSERT INTO approvals(id, conversation_id, tool_call_id, tool_name, input_json, summary, risk_level, status, created_at) "
                "VALUES(?,?,?,?,?,?,?, 'pending', ?)",
                (approval_id, conversation_id, tool_call_id, tool_name,
                 _dumps(input_data), summary, risk_level, ts),
            )
            if tool_call_id:
                self._conn.execute(
                    "UPDATE tool_calls SET approval_id=?, risk_level=? WHERE conversation_id=? AND tool_use_id=?",
                    (approval_id, risk_level, conversation_id, tool_call_id),
                )
            self._conn.commit()
        return approval_id

    def get_approval(self, approval_id):
        with self._lock:
            row = self._conn.execute("SELECT * FROM approvals WHERE id=?", (approval_id,)).fetchone()
        if row is None:
            return None
        item = dict(row)
        item["input"] = _loads(item.pop("input_json"), {})
        return item

    def resolve_approval(self, approval_id, status, decided_by=None, note=None):
        with self._lock:
            self._conn.execute(
                "UPDATE approvals SET status=?, decided_at=?, decided_by=?, note=? WHERE id=?",
                (status, now_ms(), decided_by, note, approval_id),
            )
            self._conn.commit()

    def get_pending_approvals(self, conversation_id):
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM approvals WHERE conversation_id=? AND status='pending' ORDER BY created_at",
                (conversation_id,),
            ).fetchall()
        result = []
        for row in rows:
            item = dict(row)
            item["input"] = _loads(item.pop("input_json"), {})
            result.append(item)
        return result

    def add_rule(self, conversation_id, tool_name, matcher, decision="allow"):
        with self._lock:
            self._conn.execute(
                "INSERT OR REPLACE INTO approval_rules(conversation_id, tool_name, matcher, decision, created_at) "
                "VALUES(?,?,?,?,?)",
                (conversation_id, tool_name, matcher, decision, now_ms()),
            )
            self._conn.commit()

    def match_rule(self, conversation_id, tool_name, matcher):
        with self._lock:
            row = self._conn.execute(
                "SELECT decision FROM approval_rules WHERE tool_name=? AND matcher=? "
                "AND (conversation_id=? OR conversation_id IS NULL) ORDER BY conversation_id IS NULL LIMIT 1",
                (tool_name, matcher, conversation_id),
            ).fetchone()
        return row["decision"] if row else None

    # ---------- audit ----------
    def audit(self, action, username=None, conversation_id=None, target=None,
              risk_level=None, detail=None, result=None):
        with self._lock:
            self._conn.execute(
                "INSERT INTO audit_log(ts, username, conversation_id, action, target, risk_level, detail_json, result) "
                "VALUES(?,?,?,?,?,?,?,?)",
                (now_ms(), username, conversation_id, action, target, risk_level,
                 _dumps(detail or {}), result),
            )
            self._conn.commit()

    def add_service_event(self, service_name, event, detail=None):
        with self._lock:
            self._conn.execute(
                "INSERT INTO service_events(ts, service_name, event, detail_json) VALUES(?,?,?,?)",
                (now_ms(), service_name, event, _dumps(detail or {})),
            )
            self._conn.commit()
