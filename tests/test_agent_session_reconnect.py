"""AgentSession 连接恢复的单元测试（不启动 CLI / 不调用模型）。"""

import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from claude_agent_sdk import CLIConnectionError

from src.agent.session import AgentSession


class FakeTransport:
    def __init__(self):
        self._transport = self
        self.ready = True

    def is_ready(self):
        return self.ready


class FakeClient:
    """替代 ClaudeSDKClient；记录 connect/query/disconnect 调用。"""

    instances = []
    fail_connect_times = 0
    cancel_connect_times = 0

    def __init__(self, _options):
        self._transport = FakeTransport()
        self.connected = False
        self.disconnected = False
        self.query_calls = []
        self.query_error = None
        self.disconnect_gate = None
        FakeClient.instances.append(self)

    @classmethod
    def reset(cls):
        cls.instances = []
        cls.fail_connect_times = 0
        cls.cancel_connect_times = 0

    @property
    def _query(self):
        return object() if self.connected else None

    async def connect(self):
        if FakeClient.cancel_connect_times > 0:
            FakeClient.cancel_connect_times -= 1
            raise asyncio.CancelledError()
        if FakeClient.fail_connect_times > 0:
            FakeClient.fail_connect_times -= 1
            raise RuntimeError("connect failed")
        self.connected = True

    async def disconnect(self):
        self.disconnected = True
        self.connected = False
        self._transport.ready = False
        if self.disconnect_gate is not None:
            await self.disconnect_gate.wait()

    async def query(self, _prompt):
        if self.query_error is not None:
            error = self.query_error
            self.query_error = None
            raise error
        self.query_calls.append(_prompt)


class FakeStorage:
    def __init__(self):
        self.updates = []

    def update_conversation(self, _conversation_id, **updates):
        self.updates.append(updates)

    def save_turn_checkpoint(self, *_args, **_kwargs):
        return None


class FakeService:
    def __init__(self):
        self.config = SimpleNamespace(cli_path=None)
        self.storage = FakeStorage()
        self.broker = SimpleNamespace(publish=lambda *_args, **_kwargs: None)

    def storage_for(self, _username):
        return self.storage


def make_session():
    service = FakeService()
    conversation = {
        "id": "conv-1",
        "username": "dragon",
        "cli_session_id": None,
        "resume_at": None,
        "resume_drops_turn": None,
        "effort": None,
        "model": None,
        "plan_mode": 0,
        "context_path": None,
        "cwd": None,
    }
    session = AgentSession(service, conversation)
    session._options = lambda: object()
    return session


class AgentSessionReconnectTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        FakeClient.reset()

    async def asyncSetUp(self):
        self.patch = patch("src.agent.session.ClaudeSDKClient", FakeClient)
        self.patch.start()

    async def asyncTearDown(self):
        self.patch.stop()

    async def test_reuses_healthy_client(self):
        session = make_session()
        first = await session.ensure_client()
        second = await session.ensure_client()
        self.assertIs(first, second)
        self.assertEqual(len(FakeClient.instances), 1)

    async def test_rebuilds_when_transport_not_ready(self):
        session = make_session()
        first = await session.ensure_client()
        first._transport.ready = False
        second = await session.ensure_client()
        self.assertIsNot(first, second)
        self.assertTrue(first.disconnected)
        self.assertEqual(len(FakeClient.instances), 2)

    async def test_connect_failure_does_not_poison_client(self):
        session = make_session()
        FakeClient.fail_connect_times = 1
        with self.assertRaises(RuntimeError):
            await session.ensure_client()
        self.assertIsNone(session.client)

        recovered = await session.ensure_client()
        self.assertIs(session.client, recovered)
        self.assertTrue(recovered.connected)
        self.assertEqual(len(FakeClient.instances), 2)

    async def test_connect_cancel_clears_client(self):
        session = make_session()
        FakeClient.cancel_connect_times = 1
        with self.assertRaises(asyncio.CancelledError):
            await session.ensure_client()
        self.assertIsNone(session.client)
        self.assertTrue(FakeClient.instances[0].disconnected)

        recovered = await session.ensure_client()
        self.assertTrue(recovered.connected)

    async def test_resume_failure_falls_back_to_new_session(self):
        session = make_session()
        session.cli_session_id = "old-session"
        FakeClient.fail_connect_times = 1
        client = await session.ensure_client()
        self.assertTrue(client.connected)
        self.assertIsNone(session.cli_session_id)
        self.assertTrue(any(
            update.get("cli_session_id") is None
            for update in session.storage.updates
        ))

    async def test_retries_once_when_transport_not_ready(self):
        session = make_session()
        first = await session.ensure_client()
        first.query_error = CLIConnectionError("ProcessTransport is not ready for writing")
        factory_calls = []

        def factory():
            factory_calls.append(1)
            return "hello"

        await session._query_with_retry(factory)
        self.assertTrue(first.disconnected)
        self.assertEqual(len(FakeClient.instances), 2)
        self.assertIs(session.client, FakeClient.instances[1])
        self.assertEqual(FakeClient.instances[1].query_calls, ["hello"])
        self.assertEqual(len(factory_calls), 2)

    async def test_does_not_retry_after_partial_write(self):
        session = make_session()
        first = await session.ensure_client()
        first.query_error = CLIConnectionError("Failed to write to process stdin: broken pipe")
        with self.assertRaises(CLIConnectionError):
            await session._query_with_retry(lambda: "hello")
        self.assertEqual(len(FakeClient.instances), 1)
        self.assertEqual(first.query_calls, [])
        self.assertFalse(first.disconnected)

    async def test_close_detaches_before_disconnect(self):
        session = make_session()
        first = await session.ensure_client()
        first.disconnect_gate = asyncio.Event()

        close_task = asyncio.create_task(session.close())
        await asyncio.sleep(0)
        second = await session.ensure_client()
        self.assertIsNot(first, second)
        self.assertTrue(second.connected)

        first.disconnect_gate.set()
        await close_task
        self.assertTrue(first.disconnected)


if __name__ == "__main__":
    unittest.main()
