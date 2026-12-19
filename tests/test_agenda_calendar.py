"""日历 · 待办 · 行程：存储、提醒与隔离测试。"""

import os
import shutil
import sys
import tempfile
import time
import unittest
from datetime import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from src.agent.agenda import (  # noqa: E402
    AgendaService,
    event_occurrence_ms,
    reminder_thread_id,
)
from src.agent.inbox import InboxService  # noqa: E402


class FakeInbox:
    def __init__(self):
        self.published = []

    def publish(self, username, body, allow_other_participants=False):
        self.published.append((username, body))
        return {"ok": True}


class FakeBroker:
    def __init__(self):
        self.events = []

    def publish_user(self, username, tag, body):
        self.events.append((username, tag, body))


class AgendaServiceTests(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="dragon-agenda-test-")
        self.inbox = FakeInbox()
        self.broker = FakeBroker()
        self.service = AgendaService(
            os.path.join(self.root, "agenda.db"),
            lambda: self.broker,
            lambda: self.inbox,
        )

    def tearDown(self):
        self.service.close()
        shutil.rmtree(self.root, ignore_errors=True)

    def test_crud_and_events(self):
        item = self.service.create_item("alice", {
            "kind": "event",
            "title": "  团队会议  ",
            "notes": "带电脑",
            "location": "会议室",
            "start_at": 1_800_000_000_000,
            "end_at": 1_800_000_360_000,
            "remind_at": 1_800_000_000_000,
        })
        self.assertEqual(item["title"], "团队会议")
        self.assertEqual(item["status"], "open")
        self.assertEqual(self.broker.events[-1][1], "cal_event")
        self.assertEqual(self.broker.events[-1][2]["action"], "created")

        updated = self.service.update_item("alice", item["id"], {
            "kind": "todo",
            "title": "交报告",
            "start_at": 1_800_100_000_000,
            "remind_at": None,
        })
        self.assertEqual(updated["kind"], "todo")
        self.assertIsNone(updated["remind_at"])
        self.assertEqual(self.broker.events[-1][2]["action"], "updated")

        done = self.service.update_item("alice", item["id"], {"status": "done"})
        self.assertEqual(done["status"], "done")

        self.assertEqual(len(self.service.list_items("alice")), 1)
        self.service.delete_item("alice", item["id"])
        self.assertEqual(self.service.list_items("alice"), [])
        self.assertEqual(self.broker.events[-1][2]["action"], "deleted")

    def test_validation_and_isolation(self):
        with self.assertRaises(ValueError):
            self.service.create_item("alice", {"kind": "event", "title": ""})
        with self.assertRaises(ValueError):
            self.service.create_item("alice", {"kind": "event", "title": "无时间"})
        with self.assertRaises(ValueError):
            self.service.create_item("alice", {
                "kind": "event", "title": "时间倒挂",
                "start_at": 2_000, "end_at": 1_000,
            })
        item = self.service.create_item("alice", {
            "kind": "todo", "title": "买菜",
        })
        self.assertIsNone(item["start_at"])
        # bob 看不到也改不了 alice 的条目
        self.assertEqual(self.service.list_items("bob"), [])
        with self.assertRaises(LookupError):
            self.service.update_item("bob", item["id"], {"title": "篡改"})
        with self.assertRaises(LookupError):
            self.service.delete_item("bob", item["id"])

    def test_due_reminder_delivered_once_via_inbox(self):
        future = 4_000_000_000_000
        due = self.service.create_item("alice", {
            "kind": "event", "title": "看牙医",
            "start_at": future + 60_000, "remind_at": future + 30_000,
        })
        self.assertIsNone(due["reminded_at"])
        # 把提醒时间挪到过去，模拟到点；不依赖系统时钟
        self.service.storage._conn.execute(
            "UPDATE cal_items SET remind_at=? WHERE id=?",
            (future - 1000, due["id"]),
        )
        self.service.storage._conn.commit()
        count = self.service.process_due_reminders(now=future)
        self.assertEqual(count, 1)
        username, body = self.inbox.published[-1]
        self.assertEqual(username, "alice")
        self.assertEqual(body["thread_id"], reminder_thread_id("alice"))
        self.assertEqual(body["thread_title"], "日历提醒")
        self.assertIn("看牙医", body["body"])
        self.assertEqual(body["payload"]["calendar_item_id"], due["id"])
        # 同一提醒只发送一次
        self.assertEqual(self.service.process_due_reminders(now=future + 10_000), 0)

    def test_done_todo_and_past_reminder_rules(self):
        future = 4_000_000_000_000
        todo = self.service.create_item("alice", {
            "kind": "todo", "title": "已完成事项",
            "start_at": future, "remind_at": future + 60_000,
        })
        self.service.update_item("alice", todo["id"], {"status": "done"})
        self.assertEqual(self.service.process_due_reminders(now=future + 120_000), 0)

        # 新建时提醒时间已过：不再补发
        past_item = self.service.create_item("alice", {
            "kind": "event", "title": "过去日程",
            "start_at": 1_000_000_000_000, "remind_at": 1_000_000_000_000,
        })
        self.assertIsNotNone(past_item["reminded_at"])
        self.assertEqual(self.service.process_due_reminders(now=future), 0)

    def test_repeat_reminder_until_done_or_end(self):
        start = 4_000_000_000_000
        minute = 60_000
        item = self.service.create_item("alice", {
            "kind": "todo", "title": "定时吃药",
            "start_at": start,
            "end_at": start + 45 * minute,
            "repeat_interval_min": 30,
        })
        self.assertEqual(item["repeat_interval_min"], 30)
        self.assertEqual(item["remind_at"], start)
        self.assertIsNone(item["reminded_at"])

        # 第一次触发 -> 下一次自动排到 +30 分钟
        self.assertEqual(self.service.process_due_reminders(now=start), 1)
        self.assertIn("定时吃药", self.inbox.published[-1][1]["body"])
        self.assertIn("每 30 分钟", self.inbox.published[-1][1]["body"])
        updated = self.service.storage.get_item("alice", item["id"])
        self.assertEqual(updated["remind_at"], start + 30 * minute)
        self.assertIsNone(updated["reminded_at"])

        # 第二次触发 -> 下一次 +60 分钟超过结束时间，不再提醒
        self.assertEqual(self.service.process_due_reminders(now=start + 30 * minute), 1)
        updated = self.service.storage.get_item("alice", item["id"])
        self.assertIsNone(updated["remind_at"])
        self.assertEqual(self.service.process_due_reminders(now=start + 60 * minute), 0)
        # 任务仍保持未完成，等待手动确认
        self.assertEqual(updated["status"], "open")

    def test_repeat_stops_after_done_and_resumes_on_reopen(self):
        now = int(time.time() * 1000)
        minute = 60_000
        start = now - 35 * minute
        item = self.service.create_item("alice", {
            "kind": "todo", "title": "提醒喝水",
            "start_at": start,
            "repeat_interval_min": 10,
        })
        # 开始时间在过去：首次提醒顺延到下一个未来的整点
        self.assertGreater(item["remind_at"], now)
        self.assertEqual((item["remind_at"] - start) % (10 * minute), 0)
        self.service.update_item("alice", item["id"], {"status": "done"})
        self.assertEqual(
            self.service.process_due_reminders(now=now + 60 * minute), 0
        )
        self.assertEqual(len(self.inbox.published), 0)

        # 重新打开：按开始时间锚点重新排到下一个未来整点并继续提醒
        reopened = self.service.update_item("alice", item["id"], {"status": "open"})
        self.assertEqual(reopened["status"], "open")
        self.assertGreater(reopened["remind_at"], int(time.time() * 1000))
        self.assertEqual((reopened["remind_at"] - start) % (10 * minute), 0)
        due_at = reopened["remind_at"]
        self.assertEqual(self.service.process_due_reminders(now=due_at), 1)
        after = self.service.storage.get_item("alice", item["id"])
        self.assertEqual(after["remind_at"], due_at + 10 * minute)

    def test_repeat_validation_and_missed_interval_fast_forward(self):
        with self.assertRaises(ValueError):
            self.service.create_item("alice", {
                "kind": "todo", "title": "无开始时间",
                "repeat_interval_min": 15,
            })
        start = 4_000_000_000_000
        with self.assertRaises(ValueError):
            self.service.create_item("alice", {
                "kind": "todo", "title": "结束早于开始",
                "start_at": start, "end_at": start - 60_000,
                "repeat_interval_min": 5,
            })
        # 日程不支持重复提醒字段
        event = self.service.create_item("alice", {
            "kind": "event", "title": "会议",
            "start_at": start, "repeat_interval_min": 15,
        })
        self.assertEqual(event["repeat_interval_min"], 0)
        # 服务停机错过多个周期：顺延到当前时间之后的下一整点，不连续补发
        todo = self.service.create_item("alice", {
            "kind": "todo", "title": "巡检",
            "start_at": start, "repeat_interval_min": 10,
        })
        now = start + 35 * 60_000
        self.service.storage._conn.execute(
            "UPDATE cal_items SET remind_at=?, reminded_at=NULL WHERE id=?",
            (start, todo["id"]),
        )
        self.service.storage._conn.commit()
        self.assertEqual(self.service.process_due_reminders(now=now), 1)
        updated = self.service.storage.get_item("alice", todo["id"])
        self.assertEqual(updated["remind_at"], start + 40 * 60_000)
        # 下一次推进
        self.assertEqual(self.service.process_due_reminders(now=start + 40 * 60_000), 1)
        updated = self.service.storage.get_item("alice", todo["id"])
        self.assertEqual(updated["remind_at"], start + 50 * 60_000)

    def test_recurring_event_schedule_and_reminder(self):
        start = 4_000_000_000_000
        day = 86_400_000
        item = self.service.create_item("alice", {
            "kind": "event", "title": "每日站会",
            "start_at": start, "end_at": start + 30 * 60_000,
            "repeat_rule": "daily",
            "repeat_until": start + day + 1,
            "remind_at": start - 15 * 60_000,
        })
        self.assertEqual(item["repeat_rule"], "daily")
        self.assertEqual(item["remind_at"], start - 15 * 60_000)
        self.assertEqual(item["remind_offset_ms"], -15 * 60_000)
        self.assertEqual(self.service.next_reminder_at(), start - 15 * 60_000)

        # 第一次提醒 -> 自动排到第二天同一时间
        self.assertEqual(
            self.service.process_due_reminders(now=start - 15 * 60_000), 1
        )
        updated = self.service.storage.get_item("alice", item["id"])
        self.assertEqual(updated["remind_at"], start + day - 15 * 60_000)
        self.assertIsNone(updated["reminded_at"])

        # 第二天提醒后超出 repeat_until，不再提醒，但日程仍保留
        self.assertEqual(
            self.service.process_due_reminders(now=start + day - 15 * 60_000), 1
        )
        updated = self.service.storage.get_item("alice", item["id"])
        self.assertIsNone(updated["remind_at"])
        self.assertEqual(updated["repeat_rule"], "daily")
        self.assertIsNone(self.service.next_reminder_at())

    def test_event_occurrence_monthly_clamps_to_month_end(self):
        anchor = int(datetime(2027, 1, 31, 9, 0).timestamp() * 1000)
        feb = event_occurrence_ms(anchor, "monthly", 1)
        feb_dt = datetime.fromtimestamp(feb / 1000)
        self.assertEqual((feb_dt.year, feb_dt.month, feb_dt.day), (2027, 2, 28))
        mar = event_occurrence_ms(anchor, "monthly", 2)
        mar_dt = datetime.fromtimestamp(mar / 1000)
        self.assertEqual((mar_dt.year, mar_dt.month, mar_dt.day), (2027, 3, 31))

    def test_snooze_and_validation(self):
        now = int(time.time() * 1000)
        item = self.service.create_item("alice", {
            "kind": "todo", "title": "打电话",
            "start_at": now + 3600_000, "remind_at": now + 3600_000,
        })
        snoozed = self.service.snooze_item("alice", item["id"], 10)
        self.assertEqual(snoozed["remind_at"], now + 3600_000 + 10 * 60_000)
        snoozed = self.service.snooze_item("alice", item["id"], 60)
        self.assertEqual(
            snoozed["remind_at"], now + 3600_000 + 70 * 60_000
        )
        with self.assertRaises(ValueError):
            self.service.snooze_item("alice", item["id"], 0)
        with self.assertRaises(LookupError):
            self.service.snooze_item("bob", item["id"], 10)
        done = self.service.update_item("alice", item["id"], {"status": "done"})
        self.assertEqual(done["status"], "done")
        with self.assertRaises(ValueError):
            self.service.snooze_item("alice", item["id"], 10)

    def test_repeat_reminder_unread_is_deduplicated(self):
        root = tempfile.mkdtemp(prefix="dragon-agenda-inbox-")
        inbox_service = InboxService(os.path.join(root, "inbox.db"))
        service = AgendaService(
            os.path.join(root, "agenda.db"),
            lambda: self.broker,
            lambda: inbox_service,
        )
        try:
            now = int(time.time() * 1000)
            start = now - 1000
            item = service.create_item("alice", {
                "kind": "todo", "title": "喝水",
                "start_at": start, "repeat_interval_min": 10,
            })
            self.assertIsNotNone(item["remind_at"])
            first = item["remind_at"]
            service.process_due_reminders(now=first)
            thread_id = reminder_thread_id("alice")
            thread = inbox_service.storage.thread_for_user(thread_id, "alice")
            self.assertEqual(thread["unread_count"], 1)
            second = service.storage.get_item("alice", item["id"])["remind_at"]
            service.process_due_reminders(now=second)
            thread = inbox_service.storage.thread_for_user(thread_id, "alice")
            self.assertEqual(thread["unread_count"], 1)
            messages, _ = inbox_service.storage.get_messages(thread_id)
            self.assertEqual(len(messages), 2)
        finally:
            service.close()
            inbox_service.close()
            shutil.rmtree(root, ignore_errors=True)

    def test_journal_crud_isolation_and_events(self):
        created = self.service.save_journal("alice", "2026-12-20", {
            "title": "  周末  ",
            "content": "今天去公园散步了。\n天气不错。",
            "mood": "happy",
        })
        self.assertEqual(created["date"], "2026-12-20")
        self.assertEqual(created["title"], "周末")
        self.assertEqual(created["mood"], "happy")
        self.assertEqual(self.broker.events[-1][1], "cal_journal")
        self.assertEqual(self.broker.events[-1][2]["action"], "created")

        updated = self.service.save_journal("alice", "2026-12-20", {
            "title": "周末",
            "content": "改了正文",
            "mood": "calm",
        })
        self.assertEqual(updated["content"], "改了正文")
        self.assertEqual(updated["mood"], "calm")
        self.assertEqual(self.broker.events[-1][2]["action"], "updated")
        self.assertEqual(len(self.service.list_journals("alice")), 1)

        self.service.save_journal("alice", "2026-12-19", {"content": "前一天"})
        self.service.save_journal("bob", "2026-12-20", {"content": "bob 的日记"})
        self.assertEqual(
            [j["date"] for j in self.service.list_journals("alice")],
            ["2026-12-20", "2026-12-19"],
        )
        self.assertEqual(
            [j["content"] for j in self.service.list_journals("alice", query="公园")],
            [],
        )
        self.assertEqual(len(self.service.list_journals("alice", query="改了")), 1)
        self.assertEqual(
            [j["date"] for j in self.service.list_journals(
                "alice", from_date="2026-12-20", to_date="2026-12-20"
            )],
            ["2026-12-20"],
        )
        self.assertIsNone(self.service.get_journal("bob", "2026-12-19"))
        with self.assertRaises(LookupError):
            self.service.delete_journal("bob", "2026-12-19")
        self.assertIsNotNone(self.service.get_journal("bob", "2026-12-20"))

        with self.assertRaises(ValueError):
            self.service.save_journal("alice", "2026-13-01", {"content": "x"})
        with self.assertRaises(ValueError):
            self.service.save_journal("alice", "2026-12-21", {"content": "   "})

        self.service.delete_journal("alice", "2026-12-20")
        self.assertEqual(self.broker.events[-1][2]["action"], "deleted")
        self.assertEqual(self.broker.events[-1][2]["date"], "2026-12-20")
        self.assertEqual(
            [j["date"] for j in self.service.list_journals("alice")],
            ["2026-12-19"],
        )


if __name__ == "__main__":
    unittest.main()
