"""日历 · 待办 · 行程：跨端同步的日程与待办存储、提醒分发。

与消息中心一样使用独立 SQLite（默认 log/agent/agenda.db），由 8805 进程
独占写入；任何变更通过 AgentBroker 以 cal_event 推送给该用户的在线连接。
到期提醒由 AgentService 的后台循环轮询，复用消息中心 InboxService.publish
发送 notice，从而复用消息页未读、应用内提示与安卓系统通知。
"""

import hashlib
import os
import sqlite3
import threading
import time
from datetime import datetime

from . import events

ITEM_KINDS = {"event", "todo"}
ITEM_STATUS = {"open", "done"}

MAX_TITLE_CHARS = 200
MAX_NOTES_CHARS = 5000
MAX_LOCATION_CHARS = 300
MAX_COLOR_CHARS = 24


def _now_ms():
    return int(time.time() * 1000)


def _clean_text(value, limit):
    text = str(value or "")
    if len(text) > limit:
        text = text[:limit]
    return text.strip()


def parse_ts(value):
    """接受毫秒/秒时间戳或 ISO 字符串，统一返回毫秒时间戳。"""
    if value is None or value == "" or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        number = int(value)
        if number <= 0:
            return None
        # 小于 1e11 视为秒级时间戳
        if number < 100_000_000_000:
            number *= 1000
        return number
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            return parse_ts(int(text))
        except ValueError:
            pass
        try:
            if text.endswith("Z"):
                text = text[:-1] + "+00:00"
            dt = datetime.fromisoformat(text)
            if dt.tzinfo is None:
                dt = dt.astimezone()
            return int(dt.timestamp() * 1000)
        except ValueError:
            raise ValueError("时间格式无效")
    raise ValueError("时间格式无效")


def _parse_bool(value):
    if isinstance(value, str):
        return value.strip().lower() in ("1", "true", "yes", "on")
    return bool(value)


def _parse_ts_field(body, key):
    raw = body.get(key)
    if raw is None or raw == "":
        return None
    return parse_ts(raw)


SCHEMA = """
CREATE TABLE IF NOT EXISTS cal_items(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'event',
    title TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    location TEXT NOT NULL DEFAULT '',
    start_at INTEGER,
    end_at INTEGER,
    all_day INTEGER NOT NULL DEFAULT 0,
    remind_at INTEGER,
    reminded_at INTEGER,
    status TEXT NOT NULL DEFAULT 'open',
    color TEXT NOT NULL DEFAULT '',
    repeat_interval_min INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cal_user_time ON cal_items(username, start_at);
CREATE INDEX IF NOT EXISTS idx_cal_remind ON cal_items(reminded_at, remind_at);
"""

MAX_REPEAT_INTERVAL_MIN = 366 * 24 * 60  # 最长 366 天


def next_repeat_time(last_ms, now_ms, interval_ms):
    """重复提醒的下一个时间点（严格晚于当前时间）。"""
    if last_ms > now_ms:
        return last_ms
    steps = (now_ms - last_ms) // interval_ms + 1
    return last_ms + steps * interval_ms


def first_repeat_time(start_ms, end_ms, interval_ms, now_ms):
    """首次重复提醒时间；已过开始时间时顺延到下一个未来时间点，超过结束时间返回 None。"""
    if start_ms >= now_ms:
        candidate = start_ms
    else:
        candidate = next_repeat_time(start_ms, now_ms, interval_ms)
    if end_ms is not None and candidate > end_ms:
        return None
    return candidate


def format_interval(minutes):
    try:
        value = int(minutes)
    except (TypeError, ValueError):
        return ""
    if value <= 0:
        return ""
    if value % 1440 == 0:
        return f"{value // 1440} 天"
    if value % 60 == 0:
        return f"{value // 60} 小时"
    return f"{value} 分钟"


class AgendaStorage:
    """日历与待办 SQLite 存储（线程安全）。"""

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
            # 旧库迁移：新增重复提醒间隔字段
            columns = {
                row[1] for row in self._conn.execute("PRAGMA table_info(cal_items)")
            }
            if "repeat_interval_min" not in columns:
                self._conn.execute(
                    "ALTER TABLE cal_items ADD COLUMN "
                    "repeat_interval_min INTEGER NOT NULL DEFAULT 0"
                )
            self._conn.commit()

    def close(self):
        with self._lock:
            try:
                self._conn.close()
            except Exception:
                pass

    @staticmethod
    def _row_dict(row):
        return {
            "id": row["id"],
            "kind": row["kind"],
            "title": row["title"],
            "notes": row["notes"],
            "location": row["location"],
            "start_at": row["start_at"],
            "end_at": row["end_at"],
            "all_day": bool(row["all_day"]),
            "remind_at": row["remind_at"],
            "reminded_at": row["reminded_at"],
            "status": row["status"],
            "color": row["color"],
            "repeat_interval_min": int(row["repeat_interval_min"] or 0),
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    def list_items(self, username):
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM cal_items WHERE username=? "
                "ORDER BY (start_at IS NULL) ASC, start_at ASC, id ASC",
                (username,),
            ).fetchall()
        return [self._row_dict(row) for row in rows]

    def get_item(self, username, item_id):
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM cal_items WHERE id=? AND username=?",
                (int(item_id), username),
            ).fetchone()
        return self._row_dict(row) if row else None

    def _validate(self, fields, existing=None):
        """合并并校验字段；existing 不为空时表示更新。"""
        now = _now_ms()
        data = {}
        data["kind"] = fields.get("kind", existing["kind"] if existing else "event")
        if data["kind"] not in ITEM_KINDS:
            raise ValueError("类型只能是日程(event)或待办(todo)")
        data["title"] = _clean_text(
            fields.get("title", existing["title"] if existing else ""), MAX_TITLE_CHARS
        )
        if not data["title"]:
            raise ValueError("标题不能为空")
        data["notes"] = _clean_text(
            fields.get("notes", existing["notes"] if existing else ""), MAX_NOTES_CHARS
        )
        data["location"] = _clean_text(
            fields.get("location", existing["location"] if existing else ""),
            MAX_LOCATION_CHARS,
        )
        data["color"] = _clean_text(
            fields.get("color", existing["color"] if existing else ""), MAX_COLOR_CHARS
        )
        if "all_day" in fields:
            data["all_day"] = 1 if _parse_bool(fields.get("all_day")) else 0
        else:
            data["all_day"] = existing["all_day"] if existing else 0
        if "start_at" in fields:
            data["start_at"] = _parse_ts_field(fields, "start_at")
        else:
            data["start_at"] = existing["start_at"] if existing else None
        if "end_at" in fields:
            data["end_at"] = _parse_ts_field(fields, "end_at")
        else:
            data["end_at"] = existing["end_at"] if existing else None
        # 重复提醒间隔（仅待办支持；0 表示不重复提醒）
        if "repeat_interval_min" in fields:
            raw_repeat = fields.get("repeat_interval_min")
            if raw_repeat is None or raw_repeat == "":
                repeat_min = 0
            else:
                try:
                    repeat_min = int(raw_repeat)
                except (TypeError, ValueError):
                    raise ValueError("重复提醒间隔无效")
                if repeat_min < 0:
                    raise ValueError("重复提醒间隔无效")
        else:
            repeat_min = int(existing["repeat_interval_min"] or 0) if existing else 0
        if repeat_min > MAX_REPEAT_INTERVAL_MIN:
            raise ValueError("重复提醒间隔过长")
        if data["kind"] != "todo":
            repeat_min = 0
        data["repeat_interval_min"] = repeat_min
        # 不重复的待办不使用结束时间（结束时间仅用于重复提醒截止）
        if data["kind"] == "todo" and repeat_min == 0:
            data["end_at"] = None

        if data["kind"] == "event":
            if data["start_at"] is None:
                raise ValueError("日程需要开始时间")
            if data["all_day"] and data["end_at"] is None:
                data["end_at"] = data["start_at"]
        elif repeat_min > 0 and data["start_at"] is None:
            raise ValueError("重复提醒需要开始时间")
        if data["start_at"] is not None and data["end_at"] is not None \
                and data["end_at"] < data["start_at"]:
            raise ValueError("结束时间不能早于开始时间")

        if "status" in fields:
            status = str(fields.get("status") or "open")
            if status not in ITEM_STATUS:
                raise ValueError("状态只能是 open 或 done")
        else:
            status = existing["status"] if existing else "open"
        if data["kind"] == "event":
            status = "open"
        data["status"] = status

        # 重复提醒：从开始时间起按间隔循环，直到手动完成或超过结束时间。
        if repeat_min > 0:
            interval_ms = repeat_min * 60_000
            if existing is None:
                first = first_repeat_time(
                    data["start_at"], data["end_at"], interval_ms, now
                )
                data["remind_at"] = first
                data["reminded_at"] = None if first is not None else now
            elif status == "done":
                data["remind_at"] = existing["remind_at"]
                data["reminded_at"] = existing["reminded_at"] or now
            else:
                reschedule = (
                    existing["status"] == "done"
                    or not existing["repeat_interval_min"]
                    or existing["start_at"] != data["start_at"]
                    or existing["repeat_interval_min"] != repeat_min
                    or existing["end_at"] != data["end_at"]
                    or (
                        existing["remind_at"] is None
                        and existing["reminded_at"] is None
                    )
                )
                if reschedule:
                    first = first_repeat_time(
                        data["start_at"], data["end_at"], interval_ms, now
                    )
                    data["remind_at"] = first
                    data["reminded_at"] = None if first is not None else now
                else:
                    data["remind_at"] = existing["remind_at"]
                    data["reminded_at"] = existing["reminded_at"]
            return data

        if "remind_at" in fields:
            data["remind_at"] = _parse_ts_field(fields, "remind_at")
        else:
            data["remind_at"] = existing["remind_at"] if existing else None
        # 提醒时间变化时重置提醒状态；已经过去的提醒不再补发。
        if existing is None:
            if data["remind_at"] is not None and data["remind_at"] <= now:
                data["reminded_at"] = now
            else:
                data["reminded_at"] = None
        else:
            remind_changed = data["remind_at"] != existing["remind_at"]
            reopened = existing["status"] == "done" and data["status"] == "open"
            if remind_changed:
                if data["remind_at"] is not None and data["remind_at"] <= now:
                    data["reminded_at"] = now
                else:
                    data["reminded_at"] = None
            elif reopened and data["remind_at"] is not None \
                    and data["remind_at"] <= now and existing["reminded_at"] is None:
                data["reminded_at"] = now
            elif data["status"] == "done":
                data["reminded_at"] = existing["reminded_at"] or now
            else:
                data["reminded_at"] = existing["reminded_at"]
        return data

    def create_item(self, username, body):
        data = self._validate(body)
        now = _now_ms()
        with self._lock:
            cursor = self._conn.execute(
                "INSERT INTO cal_items(username, kind, title, notes, location, "
                "start_at, end_at, all_day, remind_at, reminded_at, status, color, "
                "repeat_interval_min, created_at, updated_at) "
                "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    username,
                    data["kind"],
                    data["title"],
                    data["notes"],
                    data["location"],
                    data["start_at"],
                    data["end_at"],
                    data["all_day"],
                    data["remind_at"],
                    data["reminded_at"],
                    data["status"],
                    data["color"],
                    data["repeat_interval_min"],
                    now,
                    now,
                ),
            )
            item_id = cursor.lastrowid
            self._conn.commit()
        return self.get_item(username, item_id)

    def update_item(self, username, item_id, body):
        existing = self.get_item(username, item_id)
        if existing is None:
            raise LookupError("日程不存在")
        data = self._validate(body, existing=existing)
        now = _now_ms()
        with self._lock:
            self._conn.execute(
                "UPDATE cal_items SET kind=?, title=?, notes=?, location=?, "
                "start_at=?, end_at=?, all_day=?, remind_at=?, reminded_at=?, "
                "status=?, color=?, repeat_interval_min=?, updated_at=? "
                "WHERE id=? AND username=?",
                (
                    data["kind"],
                    data["title"],
                    data["notes"],
                    data["location"],
                    data["start_at"],
                    data["end_at"],
                    data["all_day"],
                    data["remind_at"],
                    data["reminded_at"],
                    data["status"],
                    data["color"],
                    data["repeat_interval_min"],
                    now,
                    int(item_id),
                    username,
                ),
            )
            self._conn.commit()
        return self.get_item(username, item_id)

    def delete_item(self, username, item_id):
        with self._lock:
            cursor = self._conn.execute(
                "DELETE FROM cal_items WHERE id=? AND username=?",
                (int(item_id), username),
            )
            self._conn.commit()
        return cursor.rowcount > 0

    def take_due_reminders(self, now=None):
        """取出到期待提醒项并标记 reminded_at，返回 [(username, item), ...]。"""
        now = _now_ms() if now is None else int(now)
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM cal_items WHERE reminded_at IS NULL "
                "AND remind_at IS NOT NULL AND remind_at <= ? "
                "AND NOT (kind='todo' AND status='done') "
                "ORDER BY remind_at ASC, id ASC",
                (now,),
            ).fetchall()
            if not rows:
                return []
            ids = [row["id"] for row in rows]
            placeholders = ",".join("?" for _ in ids)
            self._conn.execute(
                f"UPDATE cal_items SET reminded_at=? WHERE id IN ({placeholders}) "
                "AND reminded_at IS NULL",
                [now, *ids],
            )
            self._conn.commit()
        return [(row["username"], self._row_dict(row)) for row in rows]

    def reschedule_repeat(self, username, item_id, next_remind_at):
        """重复提醒发送后推进到下一次；next_remind_at 为 None 表示本轮结束。"""
        now = _now_ms()
        with self._lock:
            if next_remind_at is None:
                self._conn.execute(
                    "UPDATE cal_items SET remind_at=NULL, updated_at=? "
                    "WHERE id=? AND username=? AND kind='todo' AND status='open'",
                    (now, int(item_id), username),
                )
            else:
                self._conn.execute(
                    "UPDATE cal_items SET remind_at=?, reminded_at=NULL, updated_at=? "
                    "WHERE id=? AND username=? AND kind='todo' AND status='open'",
                    (int(next_remind_at), now, int(item_id), username),
                )
            self._conn.commit()
        return self.get_item(username, item_id)


def reminder_thread_id(username):
    """每个用户独立的日历提醒会话，避免不同用户共用同一 thread。"""
    digest = hashlib.sha1(str(username or "").encode("utf-8")).hexdigest()[:16]
    return f"calendar-reminders-{digest}"


def _format_when(item):
    start = item.get("start_at") or item.get("remind_at")
    if not start:
        return ""
    local = time.localtime(int(start) / 1000)
    if item.get("all_day"):
        return time.strftime("%Y-%m-%d 全天", local)
    return time.strftime("%Y-%m-%d %H:%M", local)


class AgendaService:
    """在存储之上封装事件推送与到点提醒（复用消息中心）。"""

    def __init__(self, db_path, broker_getter=None, inbox_getter=None):
        self.storage = AgendaStorage(db_path)
        self._broker_getter = broker_getter or (lambda: None)
        self._inbox_getter = inbox_getter or (lambda: None)

    def close(self):
        self.storage.close()

    @property
    def broker(self):
        try:
            return self._broker_getter()
        except Exception:
            return None

    def _push(self, username, action, item=None, item_id=None):
        broker = self.broker
        if broker is None:
            return
        body = {"action": action}
        if item is not None:
            body["item"] = item
            body["item_id"] = item["id"]
        elif item_id is not None:
            body["item_id"] = int(item_id)
        try:
            broker.publish_user(username, events.EV_CAL_EVENT, body)
        except Exception:
            pass

    def list_items(self, username):
        return self.storage.list_items(username)

    def create_item(self, username, body):
        item = self.storage.create_item(username, body)
        self._push(username, "created", item=item)
        return item

    def update_item(self, username, item_id, body):
        try:
            item = self.storage.update_item(username, item_id, body)
        except LookupError:
            raise
        self._push(username, "updated", item=item)
        return item

    def delete_item(self, username, item_id):
        deleted = self.storage.delete_item(username, item_id)
        if not deleted:
            raise LookupError("日程不存在")
        self._push(username, "deleted", item_id=item_id)
        return True

    def _deliver_reminder(self, username, item):
        inbox = self._inbox_getter()
        if inbox is None:
            print(f"[agenda] 消息中心不可用，跳过提醒 {username}#{item['id']}")
            return False
        repeat_min = int(item.get("repeat_interval_min") or 0)
        label = "待办" if item.get("kind") == "todo" else "日程"
        lines = [f"⏰ {label}提醒：{item.get('title') or ''}"]
        if repeat_min > 0:
            slot = item.get("remind_at")
            if slot:
                local = time.localtime(int(slot) / 1000)
                lines.append(f"本次提醒：{time.strftime('%Y-%m-%d %H:%M', local)}")
            interval_text = format_interval(repeat_min)
            if interval_text:
                lines.append(f"重复间隔：每 {interval_text} 一次")
            end_at = item.get("end_at")
            if end_at:
                local_end = time.localtime(int(end_at) / 1000)
                lines.append(
                    f"结束时间：{time.strftime('%Y-%m-%d %H:%M', local_end)}"
                    "（在此之前持续提醒，标记完成后停止）"
                )
            else:
                lines.append("标记完成后停止提醒")
        else:
            when = _format_when(item)
            if when:
                lines.append(f"时间：{when}")
        if item.get("location"):
            lines.append(f"地点：{item['location']}")
        if item.get("notes"):
            lines.append(str(item["notes"])[:600])
        body = "\n".join(lines)
        try:
            inbox.publish(username, {
                "thread_id": reminder_thread_id(username),
                "thread_title": "日历提醒",
                "thread_type": "system",
                "sender_type": "system",
                "sender_id": "日历",
                "kind": "notice",
                "body": body,
                "payload": {
                    "title": item.get("title") or "",
                    "calendar_item_id": item.get("id"),
                    "calendar_kind": item.get("kind"),
                    "start_at": item.get("start_at"),
                    "remind_at": item.get("remind_at"),
                    "repeat_interval_min": repeat_min,
                    "action": "open_calendar",
                },
            })
            return True
        except Exception as exc:
            print(f"[agenda] 发送提醒失败 {username}#{item.get('id')}: {exc}")
            return False

    def process_due_reminders(self, now=None):
        """检查并发送所有到期提醒，返回发送条数；重复提醒会自动排下一次。"""
        now_ms = _now_ms() if now is None else int(now)
        due = self.storage.take_due_reminders(now_ms)
        delivered = 0
        for username, item in due:
            if self._deliver_reminder(username, item):
                delivered += 1
            repeat_min = int(item.get("repeat_interval_min") or 0)
            if (
                item.get("kind") == "todo"
                and repeat_min > 0
                and item.get("status") != "done"
                and item.get("remind_at") is not None
            ):
                interval_ms = repeat_min * 60_000
                next_ts = next_repeat_time(item["remind_at"], now_ms, interval_ms)
                end_at = item.get("end_at")
                if end_at is not None and next_ts > int(end_at):
                    next_ts = None
                updated = self.storage.reschedule_repeat(
                    username, item["id"], next_ts
                )
                if updated is not None:
                    self._push(username, "updated", item=updated)
        return delivered
