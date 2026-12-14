"""8805 原生后台任务：消息泵、任务生命周期、续轮与存储恢复测试（不启动 CLI / 模型）。"""

import asyncio
import os
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from claude_agent_sdk import (
    AssistantMessage,
    ResultMessage,
    TaskNotificationMessage,
    TaskProgressMessage,
    TaskStartedMessage,
    TaskUpdatedMessage,
    TextBlock,
    UserMessage,
)

from src.agent import events
from src.agent.session import AgentSession
from src.agent.storage import AgentStorage


class FakeTransport:
    def __init__(self):
        self._transport = self
        self.ready = True

    def is_ready(self):
        return self.ready


class FakeClient:
    instances = []

    def __init__(self, _options):
        self._transport = FakeTransport()
        self.connected = False
        self.disconnected = False
        self.queue = asyncio.Queue()
        self.sent = []
        self.stopped_tasks = []
        FakeClient.instances.append(self)

    @classmethod
    def reset(cls):
        cls.instances = []

    @property
    def _query(self):
        return object() if self.connected else None

    async def connect(self):
        self.connected = True

    async def disconnect(self):
        self.disconnected = True
        self.connected = False
        self._transport.ready = False

    async def query(self, prompt):
        if hasattr(prompt, "__aiter__"):
            async for message in prompt:
                self.sent.append(message)
        else:
            self.sent.append(prompt)

    async def receive_messages(self):
        while True:
            message = await self.queue.get()
            if message is None:
                break
            yield message

    async def interrupt(self):
        return None

    async def stop_task(self, task_id):
        self.stopped_tasks.append(str(task_id))

    async def push(self, message):
        await self.queue.put(message)


class FakeBroker:
    def __init__(self):
        self.events = []

    def publish(self, conversation_id, tag, body):
        self.events.append((conversation_id, tag, dict(body or {})))


class FakeService:
    def __init__(self, storage):
        self.config = SimpleNamespace(cli_path=None)
        self.storage = storage
        self.broker = FakeBroker()
        self.background_changed = []

    def storage_for(self, _username):
        return self.storage

    def on_background_tasks_changed(self, conversation_id):
        self.background_changed.append(conversation_id)


def make_result(**overrides):
    values = {
        "subtype": "success",
        "duration_ms": 10,
        "duration_api_ms": 8,
        "is_error": False,
        "num_turns": 1,
        "session_id": "cli-session-1",
        "usage": {"input_tokens": 10, "output_tokens": 5},
        "total_cost_usd": 0.001,
    }
    values.update(overrides)
    return ResultMessage(**values)


class BackgroundTaskSessionTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        FakeClient.reset()
        self.temp = tempfile.TemporaryDirectory()
        self.storage = AgentStorage(os.path.join(self.temp.name, "agent.db"))
        self.conversation = self.storage.create_conversation(
            "dragon", "background test", cwd=self.temp.name
        )
        self.conv_id = self.conversation["id"]
        self.service = FakeService(self.storage)

    async def asyncSetUp(self):
        self.patch = patch("src.agent.session.ClaudeSDKClient", FakeClient)
        self.patch.start()

    async def asyncTearDown(self):
        if hasattr(self, "session"):
            await self.session.close()
        self.patch.stop()
        self.storage.close()
        self.temp.cleanup()

    def _make_session(self):
        session = AgentSession(
            self.service,
            self.storage.get_conversation(self.conv_id),
        )
        session._options = lambda: object()
        self.session = session
        return session

    async def _start_pump(self):
        session = self._make_session()
        client = await session.ensure_client()
        session._ensure_pump(client)
        return session, client

    async def _settle(self):
        for _ in range(5):
            await asyncio.sleep(0)

    def _event_tags(self):
        return [tag for _, tag, _ in self.service.broker.events]

    async def test_task_lifecycle_and_injected_continuation(self):
        session, client = await self._start_pump()

        await client.push(TaskStartedMessage(
            subtype="task_started",
            data={"task_id": "task-1"},
            task_id="task-1",
            description="打包 release",
            uuid="u-start",
            session_id="cli-session-1",
            tool_use_id="tool-1",
            task_type="local_bash",
        ))
        await self._settle()
        row = self.storage.get_background_task(self.conv_id, "task-1")
        self.assertEqual(row["status"], "running")
        self.assertEqual(row["description"], "打包 release")
        self.assertTrue(session.has_background_tasks())
        self.assertIn(events.EV_TASK_STARTED, self._event_tags())
        self.assertEqual(self.service.background_changed, [self.conv_id])

        await client.push(TaskProgressMessage(
            subtype="task_progress",
            data={},
            task_id="task-1",
            description="打包 release",
            usage={"total_tokens": 120, "tool_uses": 2, "duration_ms": 1500},
            uuid="u-progress",
            session_id="cli-session-1",
            tool_use_id="tool-1",
            last_tool_name="Bash",
        ))
        await self._settle()
        row = self.storage.get_background_task(self.conv_id, "task-1")
        self.assertEqual(row["usage"]["total_tokens"], 120)
        self.assertEqual(row["last_tool_name"], "Bash")
        self.assertIn(events.EV_TASK_PROGRESS, self._event_tags())

        await client.push(TaskNotificationMessage(
            subtype="task_notification",
            data={},
            task_id="task-1",
            status="completed",
            output_file="C:/tmp/task-1.log",
            summary="release zip built",
            uuid="u-done",
            session_id="cli-session-1",
            tool_use_id="tool-1",
            usage={"total_tokens": 130, "tool_uses": 3, "duration_ms": 3000},
        ))
        await self._settle()
        row = self.storage.get_background_task(self.conv_id, "task-1")
        self.assertEqual(row["status"], "completed")
        self.assertEqual(row["summary"], "release zip built")
        self.assertIsNotNone(row["finished_at"])
        self.assertFalse(session.has_background_tasks())
        self.assertGreaterEqual(self.service.background_changed.count(self.conv_id), 2)

        # CLI 在后台任务结束后注入续轮：不存伪用户消息，但续轮回复正常落库。
        await client.push(UserMessage(
            content="<task-notification>task-1 completed</task-notification>",
            uuid="injected-user-1",
            origin={"kind": "task-notification"},
        ))
        await client.push(AssistantMessage(
            content=[TextBlock(text="已校验 release 产物")],
            model="test-model",
            uuid="assistant-1",
        ))
        await client.push(make_result(
            origin={"kind": "task-notification"},
            user_message_uuid=None,
            user_message_uuids=[],
        ))
        await self._settle()

        messages = self.storage.get_messages(self.conv_id)
        self.assertFalse(any(item["role"] == "user" for item in messages))
        assistant = [item for item in messages if item["role"] == "assistant"]
        self.assertEqual(len(assistant), 1)
        self.assertEqual(assistant[0]["content"]["text"], "已校验 release 产物")
        self.assertTrue(str(assistant[0]["turn_id"]).startswith("bg-"))
        self.assertIn(events.EV_TURN_STARTED, self._event_tags())
        self.assertIn(events.EV_TURN_COMPLETE, self._event_tags())
        self.assertFalse(session.is_turn_active())

    async def test_task_updated_terminal_only(self):
        session, client = await self._start_pump()
        await client.push(TaskStartedMessage(
            subtype="task_started",
            data={},
            task_id="task-kill",
            description="可停止任务",
            uuid="u-start",
            session_id="s",
            task_type="local_bash",
        ))
        await self._settle()
        await client.push(TaskUpdatedMessage(
            subtype="task_updated",
            data={},
            task_id="task-kill",
            patch={"status": "killed"},
            status="killed",
        ))
        await self._settle()
        row = self.storage.get_background_task(self.conv_id, "task-kill")
        self.assertEqual(row["status"], "stopped")
        self.assertFalse(session.has_background_tasks())
        self.assertIn(events.EV_TASK_UPDATED, self._event_tags())

    async def test_human_turn_result_matched_by_uuid(self):
        session, client = await self._start_pump()
        task = asyncio.create_task(session.run_turn("你好", "turn-human"))
        for _ in range(10):
            await asyncio.sleep(0)
            if client.sent:
                break
        self.assertEqual(len(client.sent), 1)
        sent = client.sent[0]
        prompt_uuid = sent["uuid"]
        self.assertEqual(sent["origin"], {"kind": "human"})
        self.assertTrue(session.is_turn_active())

        # 一个不匹配的结果不应误结束当前轮次
        await client.push(make_result(
            user_message_uuid="other-uuid",
            user_message_uuids=["other-uuid"],
        ))
        await self._settle()
        self.assertFalse(task.done())

        # 中间穿插 task_started 也不影响轮次匹配
        await client.push(TaskStartedMessage(
            subtype="task_started",
            data={},
            task_id="task-during-turn",
            description="轮内后台任务",
            uuid="u-start-2",
            session_id="s",
            task_type="local_bash",
        ))
        await client.push(AssistantMessage(
            content=[TextBlock(text="你好！")],
            model="test-model",
            uuid="assistant-human",
        ))
        await client.push(make_result(
            user_message_uuid=prompt_uuid,
            user_message_uuids=[prompt_uuid],
            origin={"kind": "human"},
        ))
        result = await asyncio.wait_for(task, timeout=2)
        self.assertEqual(result["status"], "completed")
        self.assertFalse(session.is_turn_active())
        # 任务仍处于运行态（该结果只结束用户轮）
        self.assertTrue(session.has_background_tasks())
        messages = self.storage.get_messages(self.conv_id)
        assistant = [item for item in messages if item["role"] == "assistant"]
        self.assertEqual(assistant[-1]["content"]["text"], "你好！")
        self.assertEqual(assistant[-1]["turn_id"], "turn-human")
        self.assertNotIn(events.EV_TURN_COMPLETE, self._event_tags())

    async def test_stop_task_calls_client(self):
        session, client = await self._start_pump()
        await session.stop_task("task-1")
        self.assertEqual(client.stopped_tasks, ["task-1"])

    async def test_close_marks_running_task_interrupted(self):
        session, client = await self._start_pump()
        await client.push(TaskStartedMessage(
            subtype="task_started",
            data={},
            task_id="task-close",
            description="关闭测试",
            uuid="u-start",
            session_id="s",
            task_type="local_bash",
        ))
        await self._settle()
        await session.close()
        row = self.storage.get_background_task(self.conv_id, "task-close")
        self.assertEqual(row["status"], "interrupted")


class BackgroundTaskStorageTests(unittest.TestCase):
    def test_recover_interrupted_on_open(self):
        temp = tempfile.TemporaryDirectory()
        try:
            path = os.path.join(temp.name, "agent.db")
            storage = AgentStorage(path)
            conv = storage.create_conversation("dragon", "t", cwd=temp.name)
            conv_id = conv["id"]
            storage.upsert_background_task(
                conv_id, "t1", description="run", status="running"
            )
            self.assertEqual(storage.count_running_background_tasks(conv_id), 1)
            storage.close()

            reopened = AgentStorage(path)
            try:
                row = reopened.get_background_task(conv_id, "t1")
                self.assertEqual(row["status"], "interrupted")
                self.assertEqual(reopened.count_running_background_tasks(conv_id), 0)
                listed = reopened.list_background_tasks(conv_id)
                self.assertEqual(len(listed), 1)
                self.assertIsNotNone(listed[0]["finished_at"])
            finally:
                reopened.close()
        finally:
            temp.cleanup()

    def test_upsert_terminal_sets_finished_at(self):
        temp = tempfile.TemporaryDirectory()
        try:
            storage = AgentStorage(os.path.join(temp.name, "agent.db"))
            try:
                conv = storage.create_conversation("dragon", "t", cwd=temp.name)
                conv_id = conv["id"]
                storage.upsert_background_task(
                    conv_id, "t2", description="build", status="running"
                )
                row = storage.update_background_task(
                    conv_id, "t2", status="completed", summary="ok"
                )
                self.assertEqual(row["status"], "completed")
                self.assertEqual(row["description"], "build")
                self.assertIsNotNone(row["finished_at"])
            finally:
                storage.close()
        finally:
            temp.cleanup()


if __name__ == "__main__":
    unittest.main()
