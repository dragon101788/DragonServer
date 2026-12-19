"""客户端发布通知：写入消息中心与按账号隔离测试。"""

import os
import shutil
import sys
import tempfile
import unittest
import uuid

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from src.agent.inbox import InboxService  # noqa: E402
from src.agent.release_notify import (  # noqa: E402
    list_account_users,
    publish_client_update,
    update_thread_id,
)


class ReleaseNotifyTests(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="dragon-release-notify-")
        for name in ("dragon", "phoebe", "guest"):
            os.makedirs(os.path.join(self.root, "account", name), exist_ok=True)
            with open(
                os.path.join(self.root, "account", name, "profile.json"),
                "w",
                encoding="utf-8",
            ) as handle:
                handle.write("{}")
        # 没有 profile.json 的目录不算有效账号
        os.makedirs(os.path.join(self.root, "account", "empty"), exist_ok=True)
        self.inbox = InboxService(
            os.path.join(self.root, "inbox.db"), lambda: None
        )

    def tearDown(self):
        self.inbox.close()
        shutil.rmtree(self.root, ignore_errors=True)

    def test_list_account_users_excludes_guest_and_incomplete(self):
        self.assertEqual(list_account_users(self.root), ["dragon", "phoebe"])

    def test_publish_ui_update_writes_per_user_thread(self):
        result = publish_client_update(
            self.inbox,
            self.root,
            kind="ui",
            version="1797695627685-82c8e64b",
            notes=["新增日历", "修复私信"],
            built_at=1797695627685,
        )
        self.assertEqual(result["notified"], 2)
        self.assertEqual(sorted(result["users"]), ["dragon", "phoebe"])

        for username in ("dragon", "phoebe"):
            thread_id = update_thread_id(username)
            thread = self.inbox.storage.thread_for_user(thread_id, username)
            self.assertIsNotNone(thread)
            self.assertEqual(thread["title"], "客户端更新")
            self.assertEqual(thread["type"], "system")
            messages, _ = self.inbox.storage.get_messages(thread_id, limit=10)
            self.assertEqual(len(messages), 1)
            message = messages[0]
            self.assertEqual(message["kind"], "notice")
            self.assertEqual(message["payload"]["action"], "client_update")
            self.assertEqual(message["payload"]["update_kind"], "ui")
            self.assertEqual(message["payload"]["version"], "1797695627685-82c8e64b")
            self.assertEqual(message["payload"]["notes"], ["新增日历", "修复私信"])
            self.assertEqual(message["payload"]["built_at"], 1797695627685)
            self.assertIn("自动完成更新", message["body"])

    def test_publish_app_update_and_unread_dedupe(self):
        publish_client_update(
            self.inbox,
            self.root,
            kind="android",
            version="2.24",
            notes=["修复问题"],
            built_at=1,
        )
        publish_client_update(
            self.inbox,
            self.root,
            kind="android",
            version="2.25",
            notes=["新功能"],
            built_at=2,
        )
        thread_id = update_thread_id("dragon")
        thread = self.inbox.storage.thread_for_user(thread_id, "dragon")
        # 同一会话未读只保留最新一条
        self.assertEqual(thread["unread_count"], 1)
        messages, _ = self.inbox.storage.get_messages(thread_id, limit=10)
        latest = messages[-1]
        self.assertEqual(latest["payload"]["version"], "2.25")
        self.assertEqual(latest["payload"]["update_kind"], "android")
        self.assertIn("是否立即更新", latest["body"])

    def test_reject_invalid_kind_and_empty_version(self):
        with self.assertRaises(ValueError):
            publish_client_update(self.inbox, self.root, kind="other", version="1")
        with self.assertRaises(ValueError):
            publish_client_update(
                self.inbox, self.root, kind="desktop", version=""
            )

    def test_thread_id_is_stable_and_isolated(self):
        self.assertEqual(update_thread_id("dragon"), update_thread_id("dragon"))
        self.assertNotEqual(update_thread_id("dragon"), update_thread_id("phoebe"))
        # 不同用户的会话互不可见
        publish_client_update(
            self.inbox,
            self.root,
            kind="desktop",
            version="1.3.47",
            users=["dragon"],
            notes=[],
        )
        self.assertIsNotNone(
            self.inbox.storage.thread_for_user(update_thread_id("dragon"), "dragon")
        )
        self.assertIsNone(
            self.inbox.storage.get_participant(update_thread_id("dragon"), "phoebe")
        )


if __name__ == "__main__":
    unittest.main()
