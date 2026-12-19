"""日历 · 待办 · 行程：存储、提醒与隔离测试。"""

import os
import shutil
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from src.agent.agenda import AgendaService, reminder_thread_id  # noqa: E402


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


if __name__ == "__main__":
    unittest.main()
