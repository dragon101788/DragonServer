"""一个对话对应一个 Claude Code SDK 会话。"""

import asyncio
import json
import os
import time
import uuid

from claude_agent_sdk import (
    AssistantMessage,
    ClaudeAgentOptions,
    ClaudeSDKClient,
    RateLimitEvent,
    ResultMessage,
    StreamEvent,
    SystemMessage,
    TextBlock,
    ThinkingBlock,
    ToolResultBlock,
    ToolUseBlock,
    UserMessage,
)

from src.account import is_superadmin

from . import events
from .file_proxy import FILE_PROXY_TOOLS, build_user_file_mcp
from .prompts import build_agent_system_prompt
from .risk import AUTO_TOOLS


READ_ONLY_MCP = [
    "mcp__launcher__list_services",
    "mcp__launcher__get_service",
    "mcp__launcher__get_service_logs",
    "mcp__launcher__get_workspace_info",
    "mcp__launcher__get_runtime_status",
]


class AgentSession:
    def __init__(self, service, conversation):
        self.service = service
        self.config = service.config
        self.storage = service.storage_for(conversation["username"])
        self.broker = service.broker
        self.conversation_id = conversation["id"]
        self.username = conversation["username"]
        self.cli_session_id = conversation.get("cli_session_id")
        self.client = None
        self.turn_id = None
        self.last_used = time.time()
        self.cancelled = False
        self._blocks = {}
        self._streamed_text = False

    # ---------- client ----------
    def _options(self):
        service = self.service
        admin = is_superadmin(self.username)
        virtual_labels = []
        isolated = {}

        if admin:
            cwd = self.config.project_root
            add_dirs = [self.config.workspace_root]
            allowed = ["Read", "Glob", "Grep", *READ_ONLY_MCP]
            mcp_servers = {
                "launcher": service.build_mcp_server(self.conversation_id, self.username)
            }
            disallowed = list(self.config.disallowed_tools)
            service_names = [name for name in service.process_manager.programs.keys()]
            setting_sources = ["user"]
        else:
            roots = self.config.user_roots(self.username)
            virtual_labels = [label for label, _ in roots[1:]]
            cwd = self.config.agent_sandbox(self.username)
            add_dirs = []
            allowed = list(FILE_PROXY_TOOLS)
            mcp_servers = {"files": build_user_file_mcp(service, self.username)}
            disallowed = list(dict.fromkeys(list(self.config.disallowed_tools) + [
                "Read", "Glob", "Grep", "Bash", "Write", "Edit", "MultiEdit",
                "NotebookEdit", "WebFetch", "WebSearch", "Task", "BashOutput",
                "KillShell", "Skill",
            ]))
            service_names = []
            setting_sources = []
            env = dict(self.config.claude_env())
            env["CLAUDE_CONFIG_DIR"] = self.config.agent_config_dir(self.username)
            isolated = {"env": env, "plugins": [], "skills": []}

        append = build_agent_system_prompt(
            self.config, service_names, is_admin=admin,
            virtual_labels=virtual_labels,
        )
        options = ClaudeAgentOptions(
            cwd=cwd,
            add_dirs=add_dirs,
            setting_sources=setting_sources,
            strict_mcp_config=True,
            permission_mode="default",
            allowed_tools=allowed,
            disallowed_tools=disallowed,
            mcp_servers=mcp_servers,
            include_partial_messages=True,
            system_prompt={
                "type": "preset",
                "preset": "claude_code",
                "append": append,
                "snapshot": True,
            },
            max_turns=self.config.max_turns,
            can_use_tool=service.make_can_use_tool(self.conversation_id, self.username),
            hooks={"PreToolUse": [service.make_pre_tool_hook(self.conversation_id, self.username)]},
            resume=self.cli_session_id,
            **isolated,
        )
        if self.config.cli_path:
            options.cli_path = self.config.cli_path
        if self.config.model:
            options.model = self.config.model
        return options

    async def ensure_client(self):
        if self.client is not None:
            return
        try:
            self.client = ClaudeSDKClient(self._options())
            await self.client.connect()
        except Exception:
            if self.cli_session_id:
                # resume 失败时退化为新会话
                self.cli_session_id = None
                self.client = ClaudeSDKClient(self._options())
                await self.client.connect()
            else:
                raise

    async def close(self):
        if self.client is not None:
            try:
                await self.client.disconnect()
            except Exception:
                pass
            self.client = None

    # ---------- turn ----------
    async def run_turn(self, prompt, turn_id):
        self.turn_id = turn_id
        self.cancelled = False
        self.last_used = time.time()
        await self.ensure_client()
        self.broker.publish(self.conversation_id, events.EV_STATUS, {"status": "thinking"})
        await self.client.query(prompt)

        result = None
        async for message in self.client.receive_response():
            await self._handle_message(message, turn_id)
            if isinstance(message, ResultMessage):
                result = message
        self.broker.publish(self.conversation_id, events.EV_STATUS, {"status": "idle"})
        return self._result_to_dict(result)

    async def cancel(self):
        self.cancelled = True
        if self.client is not None:
            try:
                await self.client.interrupt()
            except Exception:
                pass

    # ---------- message handling ----------
    async def _handle_message(self, message, turn_id):
        if isinstance(message, SystemMessage):
            await self._handle_system(message)
            return
        if isinstance(message, StreamEvent):
            self._handle_stream(message)
            return
        if isinstance(message, AssistantMessage):
            await self._handle_assistant(message, turn_id)
            return
        if isinstance(message, UserMessage):
            await self._handle_user(message, turn_id)
            return
        if isinstance(message, RateLimitEvent):
            info = getattr(message, "rate_limit_info", None)
            self.broker.publish(self.conversation_id, events.EV_ERROR, {
                "code": "RATE_LIMITED", "message": "模型限流",
                "retryable": True, "details": str(info)[:500],
            })
            return
        if isinstance(message, ResultMessage):
            await self._handle_result(message)

    async def _handle_system(self, message):
        if message.subtype == "init":
            data = message.data or {}
            session_id = data.get("session_id")
            if session_id:
                self.cli_session_id = session_id
                self.storage.update_conversation(self.conversation_id, cli_session_id=session_id)
            model = data.get("model")
            self.broker.publish(self.conversation_id, events.EV_STATUS, {
                "status": "running", "model": model,
            })
            self._streamed_text = False
            self._blocks.clear()

    def _handle_stream(self, message):
        event = message.event or {}
        event_type = event.get("type")
        if event_type == "message_start":
            self._streamed_text = False
            self._blocks.clear()
            return
        index = event.get("index")
        if event_type == "content_block_start":
            block = event.get("content_block") or {}
            kind = block.get("type")
            if kind not in ("text", "thinking"):
                return
            self._blocks[index] = {
                "kind": kind, "text": "", "message_id": None, "last_save": 0.0,
            }
            return

        if event_type == "content_block_delta":
            block = self._blocks.get(index)
            if block is None:
                return
            delta = event.get("delta") or {}
            delta_type = delta.get("type")
            text = delta.get("text") if delta_type == "text_delta" else (
                delta.get("thinking") if delta_type == "thinking_delta" else None
            )
            if not text:
                return
            if block["message_id"] is None:
                draft = self.storage.add_message(
                    self.conversation_id, "assistant", block["kind"],
                    {"text": ""}, turn_id=self.turn_id, complete=0,
                )
                block["message_id"] = draft["id"]
                self.broker.publish(self.conversation_id, events.EV_BLOCK_START, {
                    "block_index": index, "kind": block["kind"],
                    "message_id": draft["id"], "seq": draft["seq"],
                })
            block["text"] += text
            if block["kind"] == "text":
                self._streamed_text = True
            now = time.time()
            if now - block["last_save"] > 2:
                block["last_save"] = now
                self.storage.update_message_content(block["message_id"], {"text": block["text"]})
            self.broker.publish(self.conversation_id, events.EV_DELTA, {
                "block_index": index, "kind": block["kind"], "delta": text,
                "message_id": block["message_id"],
            })
            return

        if event_type == "content_block_stop":
            block = self._blocks.pop(index, None)
            if block is None or block["message_id"] is None:
                return
            self.storage.update_message_content(
                block["message_id"], {"text": block["text"]}, complete=1
            )
            self.broker.publish(self.conversation_id, events.EV_BLOCK_STOP, {
                "block_index": index, "kind": block["kind"],
                "message_id": block["message_id"],
            })
            return

    async def _handle_assistant(self, message, turn_id):
        for block in message.content or []:
            if isinstance(block, TextBlock):
                if not self._streamed_text:
                    persisted = self.storage.add_message(
                        self.conversation_id, "assistant", "text",
                        {"text": block.text}, turn_id=turn_id, complete=1,
                    )
                    self.broker.publish(self.conversation_id, events.EV_MESSAGE, persisted)
                continue
            if isinstance(block, ThinkingBlock):
                continue
            if isinstance(block, ToolUseBlock):
                assessment = self.service.risk.assess(block.name, block.input)
                self.storage.upsert_tool_call(
                    self.conversation_id, turn_id, block.id, block.name,
                    block.input, status="running", risk_level=assessment.level,
                )
                self.broker.publish(self.conversation_id, events.EV_TOOL_USE, {
                    "tool_use_id": block.id, "name": block.name,
                    "input": block.input, "risk_level": assessment.level,
                    "turn_id": turn_id,
                })

    async def _handle_user(self, message, turn_id):
        content = message.content
        if not isinstance(content, list):
            return
        for block in content:
            if not isinstance(block, ToolResultBlock):
                continue
            raw = block.content
            if isinstance(raw, list):
                parts = []
                for item in raw:
                    if isinstance(item, dict) and item.get("type") == "text":
                        parts.append(item.get("text", ""))
                text = "\n".join(parts)
            else:
                text = str(raw or "")
            status = "error" if block.is_error else "done"
            self.storage.finish_tool_call(
                self.conversation_id, block.tool_use_id, result={"content": text},
                error=text if block.is_error else None, status=status,
            )
            self.broker.publish(self.conversation_id, events.EV_TOOL_RESULT, {
                "tool_use_id": block.tool_use_id,
                "is_error": bool(block.is_error),
                "content": text[-8000:],
                "status": status,
            })

    async def _handle_result(self, message):
        session_id = getattr(message, "session_id", None)
        if session_id:
            self.cli_session_id = session_id
            self.storage.update_conversation(self.conversation_id, cli_session_id=session_id)
        cost = getattr(message, "total_cost_usd", None) or 0
        if cost:
            conv = self.storage.get_conversation(self.conversation_id) or {}
            total = float(conv.get("total_cost_usd") or 0) + float(cost)
            self.storage.update_conversation(self.conversation_id, total_cost_usd=total)
        self.broker.publish(self.conversation_id, events.EV_USAGE, {
            "usage": getattr(message, "usage", None),
            "cost_usd": cost,
            "duration_ms": getattr(message, "duration_ms", None),
        })

    @staticmethod
    def _result_to_dict(message):
        if message is None:
            return {"status": "completed"}
        status = "completed"
        if getattr(message, "is_error", False):
            status = "error"
        if getattr(message, "subtype", "") in ("error_max_turns", "error_during_execution"):
            status = "error"
        return {
            "status": status,
            "subtype": getattr(message, "subtype", None),
            "is_error": bool(getattr(message, "is_error", False)),
            "api_error_status": getattr(message, "api_error_status", None),
            "result": getattr(message, "result", None),
            "errors": getattr(message, "errors", None),
            "session_id": getattr(message, "session_id", None),
        }
