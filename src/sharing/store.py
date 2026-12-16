"""分享记录的 SQLite 存储。"""

from __future__ import annotations

import os
import sqlite3
import threading
import time

_LOCK = threading.RLock()
_INITIALIZED = False


def _project_root() -> str:
    return os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def database_path() -> str:
    override = str(os.environ.get("DRAGON_SHARE_DB") or "").strip()
    if override:
        return override
    return os.path.join(_project_root(), "data", "shares.db")


def _connect() -> sqlite3.Connection:
    path = database_path()
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    conn = sqlite3.connect(path, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 10000")
    return conn


def init_db() -> None:
    global _INITIALIZED
    with _LOCK:
        if _INITIALIZED:
            return
        with _connect() as conn:
            conn.execute("PRAGMA journal_mode = WAL")
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS shares (
                    id TEXT PRIMARY KEY,
                    owner TEXT NOT NULL,
                    root_path TEXT NOT NULL,
                    root_host TEXT NOT NULL DEFAULT '',
                    kind TEXT NOT NULL,
                    title TEXT NOT NULL DEFAULT '',
                    allow_preview INTEGER NOT NULL DEFAULT 1,
                    allow_download INTEGER NOT NULL DEFAULT 1,
                    allow_bundle INTEGER NOT NULL DEFAULT 0,
                    view_mode TEXT NOT NULL DEFAULT 'list',
                    expires_at INTEGER,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    link_id TEXT NOT NULL UNIQUE,
                    link_version INTEGER NOT NULL DEFAULT 1,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    visits INTEGER NOT NULL DEFAULT 0,
                    downloads INTEGER NOT NULL DEFAULT 0,
                    last_access_at INTEGER
                )
                """
            )
            columns = {row[1] for row in conn.execute("PRAGMA table_info(shares)")}
            if "view_mode" not in columns:
                conn.execute("ALTER TABLE shares ADD COLUMN view_mode TEXT NOT NULL DEFAULT 'list'")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_shares_owner ON shares(owner)")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_shares_link ON shares(link_id)")
        _INITIALIZED = True


def reset_for_tests() -> None:
    global _INITIALIZED
    with _LOCK:
        _INITIALIZED = False


def _row(row: sqlite3.Row | None) -> dict | None:
    if row is None:
        return None
    record = dict(row)
    for key in ("allow_preview", "allow_download", "allow_bundle", "enabled"):
        record[key] = bool(record.get(key))
    return record


def create_share(record: dict) -> dict:
    init_db()
    now = int(record.get("created_at") or time.time())
    with _LOCK, _connect() as conn:
        conn.execute(
            """
            INSERT INTO shares (
                id, owner, root_path, root_host, kind, title,
                allow_preview, allow_download, allow_bundle, view_mode,
                expires_at, enabled, link_id, link_version,
                created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
            """,
            (
                record["id"],
                record["owner"],
                record["root_path"],
                record.get("root_host") or "",
                record["kind"],
                record.get("title") or "",
                int(bool(record.get("allow_preview", True))),
                int(bool(record.get("allow_download", True))),
                int(bool(record.get("allow_bundle", False))),
                str(record.get("view_mode") or "list"),
                record.get("expires_at"),
                record["link_id"],
                int(record.get("link_version") or 1),
                now,
                now,
            ),
        )
        row = conn.execute("SELECT * FROM shares WHERE id = ?", (record["id"],)).fetchone()
        return _row(row)  # type: ignore[return-value]


def get_share(share_id: str) -> dict | None:
    init_db()
    with _connect() as conn:
        row = conn.execute("SELECT * FROM shares WHERE id = ?", (share_id,)).fetchone()
        return _row(row)


def get_by_link_id(link_id: str) -> dict | None:
    init_db()
    with _connect() as conn:
        row = conn.execute("SELECT * FROM shares WHERE link_id = ?", (link_id,)).fetchone()
        return _row(row)


def list_by_owner(owner: str) -> list[dict]:
    init_db()
    with _connect() as conn:
        rows = conn.execute(
            "SELECT * FROM shares WHERE owner = ? ORDER BY created_at DESC, id DESC",
            (owner,),
        ).fetchall()
        return [_row(row) for row in rows]  # type: ignore[misc]


def update_share(share_id: str, owner: str, fields: dict) -> dict | None:
    init_db()
    allowed = {
        "title",
        "allow_preview",
        "allow_download",
        "allow_bundle",
        "view_mode",
        "expires_at",
        "enabled",
    }
    updates: list[str] = []
    values: list[object] = []
    for key, value in fields.items():
        if key not in allowed:
            continue
        if key in ("allow_preview", "allow_download", "allow_bundle", "enabled"):
            value = int(bool(value))
        updates.append(f"{key} = ?")
        values.append(value)
    if not updates:
        return get_share(share_id)
    updates.append("updated_at = ?")
    values.append(int(time.time()))
    values.extend([share_id, owner])
    with _LOCK, _connect() as conn:
        cur = conn.execute(
            f"UPDATE shares SET {', '.join(updates)} WHERE id = ? AND owner = ?",
            values,
        )
        if cur.rowcount == 0:
            return None
        row = conn.execute("SELECT * FROM shares WHERE id = ?", (share_id,)).fetchone()
        return _row(row)


def rotate_link(share_id: str, owner: str) -> dict | None:
    init_db()
    with _LOCK, _connect() as conn:
        cur = conn.execute(
            """
            UPDATE shares
               SET link_version = link_version + 1, updated_at = ?
             WHERE id = ? AND owner = ?
            """,
            (int(time.time()), share_id, owner),
        )
        if cur.rowcount == 0:
            return None
        row = conn.execute("SELECT * FROM shares WHERE id = ?", (share_id,)).fetchone()
        return _row(row)


def delete_share(share_id: str, owner: str) -> bool:
    init_db()
    with _LOCK, _connect() as conn:
        cur = conn.execute("DELETE FROM shares WHERE id = ? AND owner = ?", (share_id, owner))
        return cur.rowcount > 0


def purge_owner(owner: str) -> int:
    init_db()
    with _LOCK, _connect() as conn:
        cur = conn.execute("DELETE FROM shares WHERE owner = ?", (owner,))
        return int(cur.rowcount or 0)


def record_visit(share_id: str) -> None:
    init_db()
    now = int(time.time())
    with _LOCK, _connect() as conn:
        conn.execute(
            """
            UPDATE shares
               SET visits = visits + 1, last_access_at = ?
             WHERE id = ?
            """,
            (now, share_id),
        )


def record_download(share_id: str) -> None:
    init_db()
    now = int(time.time())
    with _LOCK, _connect() as conn:
        conn.execute(
            """
            UPDATE shares
               SET downloads = downloads + 1, last_access_at = ?
             WHERE id = ?
            """,
            (now, share_id),
        )


def touch_access(share_id: str) -> None:
    init_db()
    with _LOCK, _connect() as conn:
        conn.execute(
            "UPDATE shares SET last_access_at = ? WHERE id = ?",
            (int(time.time()), share_id),
        )
