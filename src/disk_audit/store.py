"""磁盘操作日志 SQLite 存储与后台批量写入。

请求线程只把事件放进内存队列；单独的后台线程用一条长连接批量写入
独立的 WAL 数据库，避免每次文件操作都同步落盘。
"""

from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
from collections import deque

import Resource

LEVELS = ("critical", "high", "medium", "low")
HIGH_PRIORITY_LEVELS = ("critical", "high")

SCHEMA = """
CREATE TABLE IF NOT EXISTS disk_ops(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    level TEXT NOT NULL,
    action TEXT NOT NULL,
    result TEXT NOT NULL DEFAULT 'ok',
    username TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT '',
    ip TEXT NOT NULL DEFAULT '',
    user_agent TEXT NOT NULL DEFAULT '',
    path TEXT NOT NULL DEFAULT '',
    real_path TEXT NOT NULL DEFAULT '',
    target_path TEXT NOT NULL DEFAULT '',
    is_dir INTEGER NOT NULL DEFAULT 0,
    size INTEGER,
    overwritten INTEGER NOT NULL DEFAULT 0,
    detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_disk_ops_ts ON disk_ops(ts, id);
CREATE INDEX IF NOT EXISTS idx_disk_ops_user_ts ON disk_ops(username, ts, id);
CREATE INDEX IF NOT EXISTS idx_disk_ops_action_ts ON disk_ops(action, ts, id);
CREATE INDEX IF NOT EXISTS idx_disk_ops_level_ts ON disk_ops(level, ts, id);
"""

COLUMNS = (
    "ts", "level", "action", "result", "username", "source", "ip", "user_agent",
    "path", "real_path", "target_path", "is_dir", "size", "overwritten", "detail",
)

_INSERT_SQL = (
    f"INSERT INTO disk_ops({', '.join(COLUMNS)}) "
    f"VALUES ({', '.join('?' for _ in COLUMNS)})"
)


def default_db_path() -> str:
    return os.path.join(Resource.get_executable_path(), "data", "audit", "disk_ops.db")


def _row_to_dict(row: sqlite3.Row) -> dict:
    data = dict(row)
    data["is_dir"] = bool(data.get("is_dir"))
    data["overwritten"] = bool(data.get("overwritten"))
    raw_detail = data.get("detail") or ""
    if raw_detail:
        try:
            data["detail"] = json.loads(raw_detail)
        except (TypeError, ValueError):
            data["detail"] = {"text": str(raw_detail)[:2000]}
    else:
        data["detail"] = {}
    return data


def _like_escape(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _row_values(row: dict) -> tuple:
    detail = row.get("detail")
    if not isinstance(detail, str):
        detail = json.dumps(detail or {}, ensure_ascii=False)
    return (
        int(row["ts"]),
        str(row.get("level") or "medium"),
        str(row.get("action") or ""),
        str(row.get("result") or "ok"),
        str(row.get("username") or ""),
        str(row.get("source") or ""),
        str(row.get("ip") or ""),
        str(row.get("user_agent") or ""),
        str(row.get("path") or ""),
        str(row.get("real_path") or ""),
        str(row.get("target_path") or ""),
        1 if row.get("is_dir") else 0,
        int(row["size"]) if row.get("size") is not None else None,
        1 if row.get("overwritten") else 0,
        detail,
    )


class DiskAuditStore:
    def __init__(self, path: str | None = None):
        self.path = path or default_db_path()
        self._schema_lock = threading.Lock()
        self._schema_ready = False

    # ---------- connections ----------
    def _connect(self, readonly: bool = False) -> sqlite3.Connection:
        if readonly:
            uri = "file:" + self.path.replace("\\", "/") + "?mode=ro"
            conn = sqlite3.connect(uri, uri=True, timeout=5)
            conn.execute("PRAGMA busy_timeout=5000")
        else:
            directory = os.path.dirname(self.path)
            if directory:
                os.makedirs(directory, exist_ok=True)
            conn = sqlite3.connect(self.path, timeout=10)
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=NORMAL")
            conn.execute("PRAGMA busy_timeout=10000")
            conn.execute("PRAGMA wal_autocheckpoint=1000")
        conn.row_factory = sqlite3.Row
        return conn

    def open_writer_connection(self) -> sqlite3.Connection:
        self.ensure_schema()
        return self._connect()

    def ensure_schema(self) -> None:
        if self._schema_ready:
            return
        with self._schema_lock:
            if self._schema_ready:
                return
            conn = self._connect()
            try:
                conn.executescript(SCHEMA)
                conn.commit()
            finally:
                conn.close()
            self._schema_ready = True

    # ---------- writes ----------
    def insert_batch(self, conn: sqlite3.Connection, rows: list[dict]) -> None:
        if not rows:
            return
        conn.executemany(_INSERT_SQL, [_row_values(row) for row in rows])
        conn.commit()

    def prune(self, retention_days: dict, now: float | None = None, chunk_size: int = 5000) -> int:
        now_ts = int(now if now is not None else time.time())
        deleted = 0
        conn = self.open_writer_connection()
        try:
            for level in LEVELS:
                try:
                    days = int((retention_days or {}).get(level) or 0)
                except (TypeError, ValueError):
                    continue
                if days <= 0:
                    continue
                cutoff = now_ts - days * 86400
                while True:
                    cur = conn.execute(
                        "DELETE FROM disk_ops WHERE id IN ("
                        "  SELECT id FROM disk_ops WHERE level = ? AND ts < ? LIMIT ?"
                        ")",
                        (level, cutoff, int(chunk_size)),
                    )
                    count = cur.rowcount or 0
                    conn.commit()
                    deleted += count
                    if count < chunk_size:
                        break
        finally:
            conn.close()
        return deleted

    # ---------- queries ----------
    @staticmethod
    def _build_where(filters: dict, cursor: tuple[int, int] | None = None) -> tuple[str, list]:
        clauses = ["ts >= ?", "ts <= ?"]
        params: list = [int(filters["from_ts"]), int(filters["to_ts"])]
        username = str(filters.get("username") or "").strip()
        if username:
            clauses.append("username = ?")
            params.append(username)
        level = str(filters.get("level") or "").strip()
        if level in LEVELS:
            clauses.append("level = ?")
            params.append(level)
        action = str(filters.get("action") or "").strip()
        if action:
            clauses.append("action = ?")
            params.append(action)
        result = str(filters.get("result") or "").strip()
        if result in ("ok", "failed"):
            clauses.append("result = ?")
            params.append(result)
        source = str(filters.get("source") or "").strip()
        if source:
            clauses.append("source = ?")
            params.append(source)
        keyword = str(filters.get("keyword") or "").strip()
        if keyword:
            pattern = f"%{_like_escape(keyword[:200])}%"
            clauses.append(
                "(path LIKE ? ESCAPE '\\' OR target_path LIKE ? ESCAPE '\\' "
                "OR real_path LIKE ? ESCAPE '\\')"
            )
            params.extend([pattern, pattern, pattern])
        if cursor is not None:
            cursor_ts, cursor_id = cursor
            clauses.append("(ts < ? OR (ts = ? AND id < ?))")
            params.extend([int(cursor_ts), int(cursor_ts), int(cursor_id)])
        return " AND ".join(clauses), params

    @staticmethod
    def parse_cursor(value: str | None) -> tuple[int, int] | None:
        if not value:
            return None
        try:
            raw_ts, raw_id = str(value).split(":", 1)
            return int(raw_ts), int(raw_id)
        except (TypeError, ValueError):
            return None

    def query(self, filters: dict, limit: int = 50, cursor: str | None = None) -> dict:
        limit = max(1, min(int(limit or 50), 200))
        self.ensure_schema()
        parsed_cursor = self.parse_cursor(cursor)
        where, params = self._build_where(filters, parsed_cursor)
        sql = (
            f"SELECT * FROM disk_ops WHERE {where} "
            "ORDER BY ts DESC, id DESC LIMIT ?"
        )
        conn = self._connect(readonly=True)
        try:
            rows = conn.execute(sql, [*params, limit + 1]).fetchall()
        finally:
            conn.close()
        has_more = len(rows) > limit
        items = [_row_to_dict(row) for row in rows[:limit]]
        next_cursor = None
        if has_more and items:
            last = items[-1]
            next_cursor = f"{last['ts']}:{last['id']}"
        return {"items": items, "next_cursor": next_cursor, "has_more": has_more}

    def iter_export(self, filters: dict, batch_size: int = 500):
        self.ensure_schema()
        where, params = self._build_where(filters)
        sql = f"SELECT * FROM disk_ops WHERE {where} ORDER BY ts DESC, id DESC"
        conn = self._connect(readonly=True)
        try:
            cursor = conn.execute(sql, params)
            while True:
                rows = cursor.fetchmany(max(1, int(batch_size)))
                if not rows:
                    break
                for row in rows:
                    yield _row_to_dict(row)
        finally:
            conn.close()


class AuditWriter:
    """内存有界双优先级队列 + 后台批量写入线程。"""

    BATCH_SIZE = 200
    FLUSH_INTERVAL = 1.0
    MAX_HIGH = 10000
    MAX_LOW = 5000
    PRUNE_INTERVAL = 24 * 3600

    def __init__(self, store: DiskAuditStore, retention_provider=None):
        self.store = store
        self._retention_provider = retention_provider
        self._cv = threading.Condition()
        self._high: deque[dict] = deque()
        self._low: deque[dict] = deque()
        self._thread: threading.Thread | None = None
        self._stop = False
        self._flush_now = False
        self._inflight = 0
        self._last_prune = 0.0
        self.dropped_low = 0
        self.dropped_high = 0

    # ---------- public ----------
    def start(self) -> None:
        with self._cv:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stop = False
            self._flush_now = False
            self._thread = threading.Thread(
                target=self._run, name="disk-audit-writer", daemon=True
            )
            self._thread.start()

    def put(self, row: dict) -> bool:
        """永不阻塞；队列满时提示/普通级别直接丢弃，重点/高危保留。"""
        level = str(row.get("level") or "medium")
        with self._cv:
            if level in HIGH_PRIORITY_LEVELS:
                if len(self._high) >= self.MAX_HIGH:
                    self._high.popleft()
                    self.dropped_high += 1
                self._high.append(row)
            else:
                if len(self._low) >= self.MAX_LOW:
                    self.dropped_low += 1
                    return False
                self._low.append(row)
            pending = len(self._high) + len(self._low)
            if level == "critical" or pending >= self.BATCH_SIZE:
                self._flush_now = True
                self._cv.notify_all()
            return True

    def pending(self) -> int:
        with self._cv:
            return len(self._high) + len(self._low) + self._inflight

    def flush(self, timeout: float = 5.0) -> bool:
        deadline = time.time() + max(0.0, timeout)
        with self._cv:
            if self._thread is None or not self._thread.is_alive():
                return not self._high and not self._low
            self._flush_now = True
            self._cv.notify_all()
            while self._high or self._low or self._inflight > 0:
                remaining = deadline - time.time()
                if remaining <= 0:
                    return False
                self._cv.wait(min(0.05, remaining))
            return True

    def stop(self, timeout: float = 5.0) -> None:
        with self._cv:
            thread = self._thread
            self._stop = True
            self._cv.notify_all()
        if thread is not None and thread.is_alive():
            thread.join(timeout)
        with self._cv:
            self._thread = None

    # ---------- internals ----------
    def _take_batch(self) -> tuple[list[dict], bool]:
        with self._cv:
            while (
                not self._stop
                and not self._flush_now
                and len(self._high) + len(self._low) < self.BATCH_SIZE
            ):
                if not self._high and not self._low:
                    self._cv.wait(self.FLUSH_INTERVAL)
                    break
                # 已有事件但不足一批：等一个刷新窗口，攒批后一起写。
                self._cv.wait(self.FLUSH_INTERVAL)
                break
            if self._stop and not self._high and not self._low:
                return [], True
            batch: list[dict] = []
            while len(batch) < self.BATCH_SIZE and (self._high or self._low):
                if self._high:
                    batch.append(self._high.popleft())
                else:
                    batch.append(self._low.popleft())
            remaining = len(self._high) + len(self._low)
            self._flush_now = remaining >= self.BATCH_SIZE
            if batch:
                self._inflight += 1
            done = self._stop and remaining == 0 and not batch
            return batch, done

    def _write_with_retry(self, conn, batch: list[dict]):
        for attempt in range(3):
            try:
                if conn is None:
                    conn = self.store.open_writer_connection()
                self.store.insert_batch(conn, batch)
                return conn
            except sqlite3.Error as exc:
                try:
                    if conn is not None:
                        conn.close()
                except Exception:  # noqa: BLE001
                    pass
                conn = None
                if attempt >= 2:
                    print(f"[disk-audit] 写入 {len(batch)} 条日志失败: {exc}")
                    return None
                time.sleep(0.3 * (attempt + 1))
        return conn

    def _prune_if_due(self, force: bool = False) -> None:
        provider = self._retention_provider
        if provider is None:
            return
        now = time.time()
        if not force and now - self._last_prune < self.PRUNE_INTERVAL:
            return
        self._last_prune = now
        try:
            retention = provider()
        except Exception:  # noqa: BLE001
            return
        if not isinstance(retention, dict):
            return
        try:
            self.store.prune(retention, now=now)
        except Exception as exc:  # noqa: BLE001
            print(f"[disk-audit] 清理过期日志失败: {exc}")

    def _run(self) -> None:
        conn = None
        try:
            conn = self.store.open_writer_connection()
        except Exception as exc:  # noqa: BLE001
            print(f"[disk-audit] 初始化数据库失败: {exc}")
        self._prune_if_due(force=True)
        try:
            while True:
                batch, done = self._take_batch()
                if batch:
                    try:
                        if conn is None:
                            conn = self.store.open_writer_connection()
                        new_conn = self._write_with_retry(conn, batch)
                        conn = new_conn
                    finally:
                        with self._cv:
                            self._inflight = max(0, self._inflight - 1)
                            self._cv.notify_all()
                self._prune_if_due()
                if done:
                    break
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:  # noqa: BLE001
                    pass
            with self._cv:
                self._thread = None
                self._cv.notify_all()
