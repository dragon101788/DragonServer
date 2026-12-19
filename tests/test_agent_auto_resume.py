"""8805 重启后自动续跑被中断的 AI 回合测试（不启动 CLI / 模型）。"""

import asyncio
import os
import shutil
import tempfile
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from src.agent import events
from src.agent.manager import (
    AUTO_RESUME_FAILED_NOTICE,
    AUTO_RESUME_NOTICE,
    AUTO_RESUME_PROMPT,
    AgentService,
)
from src.agent.storage import AgentStorage


class FakeBroker:
    def __init__(self):
        self.events = []

    def publish(self, conversation_id, tag, body):
        self.events.append((conversation_id, tag, dict(body or {})))


class FakeAgentService:
    """只装配自动续跑/发送消息需要的字段，避免加载真实项目配置与 CLI。"""

    def __init__(self, root, username="alice", max_chain=2):
        self.root = root
        self.username = username
        self.storage = AgentStorage(os.path.join(root, "central.db"))
        self._storages = {}
        self._storage_lock = threading.RLock()
        self._conversation_users = {}
        self.active_turns = {}
        self.sessions = {}
        self.broker = FakeBroker()
        self._shutting_down = False
        self.db_paths = {}
        self.config = SimpleNamespace(
            cfg={
                "auto_resume_delay_sec": 0,
                "auto_resume_max_age_hours": 24,
                "auto_resume_max_chain": max_chain,
            },
            project_root=root,
            user_db_path=self._user_db_path,
        )

    def _user_db_path(self, name):
        return self.db_paths[name]

    def storage_for(self, name):
        with self._storage_lock:
            if name not in self._storages:
                path = self._user_db_path(name)
                os.makedirs(os.path.dirname(path), exist_ok=True)
                self._storages[name] = AgentStorage(path)
            return self._storages[name]

    def storage_for_conversation(self, conversation_id):
        for username, storage in self._storages.items():
            if storage.get_conversation(conversation_id) is not None:
                return storage
        for username in self.db_paths:
            storage = self.storage_for(username)
            if storage.get_conversation(conversation_id) is not None:
                return storage
        return self.storage

    # 捕获类方法到实例上，直接复用 AgentService 的真实实现。
    _known_usernames = lambda self: list(self.db_paths.keys())
    _clear_active_turn = AgentService._clear_active_turn
    _auto_resume_settings = AgentService._auto_resume_settings
    _collect_interrupted_turns = AgentService._collect_interrupted_turns
    _resume_interrupted_turns = AgentService._resume_interrupted_turns
    _get_session = AgentService._get_session
    send_message = AgentService.send_message

    def close(self):
        for storage in self._storages.values():
            storage.close()
        self.storage.close()


class AgentAutoResumeTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="dragon-auto-resume-")
        self.service = FakeAgentService(self.root)
        os.makedirs(os.path.join(self.root, "account", "alice"), exist_ok=True)
        self.service.db_paths["alice"] = os.path.join(
            self.root, "account", "alice", "agent.db"
        )
        self.storage = self.service.storage_for("alice")
        self.conv = self.storage.create_conversation("alice", "服务器迭代")
        self.conv_id = self.conv["id"]

    def tearDown(self):
        self.service.close()
        shutil.rmtree(self.root, ignore_errors=True)

    @patch("src.agent.manager.can_use_ai_chat", return_value=True)
    async def test_resume_interrupted_turn_sends_continuation(self, _allow):
        self.storage.update_conversation(
            self.conv_id, active_turn_id="turn-old", auto_resume_chain=0
        )
        calls = []

        async def fake_send(username, conversation_id, text, attachments=None,
                            auto_resume=False):
            calls.append((username, conversation_id, text, auto_resume))
            self.storage.update_conversation(
                conversation_id, active_turn_id="turn-new"
            )
            return {"turn_id": "turn-new"}

        self.service.send_message = fake_send
        await self.service._resume_interrupted_turns()

        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][0], "alice")
        self.assertEqual(calls[0][1], self.conv_id)
        self.assertEqual(calls[0][2], AUTO_RESUME_PROMPT)
        self.assertTrue(calls[0][3])
        row = self.storage.get_conversation(self.conv_id)
        self.assertEqual(row["active_turn_id"], "turn-new")
        self.assertEqual(row["auto_resume_chain"], 1)

    @patch("src.agent.manager.can_use_ai_chat", return_value=True)
    async def test_auto_resume_chain_limit_stops_with_notice(self, _allow):
        self.storage.update_conversation(
            self.conv_id, active_turn_id="turn-old", auto_resume_chain=2
        )
        calls = []

        async def fake_send(*args, **kwargs):
            calls.append(args)
            return {}

        self.service.send_message = fake_send
        await self.service._resume_interrupted_turns()

        self.assertEqual(calls, [])
        row = self.storage.get_conversation(self.conv_id)
        self.assertFalse(row["active_turn_id"])
        messages = self.storage.get_messages(self.conv_id)
        self.assertTrue(any(
            item["role"] == "system"
            and item["content"].get("text") == AUTO_RESUME_FAILED_NOTICE
            for item in messages
        ))

    @patch("src.agent.manager.can_use_ai_chat", return_value=True)
    async def test_stale_or_cleared_turn_not_resumed(self, _allow):
        self.storage.update_conversation(self.conv_id, active_turn_id="turn-old")
        self.storage._conn.execute(
            "UPDATE conversations SET updated_at=? WHERE id=?",
            (int(time.time() * 1000) - 48 * 3600 * 1000, self.conv_id),
        )
        self.storage._conn.commit()
        calls = []

        async def fake_send(*args, **kwargs):
            calls.append(args)
            return {}

        self.service.send_message = fake_send
        await self.service._resume_interrupted_turns()
        self.assertEqual(calls, [])

        # 近期但已清除标记的会话不续跑
        now = int(time.time() * 1000)
        self.storage._conn.execute(
            "UPDATE conversations SET updated_at=?, active_turn_id=NULL WHERE id=?",
            (now, self.conv_id),
        )
        self.storage._conn.commit()
        await self.service._resume_interrupted_turns()
        self.assertEqual(calls, [])

    @patch("src.agent.manager.can_use_ai_chat", return_value=False)
    async def test_disabled_user_marker_cleared(self, _allow):
        self.storage.update_conversation(self.conv_id, active_turn_id="turn-old")
        calls = []

        async def fake_send(*args, **kwargs):
            calls.append(args)
            return {}

        self.service.send_message = fake_send
        await self.service._resume_interrupted_turns()
        self.assertEqual(calls, [])
        self.assertFalse(self.storage.get_conversation(self.conv_id)["active_turn_id"])

    async def test_send_message_marks_active_turn_and_clears_on_finish(self):
        release = asyncio.Event()
        seen = {}

        class FakeSession:
            conversation_id = self.conv_id
            last_used = 0

            def is_turn_active(self):
                return False

        self.service.sessions[self.conv_id] = FakeSession()

        async def fake_run_turn(session, text, turn_id, attachments=None):
            seen["active"] = self.storage.get_conversation(
                self.conv_id
            )["active_turn_id"]
            seen["turn_id"] = turn_id
            await release.wait()
            return {"status": "completed"}

        self.service._run_turn = fake_run_turn
        self.storage.update_conversation(self.conv_id, auto_resume_chain=3)

        result = await self.service.send_message("alice", self.conv_id, "继续改服务")
        await asyncio.sleep(0)
        turn_id = result["turn_id"]
        self.assertEqual(seen["active"], turn_id)
        row = self.storage.get_conversation(self.conv_id)
        self.assertEqual(row["active_turn_id"], turn_id)
        # 用户正常发消息后重置自动续跑计数
        self.assertEqual(row["auto_resume_chain"], 0)

        release.set()
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        row = self.storage.get_conversation(self.conv_id)
        self.assertFalse(row["active_turn_id"])
        messages = self.storage.get_messages(self.conv_id)
        self.assertEqual(messages[-1]["role"], "user")
        self.assertEqual(messages[-1]["kind"], "text")

    async def test_auto_resume_message_is_notice_and_kept_when_shutdown(self):
        release = asyncio.Event()

        class FakeSession:
            conversation_id = self.conv_id
            last_used = 0

            def is_turn_active(self):
                return False

        self.service.sessions[self.conv_id] = FakeSession()

        async def fake_run_turn(session, text, turn_id, attachments=None):
            await release.wait()
            return {"status": "completed"}

        self.service._run_turn = fake_run_turn
        result = await self.service.send_message(
            "alice", self.conv_id, AUTO_RESUME_PROMPT, auto_resume=True
        )
        messages = self.storage.get_messages(self.conv_id)
        self.assertEqual(messages[-1]["role"], "system")
        self.assertEqual(messages[-1]["kind"], "notice")
        self.assertEqual(messages[-1]["content"]["text"], AUTO_RESUME_NOTICE)
        self.assertEqual(
            self.storage.get_conversation(self.conv_id)["active_turn_id"],
            result["turn_id"],
        )

        # 模拟进程停机：任务结束时保留 active_turn_id，供下次启动续跑。
        self.service._shutting_down = True
        release.set()
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        self.assertEqual(
            self.storage.get_conversation(self.conv_id)["active_turn_id"],
            result["turn_id"],
        )
        self.service._shutting_down = False
        self.service._clear_active_turn(self.conv_id)
        self.assertFalse(self.storage.get_conversation(self.conv_id)["active_turn_id"])


class SyntheticTurnMarkerTests(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="dragon-synthetic-marker-")
        self.storage = AgentStorage(os.path.join(self.root, "agent.db"))
        conv = self.storage.create_conversation("alice", "后台任务")
        self.conv_id = conv["id"]
        self.service = SimpleNamespace(
            config=SimpleNamespace(cli_path=None),
            storage=self.storage,
            broker=FakeBroker(),
            _shutting_down=False,
            storage_for=lambda _name: self.storage,
        )
        self.session = __import__(
            "src.agent.session", fromlist=["AgentSession"]
        ).AgentSession(self.service, conv)

    def tearDown(self):
        self.storage.close()
        shutil.rmtree(self.root, ignore_errors=True)

    def test_synthetic_turn_sets_and_clears_marker(self):
        turn_id = self.session._start_synthetic_turn("background")
        self.assertTrue(turn_id.startswith("bg-"))
        self.assertEqual(
            self.storage.get_conversation(self.conv_id)["active_turn_id"],
            turn_id,
        )
        self.session._close_synthetic_turn("completed")
        self.assertFalse(
            self.storage.get_conversation(self.conv_id)["active_turn_id"]
        )

    def test_synthetic_turn_marker_kept_during_shutdown(self):
        turn_id = self.session._start_synthetic_turn("background")
        self.service._shutting_down = True
        self.session._close_synthetic_turn("canceled")
        self.assertEqual(
            self.storage.get_conversation(self.conv_id)["active_turn_id"],
            turn_id,
        )


class InterruptedTurnStorageTests(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="dragon-interrupted-")
        self.storage = AgentStorage(os.path.join(self.root, "agent.db"))

    def tearDown(self):
        self.storage.close()
        shutil.rmtree(self.root, ignore_errors=True)

    def test_list_interrupted_turns_and_limit(self):
        first = self.storage.create_conversation("alice", "一")
        second = self.storage.create_conversation("alice", "二")
        idle = self.storage.create_conversation("alice", "空闲")
        self.storage.update_conversation(first["id"], active_turn_id="t1")
        self.storage.update_conversation(second["id"], active_turn_id="t2")
        self.storage.update_conversation(idle["id"], active_turn_id=None)
        self.storage._conn.execute(
            "UPDATE conversations SET updated_at=? WHERE id=?",
            (int(time.time() * 1000) - 48 * 3600 * 1000, first["id"]),
        )
        self.storage._conn.commit()
        all_rows = self.storage.list_interrupted_turns()
        self.assertEqual({row["id"] for row in all_rows}, {first["id"], second["id"]})
        recent = self.storage.list_interrupted_turns(24 * 3600 * 1000)
        self.assertEqual([row["id"] for row in recent], [second["id"]])


if __name__ == "__main__":
    unittest.main()
