"""AgentService：会话管理、事件分发与工具编排。"""

import asyncio
import os
import shutil
import sqlite3
import threading
import time
import uuid

from claude_agent_sdk import HookMatcher, PermissionResultDeny

from src.account import is_superadmin

from . import events
from .approvals import ApprovalBroker
from .broker import AgentBroker
from .config import AgentConfig, ensure_dirs
from .file_proxy import FILE_PROXY_TOOLS
from .risk import RiskPolicy
from .session import AgentSession
from .storage import AgentStorage
from .tools import build_launcher_mcp
from .workspace import WorkspaceManager

SAFE_INTERNAL_TOOLS = {"ToolSearch"}


class AgentService:
    def __init__(self, process_manager):
        self.process_manager = process_manager
        self.config = AgentConfig()
        ensure_dirs(self.config)
        self.storage = AgentStorage(self.config.db_path)
        self._storages = {}
        self._storage_lock = threading.RLock()
        self._conversation_users = {}
        self._load_conversation_index()
        self._migrate_all_legacy()
        self.risk = RiskPolicy(self.config)
        self.workspace = WorkspaceManager(self.config, self.storage, process_manager)
        self.broker = None
        self.approvals = None
        self.semaphore = None
        self.sessions = {}
        self.active_turns = {}
        self._reaper = None
        self.started = False
        self.loop = None

    # ---------- lifecycle ----------
    async def start(self):
        if self.started:
            return
        loop = asyncio.get_running_loop()
        self.loop = loop
        self.broker = AgentBroker(loop)
        self.approvals = ApprovalBroker(self)
        self.workspace.broker = self.broker
        self.semaphore = asyncio.Semaphore(max(1, self.config.max_concurrent_turns))
        self.process_manager.register_notify(self._on_service_status)
        self.process_manager.register_log_callback(self._on_service_log)
        self._reaper = asyncio.create_task(self._reap_sessions())
        self.started = True

    async def shutdown(self):
        for task in list(self.active_turns.values()):
            if not task.done():
                task.cancel()
        for session in list(self.sessions.values()):
            try:
                await session.close()
            except Exception:
                pass
        self.sessions.clear()
        if self.approvals:
            for conversation_id in list(self.active_turns.keys()):
                self.approvals.deny_all(conversation_id)
        if self._reaper:
            self._reaper.cancel()
        for storage in list(self._storages.values()):
            try:
                storage.close()
            except Exception:
                pass
        self._storages.clear()
        try:
            self.storage.close()
        except Exception:
            pass
        self.started = False

    def shutdown_sync(self):
        if not self.started or self.loop is None:
            return
        try:
            future = asyncio.run_coroutine_threadsafe(self.shutdown(), self.loop)
            future.result(timeout=5)
        except Exception:
            pass
        self.started = False

    # ---------- per-user storage ----------
    def _load_conversation_index(self):
        paths = [self.config.db_path]
        if self.config.legacy_db_path and os.path.exists(self.config.legacy_db_path):
            paths.append(self.config.legacy_db_path)
        account_dir = os.path.join(self.config.project_root, "account")
        try:
            for name in os.listdir(account_dir):
                path = os.path.join(account_dir, name, "agent.db")
                if os.path.isfile(path):
                    paths.append(path)
        except OSError:
            pass
        for path in paths:
            try:
                conn = sqlite3.connect(path)
                try:
                    for conversation_id, username in conn.execute(
                            "SELECT id, username FROM conversations"):
                        if username:
                            self._conversation_users[conversation_id] = username
                finally:
                    conn.close()
            except Exception:
                continue

    def _migrate_all_legacy(self):
        legacy = self.config.legacy_db_path
        if not legacy or not os.path.exists(legacy):
            return
        account_dir = os.path.join(self.config.project_root, "account")
        usernames = set()
        try:
            conn = sqlite3.connect(legacy)
            try:
                for (name,) in conn.execute(
                        "SELECT DISTINCT username FROM conversations"):
                    if name:
                        usernames.add(name)
            finally:
                conn.close()
        except Exception:
            return

        migrated = True
        for name in usernames:
            if not os.path.isdir(os.path.join(account_dir, name)):
                continue
            try:
                self.storage_for(name)
            except Exception:
                migrated = False
        if not migrated:
            return

        archive_dir = os.path.dirname(self.config.db_path)
        try:
            os.makedirs(archive_dir, exist_ok=True)
            target = os.path.join(archive_dir, "legacy-agent.db")
            if not os.path.exists(target):
                for suffix in ("", "-wal", "-shm"):
                    source = legacy + suffix
                    if os.path.exists(source):
                        shutil.move(source, target + suffix)
            for path in (os.path.dirname(legacy),
                         os.path.dirname(os.path.dirname(legacy))):
                try:
                    os.rmdir(path)
                except OSError:
                    pass
        except Exception:
            pass

    def _known_usernames(self):
        account_dir = os.path.join(self.config.project_root, "account")
        result = []
        try:
            for name in os.listdir(account_dir):
                path = os.path.join(account_dir, name)
                if os.path.isdir(path) and name not in (".", "..") \
                        and os.path.basename(name) == name:
                    result.append(name)
        except OSError:
            pass
        return result

    def storage_for(self, username):
        name = str(username)
        with self._storage_lock:
            storage = self._storages.get(name)
            if storage is not None:
                return storage
            path = self.config.user_db_path(name)
            storage = AgentStorage(path)
            try:
                storage.migrate_legacy(self.config.legacy_db_path, name)
            except Exception:
                pass
            self._storages[name] = storage
            try:
                conn = sqlite3.connect(path)
                try:
                    for (conversation_id,) in conn.execute(
                            "SELECT id FROM conversations WHERE username=?", (name,)):
                        self._conversation_users[conversation_id] = name
                finally:
                    conn.close()
            except Exception:
                pass
            return storage

    def storage_for_conversation(self, conversation_id):
        username = self._conversation_users.get(conversation_id)
        if username:
            return self.storage_for(username)
        for name in self._known_usernames():
            try:
                storage = self.storage_for(name)
            except Exception:
                continue
            if storage.get_conversation(conversation_id) is not None:
                self._conversation_users[conversation_id] = name
                return storage
        return self.storage

    async def _reap_sessions(self):
        while True:
            await asyncio.sleep(60)
            now = time.time()
            for conversation_id, session in list(self.sessions.items()):
                if conversation_id in self.active_turns:
                    continue
                if now - session.last_used > self.config.idle_timeout_sec:
                    await session.close()
                    self.sessions.pop(conversation_id, None)

    # ---------- bridges ----------
    def _on_service_status(self, **kwargs):
        if self.broker:
            self.broker.publish_all_threadsafe(events.EV_SERVICE_UPDATED, kwargs)

    def _on_service_log(self, name, line):
        if self.broker:
            self.broker.publish_all_threadsafe(events.EV_SERVICE_LOG, {
                "service": name, "line": line,
            })

    # ---------- factories ----------
    def build_mcp_server(self, conversation_id, username):
        return build_launcher_mcp(self, conversation_id, username)

    def make_can_use_tool(self, conversation_id, username=None):
        async def callback(tool_name, input_data, context=None):
            try:
                admin = is_superadmin(username) if username is not None else True
            except Exception:
                admin = username is None
            if not admin:
                return PermissionResultDeny(
                    message="当前用户没有主机管理权限，只能对话和读取 WebDAV 目录"
                )
            return await self.approvals.can_use_tool(
                conversation_id, tool_name, input_data, context, admin=True
            )
        return callback

    def make_pre_tool_hook(self, conversation_id, username=None):
        def decision(value, reason):
            return {
                "hookSpecificOutput": {
                    "hookEventName": "PreToolUse",
                    "permissionDecision": value,
                    "permissionDecisionReason": reason,
                }
            }

        async def hook(input_data, tool_use_id=None, context=None):
            tool_name = (input_data or {}).get("tool_name") or ""
            tool_input = (input_data or {}).get("tool_input") or {}
            try:
                current_admin = is_superadmin(username) if username is not None else True
            except Exception:
                current_admin = username is None

            if not current_admin:
                # 普通用户只能使用只读 WebDAV 文件代理；真实路径由代理内部解析
                if tool_name in FILE_PROXY_TOOLS or tool_name in SAFE_INTERNAL_TOOLS:
                    return {}
                return decision("deny", "普通用户只能使用只读 WebDAV 文件工具，请新建对话")

            # SuperAdmin：整机访问；写操作/命令走审批，这里只硬拦高危命令
            if tool_name == "Bash":
                assessment = self.risk.assess_admin(tool_name, tool_input)
                if assessment.deny:
                    return decision("deny", assessment.reason)
            return {}
        return HookMatcher(matcher=None, hooks=[hook])

    # ---------- conversations ----------
    def create_conversation(self, username, title=None):
        storage = self.storage_for(username)
        conv = storage.create_conversation(
            username, title or "新对话", cwd=self.config.project_root,
            model=self.config.model,
        )
        self._conversation_users[conv["id"]] = username
        return conv

    def list_conversations(self, username):
        return self.storage_for(username).list_conversations(username)

    def get_history(self, username, conversation_id):
        storage = self.storage_for(username)
        conv = storage.get_conversation(conversation_id, username)
        if conv is None:
            raise ValueError("会话不存在")
        return {
            "conversation": conv,
            "messages": storage.get_messages(conversation_id),
            "tool_calls": storage.get_tool_calls(conversation_id),
            "pending_approvals": storage.get_pending_approvals(conversation_id),
        }

    def rename_conversation(self, username, conversation_id, title):
        storage = self.storage_for(username)
        conv = storage.get_conversation(conversation_id, username)
        if conv is None:
            raise ValueError("会话不存在")
        title = (title or "").strip()[:120] or "新对话"
        storage.update_conversation(conversation_id, title=title)
        return storage.get_conversation(conversation_id)

    def delete_conversation(self, username, conversation_id):
        storage = self.storage_for(username)
        conv = storage.get_conversation(conversation_id, username)
        if conv is None:
            raise ValueError("会话不存在")
        task = self.active_turns.get(conversation_id)
        if task and not task.done():
            task.cancel()
        session = self.sessions.pop(conversation_id, None)
        if session is not None:
            asyncio.create_task(session.close())
        if self.approvals:
            self.approvals.deny_all(conversation_id)
        storage.delete_conversation(conversation_id)
        self._conversation_users.pop(conversation_id, None)

    # ---------- turns ----------
    def _get_session(self, conversation):
        conversation_id = conversation["id"]
        session = self.sessions.get(conversation_id)
        if session is None:
            session = AgentSession(self, conversation)
            self.sessions[conversation_id] = session
        return session

    async def send_message(self, username, conversation_id, text):
        text = (text or "").strip()
        if not text:
            raise ValueError("消息为空")
        storage = self.storage_for(username)
        conv = storage.get_conversation(conversation_id, username)
        if conv is None:
            raise ValueError("会话不存在")
        current = self.active_turns.get(conversation_id)
        if current is not None and not current.done():
            raise RuntimeError("上一条消息仍在处理中")

        turn_id = uuid.uuid4().hex[:8]
        message = storage.add_message(
            conversation_id, "user", "text", {"text": text},
            turn_id=turn_id, complete=1,
        )
        if not conv.get("title") or conv["title"] == "新对话":
            title = text.replace("\n", " ").strip()[:30] or "新对话"
            storage.update_conversation(conversation_id, title=title)
            self.broker.publish_all(
                events.EV_CONVERSATION_UPDATED,
                storage.get_conversation(conversation_id),
            )
        self.broker.publish(conversation_id, events.EV_TURN_STARTED, {
            "turn_id": turn_id, "message_id": message["id"],
        })
        self.broker.publish(conversation_id, events.EV_MESSAGE, message)

        session = self._get_session(conv)
        task = asyncio.create_task(self._run_turn(session, text, turn_id))
        self.active_turns[conversation_id] = task

        def _cleanup(finished):
            if self.active_turns.get(conversation_id) is finished:
                self.active_turns.pop(conversation_id, None)
                session.last_used = time.time()

        task.add_done_callback(_cleanup)
        return {"turn_id": turn_id, "message": message}

    async def _run_turn(self, session, text, turn_id):
        status = "completed"
        conversation_id = session.conversation_id
        async with self.semaphore:
            try:
                result = await session.run_turn(text, turn_id)
                status = result.get("status") or "completed"
                if status == "error":
                    self._publish_result_error(conversation_id, result)
                    session.storage.update_conversation(
                        conversation_id,
                        last_error=(result.get("result") or result.get("subtype") or "error")[:500],
                    )
            except asyncio.CancelledError:
                status = "canceled"
            except Exception as e:
                status = "error"
                session.storage.update_conversation(conversation_id, last_error=str(e)[:500])
                self.broker.publish(conversation_id, events.EV_ERROR, {
                    "code": "AGENT_ERROR", "message": str(e), "retryable": True,
                })
            finally:
                self.broker.publish(conversation_id, events.EV_TURN_COMPLETE, {
                    "turn_id": turn_id, "status": status,
                })
                self.broker.publish(conversation_id, events.EV_STATUS, {"status": "idle"})

    def _publish_result_error(self, conversation_id, result):
        api_status = result.get("api_error_status")
        if api_status in (401, 403):
            code = "AUTH_FAILED"
            message = "Claude Code 鉴权失败，请检查 ccSwitch 里的 API Key / Base URL"
        elif api_status == 429:
            code = "RATE_LIMITED"
            message = "模型限流，请稍后再试"
        elif api_status:
            code = "API_ERROR"
            message = f"模型接口错误 (HTTP {api_status})"
        else:
            code = "AGENT_ERROR"
            message = result.get("subtype") or "本轮执行失败"
        self.broker.publish(conversation_id, events.EV_ERROR, {
            "code": code, "message": message, "retryable": code in ("RATE_LIMITED", "API_ERROR"),
            "details": result.get("errors"),
        })

    async def cancel_turn(self, username, conversation_id):
        storage = self.storage_for(username)
        conv = storage.get_conversation(conversation_id, username)
        if conv is None:
            raise ValueError("会话不存在")
        session = self.sessions.get(conversation_id)
        if session is not None:
            await session.cancel()
        task = self.active_turns.get(conversation_id)
        if task and not task.done():
            task.cancel()
        if self.approvals:
            self.approvals.deny_all(conversation_id)
        return True

    # ---------- services ----------
    async def service_action(self, username, name, action):
        if name not in self.process_manager.programs:
            raise ValueError("服务不存在")
        if action == "start":
            ok = await asyncio.to_thread(self.process_manager.start_process_by_name, name)
        elif action == "stop":
            ok = await asyncio.to_thread(self.process_manager.stop_process_by_name, name, 3)
        elif action == "restart":
            ok = await asyncio.to_thread(self.process_manager.restart_process_by_name, name)
        else:
            raise ValueError("未知操作")
        self.storage.audit(f"service_{action}", username, target=name,
                           result="ok" if ok else "failed")
        return {"name": name, "action": action, "ok": bool(ok)}

    def service_list(self):
        return [
            self.process_manager.get_service_snapshot(name)
            for name in list(self.process_manager.programs)
        ]

    # ---------- workspace ----------
    def host_zip(self, zip_path, name=None):
        return self.workspace.host_from_zip(zip_path, name)

    def host_git(self, url, name=None, branch=None):
        return self.workspace.clone_repo(url, name, branch)

    def install_workspace(self, slug):
        path = self.workspace.path_for(slug)
        detection = self.workspace.detect_project(path)
        return self.workspace.install_dependencies(path, detection)

    def create_workspace_service(self, slug):
        path = self.workspace.path_for(slug)
        detection = self.workspace.detect_project(path)
        port = self.workspace.allocate_port()
        entry = self.workspace.build_service_entry(slug, path, detection, port)
        if entry["name"] in self.process_manager.programs:
            raise ValueError(f"服务已存在: {entry['name']}")
        self.process_manager.add_program(entry)
        return entry

    def remove_workspace(self, slug):
        return self.workspace.remove_workspace(slug)
