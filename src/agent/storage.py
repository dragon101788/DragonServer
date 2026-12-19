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
    title_auto INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0,
    cli_session_id TEXT,
    cwd TEXT,
    context_path TEXT,
    model TEXT,
    effort TEXT,
    max_turns INTEGER,
    permission_mode TEXT DEFAULT 'standard',
    total_cost_usd REAL DEFAULT 0,
    total_tokens INTEGER DEFAULT 0,
    last_usage_json TEXT,
    last_error TEXT,
    resume_at TEXT,
    resume_drops_turn TEXT,
    client_target TEXT,
    client_dir TEXT,
    active_turn_id TEXT,
    auto_resume_chain INTEGER NOT NULL DEFAULT 0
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

CREATE TABLE IF NOT EXISTS turn_checkpoints(
    conversation_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    cli_session_id TEXT NOT NULL,
    cwd TEXT,
    user_uuid TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(conversation_id, turn_id)
);
CREATE INDEX IF NOT EXISTS idx_checkpoint_conv ON turn_checkpoints(conversation_id, created_at);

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

CREATE TABLE IF NOT EXISTS background_tasks(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    turn_id TEXT,
    tool_use_id TEXT,
    description TEXT,
    task_type TEXT,
    status TEXT NOT NULL DEFAULT 'running',
    output_file TEXT,
    summary TEXT,
    usage_json TEXT,
    last_tool_name TEXT,
    started_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    finished_at INTEGER,
    UNIQUE(conversation_id, task_id)
);
CREATE INDEX IF NOT EXISTS idx_bg_task_conv ON background_tasks(conversation_id, status);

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
    note TEXT,
    decision TEXT,
    answers_json TEXT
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

CREATE TABLE IF NOT EXISTS tool_grants(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT,
    tool_name TEXT NOT NULL,
    category TEXT NOT NULL,
    expires_at INTEGER,
    created_at INTEGER NOT NULL,
    UNIQUE(conversation_id, tool_name, category)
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

CREATE TABLE IF NOT EXISTS incidents(
    id TEXT PRIMARY KEY,
    service TEXT NOT NULL,
    kind TEXT NOT NULL,
    severity TEXT,
    status TEXT NOT NULL,
    summary TEXT,
    details_json TEXT,
    log_excerpt TEXT,
    analysis_json TEXT,
    analysis_status TEXT,
    occurrences INTEGER DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    recovered_at INTEGER,
    notified_at INTEGER,
    notify_error TEXT,
    decision TEXT,
    decided_at INTEGER,
    decided_by TEXT,
    decision_note TEXT
);
CREATE INDEX IF NOT EXISTS idx_incidents_service ON incidents(service, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_incidents_status ON incidents(status, created_at DESC);

CREATE TABLE IF NOT EXISTS incident_events(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    kind TEXT NOT NULL,
    detail_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_incident_events ON incident_events(incident_id, id);
"""

SCHEMA_VERSION = 8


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
            self._migrate_schema()
            self._conn.execute(
                "INSERT OR REPLACE INTO meta(key, value) VALUES('schema_version', ?)",
                (str(SCHEMA_VERSION),),
            )
            self._conn.commit()
            self._recover_interrupted()

    def _migrate_schema(self):
        """旧库补列：CREATE TABLE IF NOT EXISTS 不会自动新增字段。"""
        columns = {row["name"] for row in self._conn.execute(
            "PRAGMA table_info(conversations)"
        )}
        for name, ddl in (
            ("effort", "TEXT"),
            ("max_turns", "INTEGER"),
            ("permission_mode", "TEXT DEFAULT 'standard'"),
            ("context_path", "TEXT"),
            ("resume_at", "TEXT"),
            ("resume_drops_turn", "TEXT"),
            ("plan_mode", "INTEGER DEFAULT 0"),
            # 旧对话默认不参与自动命名，避免覆盖用户手动改过的标题。
            ("title_auto", "INTEGER NOT NULL DEFAULT 0"),
            # 会话累计 token 用量；旧库补列后从 0 开始累计。
            ("total_tokens", "INTEGER DEFAULT 0"),
            # 最近一轮的用量快照（JSON），用于切回会话时恢复底部用量行。
            ("last_usage_json", "TEXT"),
            # 客户端 AI 目标设备：空/NULL 表示服务器，local 表示当前电脑客户端，
            # 否则为 P2P 设备 id。
            ("client_target", "TEXT"),
            # 客户端目标机器上的真实目录（如 D:\IMPORTANT\结构设计），
            # 用于提示模型当前工作目录；服务器会话留空。
            ("client_dir", "TEXT"),
            # 正在执行的回合标记：进程在回合中被重启/崩溃后据此自动续跑。
            ("active_turn_id", "TEXT"),
            # 连续自动续跑次数（用户正常发新消息时清零），避免无限续跑。
            ("auto_resume_chain", "INTEGER NOT NULL DEFAULT 0"),
        ):
            if name not in columns:
                self._conn.execute(
                    f"ALTER TABLE conversations ADD COLUMN {name} {ddl}"
                )
        # 空字符串统一成 NULL：NULL 表示“跟随用户默认权限”，
        # 旧的显式 'standard' 行保持原样，不做迁移。
        self._conn.execute(
            "UPDATE conversations SET permission_mode=NULL WHERE permission_mode=''"
        )
        # 已处理的审批要能回显用户的选择：问题答案和 decision 单独落库，
        # 刷新页面后仍能在时间线里看到只读卡片。
        approval_columns = {row["name"] for row in self._conn.execute(
            "PRAGMA table_info(approvals)"
        )}
        for name, ddl in (("decision", "TEXT"), ("answers_json", "TEXT")):
            if name not in approval_columns:
                self._conn.execute(
                    f"ALTER TABLE approvals ADD COLUMN {name} {ddl}"
                )
        self._conn.commit()

    def _common_columns(self, table):
        """当前库与 legacy 库的同名列，避免 SELECT * 因新增列而错位。"""
        local = [row[1] for row in self._conn.execute(f"PRAGMA table_info({table})")]
        try:
            legacy = [row[1] for row in self._conn.execute(
                f"PRAGMA legacy.table_info({table})"
            )]
        except sqlite3.Error:
            return []
        legacy_set = set(legacy)
        return [name for name in local if name in legacy_set]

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
        self._conn.execute(
            "UPDATE background_tasks SET status='interrupted', updated_at=?, "
            "finished_at=COALESCE(finished_at, ?) WHERE status IN ('running','pending','paused')",
            (now, now),
        )
        self._conn.execute(
            "DELETE FROM tool_grants WHERE expires_at IS NOT NULL AND expires_at <= ?",
            (now_ms(),),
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
                conv_cols = self._common_columns("conversations")
                if conv_cols:
                    column_list = ", ".join(conv_cols)
                    self._conn.execute(
                        f"INSERT OR IGNORE INTO conversations({column_list}) "
                        f"SELECT {column_list} FROM legacy.conversations WHERE username=?",
                        (username,),
                    )
                ids = [r[0] for r in self._conn.execute(
                    "SELECT id FROM legacy.conversations WHERE username=?", (username,)
                )]
                for table in ("messages", "tool_calls", "approvals", "approval_rules"):
                    columns = self._common_columns(table)
                    if not columns:
                        continue
                    column_list = ", ".join(columns)
                    for conversation_id in ids:
                        self._conn.execute(
                            f"INSERT OR IGNORE INTO {table}({column_list}) "
                            f"SELECT {column_list} FROM legacy.{table} "
                            f"WHERE conversation_id=?",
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
    def create_conversation(self, username, title="", cwd=None, model=None,
                            effort=None, permission_mode=None,
                            context_path=None, client_target=None, client_dir=None):
        conv_id = uuid.uuid4().hex[:12]
        ts = now_ms()
        with self._lock:
            self._conn.execute(
                "INSERT INTO conversations(id, username, title, title_auto, created_at, "
                "updated_at, cwd, context_path, model, effort, permission_mode, client_target, "
                "client_dir) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (conv_id, username, title or "新对话", 1, ts, ts, cwd, context_path,
                 model, effort, permission_mode, client_target, client_dir),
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

    def list_interrupted_turns(self, max_age_ms=None):
        """返回进程中断时仍标记为运行中的会话（按更新时间升序）。"""
        sql = (
            "SELECT * FROM conversations "
            "WHERE active_turn_id IS NOT NULL AND active_turn_id != ''"
        )
        params = []
        if max_age_ms is not None and int(max_age_ms) > 0:
            sql += " AND updated_at >= ?"
            params.append(now_ms() - int(max_age_ms))
        sql += " ORDER BY updated_at ASC"
        with self._lock:
            rows = self._conn.execute(sql, params).fetchall()
        return [dict(r) for r in rows]

    def update_conversation(self, conversation_id, **fields):
        allowed = {
            "title", "title_auto", "archived", "cli_session_id", "cwd", "context_path",
            "model", "effort",
            "permission_mode", "plan_mode", "total_cost_usd", "total_tokens",
            "last_usage_json", "last_error",
            "resume_at", "resume_drops_turn",
            "client_target", "client_dir",
            "active_turn_id", "auto_resume_chain",
            "updated_at",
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
            for table in ("messages", "tool_calls", "approvals", "approval_rules",
                          "tool_grants", "turn_checkpoints", "background_tasks"):
                self._conn.execute(f"DELETE FROM {table} WHERE conversation_id=?", (conversation_id,))
            self._conn.execute("DELETE FROM conversations WHERE id=?", (conversation_id,))
            self._conn.commit()

    def count_messages(self, conversation_id):
        with self._lock:
            row = self._conn.execute(
                "SELECT COUNT(*) AS n FROM messages WHERE conversation_id=?",
                (conversation_id,),
            ).fetchone()
        return int(row["n"] or 0) if row else 0

    def prune_empty_conversations(self, retention_hours=24):
        """删除长期没有任何消息的会话（新建后从未发送过消息的草稿）。"""
        cutoff = now_ms() - int(max(0.0, float(retention_hours)) * 3600 * 1000)
        with self._lock:
            ids = [row["id"] for row in self._conn.execute(
                "SELECT c.id FROM conversations c WHERE c.updated_at < ? "
                "AND NOT EXISTS (SELECT 1 FROM messages m "
                "WHERE m.conversation_id = c.id)",
                (cutoff,),
            )]
        for conversation_id in ids:
            self.delete_conversation(conversation_id)
        return ids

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

    @staticmethod
    def _message_row(row):
        if row is None:
            return None
        item = dict(row)
        item["content"] = _loads(item.get("content"), {})
        item["complete"] = bool(item.get("complete"))
        return item

    def get_message(self, conversation_id, message_id):
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM messages WHERE conversation_id=? AND id=?",
                (conversation_id, message_id),
            ).fetchone()
        return self._message_row(row)

    def get_last_user_message(self, conversation_id):
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM messages WHERE conversation_id=? AND role='user' "
                "ORDER BY seq DESC LIMIT 1",
                (conversation_id,),
            ).fetchone()
        return self._message_row(row)

    # ---------- turn checkpoints ----------
    def save_turn_checkpoint(self, conversation_id, turn_id, cli_session_id, cwd, user_uuid):
        if not turn_id or not cli_session_id or not user_uuid:
            return
        with self._lock:
            self._conn.execute(
                "INSERT OR REPLACE INTO turn_checkpoints("
                "conversation_id, turn_id, cli_session_id, cwd, user_uuid, created_at"
                ") VALUES(?,?,?,?,?,?)",
                (conversation_id, turn_id, cli_session_id, cwd or "", user_uuid, now_ms()),
            )
            self._conn.commit()

    def get_turn_checkpoint(self, conversation_id, turn_id):
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM turn_checkpoints WHERE conversation_id=? AND turn_id=?",
                (conversation_id, turn_id),
            ).fetchone()
        return dict(row) if row else None

    def truncate_from_seq(self, conversation_id, seq):
        """删除 seq 及之后的消息/工具调用/审批/检查点，返回被丢弃的轮次。"""
        with self._lock:
            target = self._conn.execute(
                "SELECT created_at FROM messages WHERE conversation_id=? AND seq=?",
                (conversation_id, seq),
            ).fetchone()
            created_at = int(target["created_at"]) if target else now_ms()
            rows = self._conn.execute(
                "SELECT DISTINCT turn_id FROM messages WHERE conversation_id=? AND seq>=? "
                "AND turn_id IS NOT NULL",
                (conversation_id, seq),
            ).fetchall()
            turn_ids = [row["turn_id"] for row in rows if row["turn_id"]]
            cur = self._conn.execute(
                "DELETE FROM messages WHERE conversation_id=? AND seq>=?",
                (conversation_id, seq),
            )
            deleted_messages = cur.rowcount
            deleted_tools = 0
            if turn_ids:
                placeholders = ",".join("?" for _ in turn_ids)
                cur = self._conn.execute(
                    f"DELETE FROM tool_calls WHERE conversation_id=? AND turn_id IN ({placeholders})",
                    (conversation_id, *turn_ids),
                )
                deleted_tools = cur.rowcount
                self._conn.execute(
                    f"DELETE FROM turn_checkpoints WHERE conversation_id=? AND turn_id IN ({placeholders})",
                    (conversation_id, *turn_ids),
                )
                self._conn.execute(
                    f"DELETE FROM background_tasks WHERE conversation_id=? AND turn_id IN ({placeholders})",
                    (conversation_id, *turn_ids),
                )
            self._conn.execute(
                "DELETE FROM approvals WHERE conversation_id=? AND created_at>=?",
                (conversation_id, created_at),
            )
            self._conn.commit()
        self.touch_conversation(conversation_id)
        return {
            "turn_ids": turn_ids,
            "deleted_messages": deleted_messages,
            "deleted_tool_calls": deleted_tools,
        }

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

    # ---------- background tasks ----------
    _BG_TASK_FIELDS = (
        "turn_id", "tool_use_id", "description", "task_type", "status",
        "output_file", "summary", "usage_json", "last_tool_name",
        "finished_at",
    )

    @staticmethod
    def _background_task_row(row):
        if row is None:
            return None
        item = dict(row)
        item["usage"] = _loads(item.pop("usage_json", None), None)
        return item

    def upsert_background_task(self, conversation_id, task_id, **fields):
        task_id = str(task_id or "")
        if not task_id:
            raise ValueError("task_id 不能为空")
        ts = now_ms()
        allowed = {k: fields[k] for k in self._BG_TASK_FIELDS if k in fields}
        status = str(allowed.get("status") or "running")
        allowed["status"] = status
        if "usage_json" in allowed and not isinstance(allowed["usage_json"], str):
            allowed["usage_json"] = _dumps(allowed["usage_json"])
        if status in ("completed", "failed", "stopped", "killed", "interrupted"):
            allowed.setdefault("finished_at", ts)
        with self._lock:
            existing = self._conn.execute(
                "SELECT id FROM background_tasks WHERE conversation_id=? AND task_id=?",
                (conversation_id, task_id),
            ).fetchone()
            if existing is None:
                columns = ["conversation_id", "task_id", "started_at", "updated_at", *allowed.keys()]
                values = [conversation_id, task_id, ts, ts, *allowed.values()]
                placeholders = ",".join("?" for _ in columns)
                self._conn.execute(
                    f"INSERT INTO background_tasks({','.join(columns)}) VALUES({placeholders})",
                    values,
                )
            else:
                allowed["updated_at"] = ts
                assigns = ", ".join(f"{k}=?" for k in allowed)
                self._conn.execute(
                    f"UPDATE background_tasks SET {assigns} "
                    "WHERE conversation_id=? AND task_id=?",
                    (*allowed.values(), conversation_id, task_id),
                )
            self._conn.commit()
            row = self._conn.execute(
                "SELECT * FROM background_tasks WHERE conversation_id=? AND task_id=?",
                (conversation_id, task_id),
            ).fetchone()
        return self._background_task_row(row)

    def update_background_task(self, conversation_id, task_id, **fields):
        return self.upsert_background_task(conversation_id, task_id, **fields)

    def get_background_task(self, conversation_id, task_id):
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM background_tasks WHERE conversation_id=? AND task_id=?",
                (conversation_id, task_id),
            ).fetchone()
        return self._background_task_row(row)

    def list_background_tasks(self, conversation_id):
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM background_tasks WHERE conversation_id=? "
                "ORDER BY started_at ASC, id ASC",
                (conversation_id,),
            ).fetchall()
        return [self._background_task_row(row) for row in rows]

    def count_running_background_tasks(self, conversation_id):
        with self._lock:
            row = self._conn.execute(
                "SELECT COUNT(*) AS n FROM background_tasks WHERE conversation_id=? "
                "AND status IN ('running','pending','paused')",
                (conversation_id,),
            ).fetchone()
        return int(row["n"]) if row else 0

    @staticmethod
    def is_terminal_task_status(status):
        return str(status or "").lower() in (
            "completed", "failed", "stopped", "killed", "interrupted",
        )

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

    def resolve_approval(self, approval_id, status, decided_by=None, note=None,
                         decision=None, answers=None):
        with self._lock:
            self._conn.execute(
                "UPDATE approvals SET status=?, decided_at=?, decided_by=?, note=?, "
                "decision=?, answers_json=? WHERE id=?",
                (
                    status, now_ms(), decided_by, note, decision,
                    _dumps(answers) if answers is not None else None,
                    approval_id,
                ),
            )
            self._conn.commit()

    @staticmethod
    def _approval_row(row):
        item = dict(row)
        item["input"] = _loads(item.pop("input_json"), {})
        item["answers"] = _loads(item.pop("answers_json", None), {})
        return item

    def get_pending_approvals(self, conversation_id):
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM approvals WHERE conversation_id=? AND status='pending' ORDER BY created_at",
                (conversation_id,),
            ).fetchall()
        return [self._approval_row(row) for row in rows]

    def get_approvals(self, conversation_id):
        """已处理的审批（含问题答案/计划决定），供历史时间线只读回显。"""
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM approvals WHERE conversation_id=? AND status<>'pending' "
                "ORDER BY created_at, id",
                (conversation_id,),
            ).fetchall()
        return [self._approval_row(row) for row in rows]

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

    # ---------- session tool grants ----------
    def add_grant(self, conversation_id, tool_name, category, ttl_sec):
        now = now_ms()
        expires_at = now + int(ttl_sec) * 1000 if ttl_sec and int(ttl_sec) > 0 else None
        with self._lock:
            self._conn.execute(
                "DELETE FROM tool_grants WHERE conversation_id=? AND tool_name=? AND category=?",
                (conversation_id, tool_name, category),
            )
            self._conn.execute(
                "INSERT INTO tool_grants(conversation_id, tool_name, category, "
                "expires_at, created_at) VALUES(?,?,?,?,?)",
                (conversation_id, tool_name, category, expires_at, now),
            )
            self._conn.commit()

    def match_grant(self, conversation_id, tool_name, category):
        with self._lock:
            row = self._conn.execute(
                "SELECT expires_at FROM tool_grants WHERE conversation_id=? "
                "AND tool_name=? AND category=? ORDER BY id DESC LIMIT 1",
                (conversation_id, tool_name, category),
            ).fetchone()
        if row is None:
            return False
        expires_at = row["expires_at"]
        return expires_at is None or int(expires_at) > now_ms()

    def clear_grants(self, conversation_id=None):
        with self._lock:
            if conversation_id:
                self._conn.execute(
                    "DELETE FROM tool_grants WHERE conversation_id=?", (conversation_id,)
                )
            else:
                self._conn.execute("DELETE FROM tool_grants")
            self._conn.commit()

    # ---------- incidents ----------
    INCIDENT_LIST_COLUMNS = (
        "id, service, kind, severity, status, summary, analysis_status, "
        "occurrences, created_at, updated_at, recovered_at, notified_at, "
        "notify_error, decision, decided_at, decided_by"
    )

    @staticmethod
    def _incident_row(row):
        if row is None:
            return None
        data = dict(row)
        data["details"] = _loads(data.pop("details_json", None), {})
        data["analysis"] = _loads(data.pop("analysis_json", None), None)
        return data

    def create_incident(self, service, kind, details=None, log_excerpt="",
                        status="analyzing", summary="", analysis_status=None):
        incident_id = uuid.uuid4().hex[:12]
        ts = now_ms()
        with self._lock:
            self._conn.execute(
                "INSERT INTO incidents(id, service, kind, status, summary, details_json, "
                "log_excerpt, analysis_status, occurrences, created_at, updated_at) "
                "VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                (incident_id, service, kind, status, summary or "",
                 _dumps(details or {}), log_excerpt or "", analysis_status,
                 1, ts, ts),
            )
            self._conn.commit()
        return self.get_incident(incident_id)

    def get_incident(self, incident_id):
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM incidents WHERE id=?", (incident_id,)
            ).fetchone()
        return self._incident_row(row)

    def list_incidents(self, limit=50, status=None):
        sql = f"SELECT {self.INCIDENT_LIST_COLUMNS} FROM incidents"
        params = []
        if status == "open":
            sql += " WHERE status NOT IN ('resolved', 'ignored')"
        elif status and status != "all":
            sql += " WHERE status=?"
            params.append(status)
        sql += " ORDER BY created_at DESC LIMIT ?"
        params.append(max(1, min(int(limit or 50), 500)))
        with self._lock:
            rows = self._conn.execute(sql, tuple(params)).fetchall()
        return [dict(r) for r in rows]

    def find_open_incident(self, service, reopen_window_sec=900):
        cutoff = now_ms() - max(0, int(reopen_window_sec or 0)) * 1000
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM incidents WHERE service=? AND ("
                "status IN ('analyzing', 'awaiting_decision', 'resolving') "
                "OR (status='recovered' AND updated_at >= ?)"
                ") ORDER BY created_at DESC LIMIT 1",
                (service, cutoff),
            ).fetchone()
        return self._incident_row(row)

    def update_incident(self, incident_id, **fields):
        allowed = {
            "kind", "severity", "status", "summary", "log_excerpt",
            "analysis_status", "occurrences", "recovered_at", "notified_at",
            "notify_error", "decision", "decided_at", "decided_by",
            "decision_note", "updated_at",
        }
        updates = {}
        for key, value in fields.items():
            if key == "details":
                updates["details_json"] = _dumps(value or {})
            elif key == "analysis":
                updates["analysis_json"] = _dumps(value) if value is not None else None
            elif key in allowed:
                updates[key] = value
        if not updates:
            return
        updates.setdefault("updated_at", now_ms())
        columns = ", ".join(f"{key}=?" for key in updates)
        with self._lock:
            self._conn.execute(
                f"UPDATE incidents SET {columns} WHERE id=?",
                (*updates.values(), incident_id),
            )
            self._conn.commit()

    def begin_resolution(self, incident_id):
        with self._lock:
            cursor = self._conn.execute(
                "UPDATE incidents SET status='resolving', updated_at=? "
                "WHERE id=? AND status IN ('analyzing', 'awaiting_decision', 'recovered')",
                (now_ms(), incident_id),
            )
            self._conn.commit()
        return cursor.rowcount == 1

    def add_incident_event(self, incident_id, kind, detail=None):
        with self._lock:
            self._conn.execute(
                "INSERT INTO incident_events(incident_id, ts, kind, detail_json) "
                "VALUES(?,?,?,?)",
                (incident_id, now_ms(), kind, _dumps(detail or {})),
            )
            self._conn.commit()

    def last_notified_at(self, service):
        with self._lock:
            row = self._conn.execute(
                "SELECT MAX(notified_at) AS ts FROM incidents WHERE service=?",
                (service,),
            ).fetchone()
        return int(row["ts"] or 0) if row else 0

    def count_notified_since(self, since_ms):
        with self._lock:
            row = self._conn.execute(
                "SELECT COUNT(*) AS n FROM incidents WHERE notified_at IS NOT NULL "
                "AND notified_at >= ?",
                (int(since_ms),),
            ).fetchone()
        return int(row["n"] or 0) if row else 0

    def recover_interrupted_incidents(self):
        ts = now_ms()
        with self._lock:
            self._conn.execute(
                "UPDATE incidents SET status='awaiting_decision', "
                "analysis_status='interrupted', updated_at=? WHERE status='analyzing'",
                (ts,),
            )
            self._conn.execute(
                "UPDATE incidents SET status='awaiting_decision', updated_at=? "
                "WHERE status='resolving'",
                (ts,),
            )
            self._conn.commit()

    def prune_incidents(self, retention_days=90):
        cutoff = now_ms() - max(0, int(retention_days or 0)) * 86400 * 1000
        with self._lock:
            ids = [
                row["id"] for row in self._conn.execute(
                    "SELECT id FROM incidents WHERE "
                    "(status IN ('resolved', 'ignored', 'recovered') AND updated_at < ?)",
                    (cutoff,),
                )
            ]
            for incident_id in ids:
                self._conn.execute(
                    "DELETE FROM incident_events WHERE incident_id=?", (incident_id,)
                )
            self._conn.execute(
                "DELETE FROM incidents WHERE status IN ('resolved', 'ignored', 'recovered') "
                "AND updated_at < ?",
                (cutoff,),
            )
            self._conn.commit()
        return len(ids)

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
