"""设备互联数据的 SQLite 存储。"""

from __future__ import annotations

import hashlib
import os
import re
import secrets
import sqlite3
import threading
import time

_LOCK = threading.RLock()
_INITIALIZED = False

MAX_DEVICES_PER_USER = 32
MAX_SHARES_PER_DEVICE = 32
MAX_NAME_LENGTH = 80
MAX_PATH_LENGTH = 1024
PLATFORMS = {"desktop", "android", "web", "other"}
# 客户端拿不到设备名时使用的占位名称：离线且无共享/授权的重复占位设备可自动清理。
PLACEHOLDER_DEVICE_NAMES = {"我的电脑", "我的手机", "浏览器", "设备"}
ACCESS_LEVELS = {"readonly", "readwrite"}
_WIN_ABS_RE = re.compile(r"^[A-Za-z]:[\\/]")
_UNC_RE = re.compile(r"^\\\\[^\\]+\\[^\\]+")


class P2PError(ValueError):
    """参数/权限错误，API 层转成 HTTP 错误。"""

    def __init__(self, message: str, status_code: int = 400):
        super().__init__(message)
        self.status_code = status_code


def _project_root() -> str:
    return os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def database_path() -> str:
    override = str(os.environ.get("DRAGON_P2P_DB") or "").strip()
    if override:
        return override
    return os.path.join(_project_root(), "data", "p2p.db")


def _connect() -> sqlite3.Connection:
    path = database_path()
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    conn = sqlite3.connect(path, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 10000")
    return conn


def reset_for_tests() -> None:
    global _INITIALIZED
    with _LOCK:
        _INITIALIZED = False


def init_db() -> None:
    global _INITIALIZED
    with _LOCK:
        if _INITIALIZED:
            return
        with _connect() as conn:
            conn.execute("PRAGMA journal_mode = WAL")
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS devices (
                    id TEXT PRIMARY KEY,
                    username TEXT NOT NULL,
                    name TEXT NOT NULL,
                    platform TEXT NOT NULL DEFAULT 'other',
                    token_hash TEXT NOT NULL,
                    allow_remote INTEGER NOT NULL DEFAULT 1,
                    created_at REAL NOT NULL,
                    last_seen REAL NOT NULL DEFAULT 0
                );
                CREATE INDEX IF NOT EXISTS idx_p2p_devices_user ON devices(username);

                CREATE TABLE IF NOT EXISTS shares (
                    id TEXT PRIMARY KEY,
                    device_id TEXT NOT NULL,
                    label TEXT NOT NULL,
                    path TEXT NOT NULL,
                    access TEXT NOT NULL DEFAULT 'readwrite',
                    created_at REAL NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_p2p_shares_device ON shares(device_id);

                CREATE TABLE IF NOT EXISTS grants (
                    id TEXT PRIMARY KEY,
                    device_id TEXT NOT NULL,
                    grantee TEXT NOT NULL,
                    share_id TEXT NOT NULL,
                    prefix TEXT NOT NULL DEFAULT '',
                    access TEXT NOT NULL DEFAULT 'readonly',
                    created_by TEXT NOT NULL,
                    created_at REAL NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_p2p_grants_device ON grants(device_id);
                CREATE INDEX IF NOT EXISTS idx_p2p_grants_grantee ON grants(grantee);

                CREATE TABLE IF NOT EXISTS audit (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ts REAL NOT NULL,
                    device_id TEXT NOT NULL,
                    share_id TEXT NOT NULL DEFAULT '',
                    actor_username TEXT NOT NULL DEFAULT '',
                    actor_device TEXT NOT NULL DEFAULT '',
                    action TEXT NOT NULL,
                    path TEXT NOT NULL DEFAULT '',
                    result TEXT NOT NULL DEFAULT 'ok'
                );
                CREATE INDEX IF NOT EXISTS idx_p2p_audit_device ON audit(device_id, ts);
                """
            )
            # 旧库迁移：共享目录增加默认访问权限（只读/读写）。
            share_columns = {
                row["name"] for row in conn.execute("PRAGMA table_info(shares)").fetchall()
            }
            if "access" not in share_columns:
                conn.execute(
                    "ALTER TABLE shares ADD COLUMN access TEXT NOT NULL DEFAULT 'readwrite'"
                )
        _INITIALIZED = True


def _hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _new_id(prefix: str) -> str:
    return f"{prefix}_{secrets.token_hex(8)}"


def _row_device(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "username": row["username"],
        "name": row["name"],
        "platform": row["platform"],
        "allow_remote": bool(row["allow_remote"]),
        "created_at": row["created_at"],
        "last_seen": row["last_seen"],
    }


def _row_share(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "device_id": row["device_id"],
        "label": row["label"],
        "path": row["path"],
        "access": row["access"] if "access" in row.keys() else "readwrite",
        "created_at": row["created_at"],
    }


def _row_grant(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "device_id": row["device_id"],
        "grantee": row["grantee"],
        "share_id": row["share_id"],
        "prefix": row["prefix"],
        "access": row["access"],
        "created_by": row["created_by"],
        "created_at": row["created_at"],
    }


# ---------------- 校验 ----------------


def validate_device_name(name) -> str:
    value = str(name or "").strip()
    if not value:
        raise P2PError("设备名称不能为空")
    if len(value) > MAX_NAME_LENGTH or any(ord(ch) < 32 for ch in value):
        raise P2PError("设备名称过长或包含非法字符")
    return value


def validate_platform(platform) -> str:
    value = str(platform or "other").strip().lower()
    return value if value in PLATFORMS else "other"


def normalize_share_path(path) -> str:
    value = str(path or "").strip()
    if not value or len(value) > MAX_PATH_LENGTH or "\x00" in value:
        raise P2PError("共享目录路径无效")
    if not (_WIN_ABS_RE.match(value) or _UNC_RE.match(value) or value.startswith("/")):
        raise P2PError("共享目录必须是绝对路径")
    # 去掉末尾多余的分隔符（盘符根 C:\ 与 / 除外）。
    if _WIN_ABS_RE.match(value):
        if len(value) > 3:
            value = value.rstrip("\\/")
    elif value.startswith("/") and len(value) > 1:
        value = value.rstrip("/")
    return value


def validate_share_label(label, path: str) -> str:
    value = str(label or "").strip()
    if not value:
        normalized = path.replace("\\", "/").rstrip("/")
        value = normalized.split("/")[-1] or normalized or path
    if len(value) > MAX_NAME_LENGTH or any(ord(ch) < 32 for ch in value):
        raise P2PError("共享目录名称无效")
    return value


def normalize_prefix(prefix) -> str:
    raw = str(prefix or "").replace("\\", "/").strip()
    if "\x00" in raw:
        raise P2PError("目录前缀无效")
    parts = []
    for part in raw.split("/"):
        if part in ("", "."):
            continue
        if part == "..":
            raise P2PError("目录前缀不能包含 ..")
        parts.append(part)
    result = "/".join(parts)
    if len(result) > MAX_PATH_LENGTH:
        raise P2PError("目录前缀过长")
    return result


def validate_access(access) -> str:
    value = str(access or "readonly").strip().lower()
    if value not in ACCESS_LEVELS:
        raise P2PError("访问权限只能是 readonly 或 readwrite")
    return value


# ---------------- 设备 ----------------


def register_device(
    username: str,
    name: str,
    platform: str,
    device_id: str | None = None,
) -> dict:
    """注册设备或轮换已有设备令牌，返回设备信息与一次性明文 token。"""
    init_db()
    clean_name = validate_device_name(name)
    clean_platform = validate_platform(platform)
    token = secrets.token_urlsafe(32)
    token_hash = _hash_token(token)
    now = time.time()
    with _LOCK, _connect() as conn:
        if device_id:
            existing = conn.execute("SELECT * FROM devices WHERE id = ?", (device_id,)).fetchone()
            if existing is None:
                # 明确告知客户端该设备已被解绑/不存在，由客户端决定是否重新注册；
                # 不能静默新建，否则并发/重试注册会产生重复设备。
                raise P2PError("设备不存在或已解绑，请重新注册", 404)
            if existing["username"] != username:
                raise P2PError("设备标识已被其他账号占用", 409)
            conn.execute(
                "UPDATE devices SET name = ?, platform = ?, token_hash = ?, last_seen = ? WHERE id = ?",
                (clean_name, clean_platform, token_hash, now, device_id),
            )
            row = conn.execute("SELECT * FROM devices WHERE id = ?", (device_id,)).fetchone()
            return {"device": _row_device(row), "token": token}
        count = conn.execute(
            "SELECT COUNT(*) AS n FROM devices WHERE username = ?", (username,)
        ).fetchone()["n"]
        if count >= MAX_DEVICES_PER_USER:
            raise P2PError("设备数量已达上限，请先解绑不用的设备", 409)
        new_id = _new_id("dev")
        conn.execute(
            "INSERT INTO devices(id, username, name, platform, token_hash, allow_remote, created_at, last_seen)"
            " VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
            (new_id, username, clean_name, clean_platform, token_hash, now, now),
        )
        row = conn.execute("SELECT * FROM devices WHERE id = ?", (new_id,)).fetchone()
        return {"device": _row_device(row), "token": token}


def authenticate_device(device_id: str, token: str) -> dict | None:
    init_db()
    if not device_id or not token:
        return None
    with _connect() as conn:
        row = conn.execute("SELECT * FROM devices WHERE id = ?", (device_id,)).fetchone()
        if row is None:
            return None
        expected = row["token_hash"]
        if not secrets.compare_digest(expected, _hash_token(str(token))):
            return None
        return _row_device(row)


def touch_device(device_id: str) -> None:
    init_db()
    with _connect() as conn:
        conn.execute("UPDATE devices SET last_seen = ? WHERE id = ?", (time.time(), device_id))


def get_device(device_id: str) -> dict | None:
    init_db()
    with _connect() as conn:
        row = conn.execute("SELECT * FROM devices WHERE id = ?", (device_id,)).fetchone()
        return _row_device(row) if row else None


def list_own_devices(username: str) -> list[dict]:
    init_db()
    with _connect() as conn:
        rows = conn.execute(
            "SELECT * FROM devices WHERE username = ? ORDER BY created_at ASC", (username,)
        ).fetchall()
        result = []
        for row in rows:
            device = _row_device(row)
            device["shares"] = [
                _row_share(item)
                for item in conn.execute(
                    "SELECT * FROM shares WHERE device_id = ? ORDER BY created_at ASC",
                    (row["id"],),
                ).fetchall()
            ]
            result.append(device)
        return result


def update_device(device_id: str, username: str, patch: dict) -> dict:
    init_db()
    with _LOCK, _connect() as conn:
        row = conn.execute("SELECT * FROM devices WHERE id = ?", (device_id,)).fetchone()
        if row is None or row["username"] != username:
            raise P2PError("设备不存在", 404)
        updates = {}
        if "name" in patch:
            updates["name"] = validate_device_name(patch.get("name"))
        if "allow_remote" in patch:
            updates["allow_remote"] = 1 if patch.get("allow_remote") else 0
        if updates:
            assignments = ", ".join(f"{key} = ?" for key in updates)
            conn.execute(
                f"UPDATE devices SET {assignments} WHERE id = ?",
                (*updates.values(), device_id),
            )
        row = conn.execute("SELECT * FROM devices WHERE id = ?", (device_id,)).fetchone()
        return _row_device(row)


def delete_device(device_id: str, username: str) -> bool:
    init_db()
    with _LOCK, _connect() as conn:
        row = conn.execute("SELECT * FROM devices WHERE id = ?", (device_id,)).fetchone()
        if row is None or row["username"] != username:
            raise P2PError("设备不存在", 404)
        conn.execute("DELETE FROM shares WHERE device_id = ?", (device_id,))
        conn.execute("DELETE FROM grants WHERE device_id = ?", (device_id,))
        conn.execute("DELETE FROM devices WHERE id = ?", (device_id,))
        return True


def prune_placeholder_devices(username: str, online_ids=None) -> list[str]:
    """清理离线的重复占位设备（默认名、无共享/授权）。

    每个（平台 + 占位名）保留最近使用的一条，在线设备与非占位名设备不受影响。
    """
    init_db()
    online = {str(item) for item in (online_ids or set())}
    removed: list[str] = []
    with _LOCK, _connect() as conn:
        rows = conn.execute(
            "SELECT * FROM devices WHERE username = ? "
            "ORDER BY last_seen DESC, created_at DESC",
            (username,),
        ).fetchall()
        kept: set[tuple[str, str]] = set()
        for row in rows:
            device_id = row["id"]
            if row["name"] not in PLACEHOLDER_DEVICE_NAMES or device_id in online:
                continue
            has_share = conn.execute(
                "SELECT 1 FROM shares WHERE device_id = ? LIMIT 1", (device_id,)
            ).fetchone()
            has_grant = conn.execute(
                "SELECT 1 FROM grants WHERE device_id = ? LIMIT 1", (device_id,)
            ).fetchone()
            if has_share or has_grant:
                continue
            key = (row["platform"], row["name"])
            if key not in kept:
                kept.add(key)
                continue
            conn.execute("DELETE FROM shares WHERE device_id = ?", (device_id,))
            conn.execute("DELETE FROM grants WHERE device_id = ?", (device_id,))
            conn.execute("DELETE FROM devices WHERE id = ?", (device_id,))
            removed.append(device_id)
        conn.commit()
    return removed


# ---------------- 共享目录 ----------------


def get_shares(device_id: str) -> list[dict]:
    init_db()
    with _connect() as conn:
        rows = conn.execute(
            "SELECT * FROM shares WHERE device_id = ? ORDER BY created_at ASC", (device_id,)
        ).fetchall()
        return [_row_share(row) for row in rows]


def set_shares(device_id: str, username: str, shares: list) -> list[dict]:
    init_db()
    if not isinstance(shares, list):
        raise P2PError("shares 必须是数组")
    if len(shares) > MAX_SHARES_PER_DEVICE:
        raise P2PError(f"共享目录最多 {MAX_SHARES_PER_DEVICE} 个")
    normalized = []
    seen_paths = set()
    for item in shares:
        if not isinstance(item, dict):
            raise P2PError("共享目录项格式错误")
        path = normalize_share_path(item.get("path"))
        key = os.path.normcase(path)
        if key in seen_paths:
            raise P2PError("存在重复的共享目录")
        seen_paths.add(key)
        label = validate_share_label(item.get("label"), path)
        raw_access = item.get("access")
        share_access = (
            "readwrite" if raw_access in (None, "") else validate_access(raw_access)
        )
        normalized.append(
            {
                "id": str(item.get("id") or ""),
                "label": label,
                "path": path,
                "access": share_access,
            }
        )
    now = time.time()
    with _LOCK, _connect() as conn:
        row = conn.execute("SELECT * FROM devices WHERE id = ?", (device_id,)).fetchone()
        if row is None or row["username"] != username:
            raise P2PError("设备不存在", 404)
        existing = conn.execute(
            "SELECT * FROM shares WHERE device_id = ?", (device_id,)
        ).fetchall()
        by_path = {os.path.normcase(item["path"]): item["id"] for item in existing}
        kept_ids = set()
        for item in normalized:
            key = os.path.normcase(item["path"])
            share_id = by_path.get(key) or _new_id("shr")
            kept_ids.add(share_id)
            if by_path.get(key):
                conn.execute(
                    "UPDATE shares SET label = ?, path = ?, access = ? WHERE id = ?",
                    (item["label"], item["path"], item["access"], share_id),
                )
            else:
                conn.execute(
                    "INSERT INTO shares(id, device_id, label, path, access, created_at)"
                    " VALUES (?, ?, ?, ?, ?, ?)",
                    (share_id, device_id, item["label"], item["path"], item["access"], now),
                )
        for item in existing:
            if item["id"] not in kept_ids:
                conn.execute("DELETE FROM shares WHERE id = ?", (item["id"],))
                conn.execute("DELETE FROM grants WHERE share_id = ?", (item["id"],))
        rows = conn.execute(
            "SELECT * FROM shares WHERE device_id = ? ORDER BY created_at ASC", (device_id,)
        ).fetchall()
        return [_row_share(item) for item in rows]


# ---------------- 跨用户授权 ----------------


def create_grant(
    device_id: str,
    owner: str,
    grantee: str,
    share_id: str,
    prefix,
    access,
) -> dict:
    init_db()
    grantee_name = str(grantee or "").strip()
    if not grantee_name or grantee_name == owner:
        raise P2PError("授权用户无效（不能授权给自己）")
    clean_prefix = normalize_prefix(prefix)
    clean_access = validate_access(access)
    with _LOCK, _connect() as conn:
        device = conn.execute("SELECT * FROM devices WHERE id = ?", (device_id,)).fetchone()
        if device is None or device["username"] != owner:
            raise P2PError("设备不存在", 404)
        share = conn.execute("SELECT * FROM shares WHERE id = ?", (share_id,)).fetchone()
        if share is None or share["device_id"] != device_id:
            raise P2PError("共享目录不存在", 404)
        if clean_access == "readwrite" and share["access"] != "readwrite":
            raise P2PError("共享目录当前为只读，授权权限不能超过共享目录权限")
        duplicate = conn.execute(
            "SELECT id FROM grants WHERE device_id = ? AND grantee = ? AND share_id = ? AND prefix = ?",
            (device_id, grantee_name, share_id, clean_prefix),
        ).fetchone()
        if duplicate is not None:
            conn.execute(
                "UPDATE grants SET access = ?, created_by = ? WHERE id = ?",
                (clean_access, owner, duplicate["id"]),
            )
            row = conn.execute("SELECT * FROM grants WHERE id = ?", (duplicate["id"],)).fetchone()
            return _row_grant(row)
        grant_id = _new_id("grt")
        conn.execute(
            "INSERT INTO grants(id, device_id, grantee, share_id, prefix, access, created_by, created_at)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (grant_id, device_id, grantee_name, share_id, clean_prefix, clean_access, owner, time.time()),
        )
        row = conn.execute("SELECT * FROM grants WHERE id = ?", (grant_id,)).fetchone()
        return _row_grant(row)


def list_grants(device_id: str, owner: str) -> list[dict]:
    init_db()
    with _connect() as conn:
        device = conn.execute("SELECT * FROM devices WHERE id = ?", (device_id,)).fetchone()
        if device is None or device["username"] != owner:
            raise P2PError("设备不存在", 404)
        rows = conn.execute(
            "SELECT * FROM grants WHERE device_id = ? ORDER BY created_at ASC", (device_id,)
        ).fetchall()
        return [_row_grant(row) for row in rows]


def delete_grant(grant_id: str, owner: str) -> bool:
    init_db()
    with _LOCK, _connect() as conn:
        row = conn.execute(
            "SELECT g.id, d.username FROM grants g JOIN devices d ON d.id = g.device_id WHERE g.id = ?",
            (grant_id,),
        ).fetchone()
        if row is None or row["username"] != owner:
            raise P2PError("授权不存在", 404)
        conn.execute("DELETE FROM grants WHERE id = ?", (grant_id,))
        return True


# ---------------- 访问关系 ----------------


def peer_access(target_device_id: str, peer_device_id: str) -> dict:
    """peer 设备作为访问方，可以访问 target 设备上的哪些内容。

    返回 {"target": device|None, "peer": device|None, "access": [access...]}，
    access 项的 id 是访问入口标识：同账号直接用自己的 share_id，跨用户用 grant id。
    """
    init_db()
    target = get_device(target_device_id)
    peer = get_device(peer_device_id)
    if target is None or peer is None:
        return {"target": target, "peer": peer, "access": []}
    if not target["allow_remote"]:
        return {"target": target, "peer": peer, "access": []}
    with _connect() as conn:
        if target["username"] == peer["username"]:
            rows = conn.execute(
                "SELECT * FROM shares WHERE device_id = ? ORDER BY created_at ASC",
                (target["id"],),
            ).fetchall()
            access = [
                {
                    "id": row["id"],
                    "share_id": row["id"],
                    "label": row["label"],
                    "prefix": "",
                    "access": row["access"],
                    "same_account": True,
                }
                for row in rows
            ]
            return {"target": target, "peer": peer, "access": access}
        rows = conn.execute(
            "SELECT g.*, s.label AS share_label, s.access AS share_access"
            " FROM grants g JOIN shares s ON s.id = g.share_id"
            " WHERE g.device_id = ? AND g.grantee = ? ORDER BY g.created_at ASC",
            (target["id"], peer["username"]),
        ).fetchall()
        access = [
            {
                "id": row["id"],
                "share_id": row["share_id"],
                "label": row["share_label"],
                "prefix": row["prefix"],
                "access": (
                    "readwrite"
                    if row["access"] == "readwrite" and row["share_access"] == "readwrite"
                    else "readonly"
                ),
                "same_account": False,
            }
            for row in rows
        ]
        return {"target": target, "peer": peer, "access": access}


def peers_for_user(username: str) -> list[dict]:
    """返回该账号可远程访问的设备列表（自己的设备 + 别人授权给我的设备）。"""
    init_db()
    with _connect() as conn:
        own_devices = [
            _row_device(row)
            for row in conn.execute(
                "SELECT * FROM devices WHERE username = ? ORDER BY created_at ASC", (username,)
            ).fetchall()
        ]
        result = []
        for device in own_devices:
            if device["platform"] == "web":
                continue
            if not device["allow_remote"]:
                continue
            shares = [
                _row_share(row)
                for row in conn.execute(
                    "SELECT * FROM shares WHERE device_id = ? ORDER BY created_at ASC",
                    (device["id"],),
                ).fetchall()
            ]
            # 没有共享目录的自有设备也保留在列表里：可用于按设备来源绑定 AI 会话。
            device["is_own"] = True
            device["access"] = [
                {
                    "id": share["id"],
                    "share_id": share["id"],
                    "label": share["label"],
                    "prefix": "",
                    "access": share["access"],
                    # 同账号自有设备：返回共享根的真实路径，供客户端 AI 提示当前目录。
                    "root_path": share["path"],
                }
                for share in shares
            ]
            result.append(device)

        grant_rows = conn.execute(
            "SELECT g.*, s.label AS share_label, s.device_id AS share_device,"
            " s.access AS share_access"
            " FROM grants g JOIN shares s ON s.id = g.share_id"
            " WHERE g.grantee = ? ORDER BY g.created_at ASC",
            (username,),
        ).fetchall()
        grouped: dict[str, list[dict]] = {}
        for row in grant_rows:
            device = get_device(row["device_id"])
            if device is None or not device["allow_remote"] or device["username"] == username:
                continue
            if row["share_device"] != device["id"]:
                continue
            grouped.setdefault(device["id"], []).append(
                {
                    "id": row["id"],
                    "share_id": row["share_id"],
                    "label": row["share_label"],
                    "prefix": row["prefix"],
                    "access": (
                        "readwrite"
                        if row["access"] == "readwrite" and row["share_access"] == "readwrite"
                        else "readonly"
                    ),
                }
            )
        for device_id, access in grouped.items():
            device = get_device(device_id)
            if device is None:
                continue
            device["is_own"] = False
            device["access"] = access
            result.append(device)
        return result


# ---------------- 审计 ----------------


def record_audit(
    device_id: str,
    actor_username: str,
    actor_device: str,
    action: str,
    share_id: str = "",
    path: str = "",
    result: str = "ok",
) -> None:
    init_db()
    action_value = str(action or "")[:64] or "unknown"
    with _LOCK, _connect() as conn:
        conn.execute(
            "INSERT INTO audit(ts, device_id, share_id, actor_username, actor_device, action, path, result)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                time.time(),
                device_id,
                str(share_id or "")[:64],
                actor_username,
                actor_device,
                action_value,
                str(path or "")[:512],
                str(result or "ok")[:32],
            ),
        )


def list_audit(username: str, device_id: str | None = None, limit: int = 100) -> list[dict]:
    init_db()
    limit = max(1, min(int(limit or 100), 500))
    with _connect() as conn:
        params: list = [username]
        sql = (
            "SELECT a.* FROM audit a JOIN devices d ON d.id = a.device_id"
            " WHERE d.username = ?"
        )
        if device_id:
            sql += " AND a.device_id = ?"
            params.append(device_id)
        sql += " ORDER BY a.id DESC LIMIT ?"
        params.append(limit)
        rows = conn.execute(sql, params).fetchall()
        return [dict(row) for row in rows]
