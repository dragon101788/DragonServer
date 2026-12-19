"""AgentService：会话管理、事件分发与工具编排。"""

import asyncio
import json
import os
import re
import shutil
import sqlite3
import threading
import time
import uuid

from claude_agent_sdk import CLIConnectionError, HookMatcher, PermissionResultDeny

from src.account import can_use_ai_chat, is_superadmin

from . import events
from .agenda import AgendaService
from .approvals import ApprovalBroker
from .broker import AgentBroker
from .client_tools import CLIENT_MCP_TOOLS, ClientToolBridge, build_client_mcp
from .config import AgentConfig, ensure_dirs
from .file_proxy import FILE_PROXY_TOOLS
from .inbox import InboxService
from .risk import RiskPolicy
from .session import AgentSession
from .storage import AgentStorage
from .task_manager import TaskManager
from .tools import build_launcher_mcp
from .uploads import normalize_attachments, public_attachment
from .workspace import WorkspaceManager

SAFE_INTERNAL_TOOLS = {
    "ToolSearch", "AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "TodoWrite",
}
EFFORT_LEVELS = {"low", "medium", "high", "xhigh", "max"}

# 8805 重启 / 崩溃后自动续跑被中断的回合：提示词发给模型，通知文案写入聊天时间线。
AUTO_RESUME_PROMPT = (
    "服务已重启完成，请继续刚才中断的任务。"
    "刚才被中断的工具调用如果是在重启服务，说明重启已经完成，不要重复已完成的操作。"
)
AUTO_RESUME_NOTICE = "服务已重启，AI 已自动继续之前中断的任务。"
AUTO_RESUME_FAILED_NOTICE = "服务多次中断，已停止自动续跑，请手动发送消息继续。"


class AgentService:
    def __init__(self, process_manager, enable_task_manager=True):
        self.process_manager = process_manager
        self.enable_task_manager = bool(enable_task_manager)
        self.config = AgentConfig()
        ensure_dirs(self.config)
        self.storage = AgentStorage(self.config.db_path)
        inbox_path = self.config.resolve(
            self.config.cfg.get("inbox_db_path") or "log/agent/inbox.db"
        )
        self.inbox = InboxService(inbox_path, lambda: self.broker)
        agenda_path = self.config.resolve(
            self.config.cfg.get("agenda_db_path") or "log/agent/agenda.db"
        )
        self.agenda = AgendaService(
            agenda_path, lambda: self.broker, lambda: self.inbox
        )
        self._storages = {}
        self._storage_lock = threading.RLock()
        self._conversation_users = {}
        self.context_usage_cache = {}
        self._load_conversation_index()
        self._migrate_all_legacy()
        self.risk = RiskPolicy(self.config)
        self.workspace = WorkspaceManager(self.config, self.storage, process_manager)
        self.broker = None
        self.approvals = None
        self.client_tools = None
        self.semaphore = None
        self.sessions = {}
        self.active_turns = {}
        self._cancel_watchers = set()
        self._reaper = None
        self._agenda_loop = None
        self._agenda_wakeup = None
        self._resume_task = None
        self._shutting_down = False
        self.task_manager = None
        self._callbacks_registered = False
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
        self.client_tools = ClientToolBridge(self)
        self.workspace.broker = self.broker
        self.semaphore = asyncio.Semaphore(max(1, self.config.max_concurrent_turns))
        if self.enable_task_manager:
            try:
                self.task_manager = TaskManager(self)
                await self.task_manager.start()
            except Exception as exc:
                print(f"[agent] AI 任务管理器启动失败: {exc}")
                self.task_manager = None
        if not self._callbacks_registered:
            self.process_manager.register_notify(self._on_service_status)
            self.process_manager.register_log_callback(self._on_service_log)
            self._callbacks_registered = True
        try:
            self._prune_empty_conversations()
        except Exception as exc:
            print(f"[agent] 清理空会话失败: {exc}")
        self._reaper = asyncio.create_task(self._reap_sessions())
        self._agenda_wakeup = asyncio.Event()
        self.agenda.set_wakeup(self._agenda_wakeup)
        self._agenda_loop = asyncio.create_task(self._agenda_reminder_loop())
        self._shutting_down = False
        self.started = True
        self._resume_task = asyncio.create_task(self._resume_interrupted_turns())

    async def _agenda_reminder_loop(self):
        """按最近提醒时间精确休眠，到点即发；新增/修改提醒时立即唤醒。"""
        while True:
            timeout = 30.0
            try:
                count = self.agenda.process_due_reminders()
                if count:
                    print(f"[agenda] 已发送 {count} 条日历提醒")
                next_at = self.agenda.next_reminder_at()
                if next_at is not None:
                    timeout = max(0.05, min(30.0, (next_at - events.now_ms()) / 1000.0))
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                print(f"[agenda] 日历提醒检查失败: {exc}")
                timeout = 15.0
            try:
                await asyncio.wait_for(self._agenda_wakeup.wait(), timeout=timeout)
            except asyncio.TimeoutError:
                pass
            except asyncio.CancelledError:
                raise
            self._agenda_wakeup.clear()

    async def shutdown(self):
        # 先标记停机：正在运行的回合被取消时保留 active_turn_id，供重启后自动续跑。
        self._shutting_down = True
        if self._resume_task is not None and not self._resume_task.done():
            self._resume_task.cancel()
            try:
                await self._resume_task
            except (asyncio.CancelledError, Exception):
                pass
        self._resume_task = None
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
        if self._agenda_loop:
            self._agenda_loop.cancel()
        if self.task_manager is not None:
            try:
                await self.task_manager.stop()
            except Exception:
                pass
        for storage in list(self._storages.values()):
            try:
                storage.close()
            except Exception:
                pass
        self._storages.clear()
        try:
            self.inbox.close()
        except Exception:
            pass
        try:
            self.agenda.close()
        except Exception:
            pass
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

    def _prune_empty_conversations(self, retention_hours=24):
        """启动时清理长期没有任何消息的会话，避免列表被空草稿占满。"""
        storages = [self.storage]
        account_dir = os.path.join(self.config.project_root, "account")
        try:
            names = os.listdir(account_dir)
        except OSError:
            names = []
        for name in names:
            try:
                path = self.config.user_db_path(name)
            except Exception:
                continue
            if not os.path.isfile(path):
                continue
            try:
                storages.append(self.storage_for(name))
            except Exception:
                continue
        for storage in storages:
            try:
                for conversation_id in storage.prune_empty_conversations(retention_hours):
                    self._conversation_users.pop(conversation_id, None)
            except Exception:
                continue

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
                if session.is_turn_active() or session.has_background_tasks():
                    session.last_used = now
                    continue
                if now - session.last_used > self.config.idle_timeout_sec:
                    # 先摘掉再关闭：关闭过程中到达的新消息会创建新 session，
                    # 而不是复用正在 disconnect 的 client。
                    self.sessions.pop(conversation_id, None)
                    await session.close()

    # ---------- bridges ----------
    def _on_service_status(self, **kwargs):
        if self.broker:
            self.broker.publish_admins_threadsafe(events.EV_SERVICE_UPDATED, kwargs)
        task_manager = getattr(self, "task_manager", None)
        if task_manager is not None:
            task_manager.notify_status_threadsafe(kwargs)

    def _on_service_log(self, name, line):
        if self.broker:
            self.broker.publish_admins_threadsafe(events.EV_SERVICE_LOG, {
                "service": name, "line": line,
            })

    # ---------- factories ----------
    def build_mcp_server(self, conversation_id, username):
        return build_launcher_mcp(self, conversation_id, username)

    def build_calendar_mcp_server(self, username):
        from .calendar_tools import build_calendar_mcp

        return build_calendar_mcp(self, username)

    def build_client_mcp_server(self, conversation_id, username):
        return build_client_mcp(self, conversation_id, username)

    def make_can_use_tool(self, conversation_id, username=None):
        async def callback(tool_name, input_data, context=None):
            try:
                admin = is_superadmin(username) if username is not None else True
            except Exception:
                admin = username is None
            # 提问、计划模式、待办清单是对话内交互，普通用户也必须能用。
            if tool_name in SAFE_INTERNAL_TOOLS:
                return await self.approvals.can_use_tool(
                    conversation_id, tool_name, input_data, context, admin=admin
                )
            if not admin:
                # 普通用户可使用客户端 AI 工具（能力分级由 client_ai_caps 控制）与个人日历工具。
                from .calendar_tools import CALENDAR_MCP_TOOLS

                if tool_name in CALENDAR_MCP_TOOLS:
                    return await self.approvals.can_use_tool(
                        conversation_id, tool_name, input_data, context, admin=False
                    )
                if tool_name in CLIENT_MCP_TOOLS:
                    return await self.approvals.can_use_tool(
                        conversation_id, tool_name, input_data, context, admin=False
                    )
                return PermissionResultDeny(
                    message="当前用户没有主机管理权限，只能对话和使用 WebDAV 文件工具"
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
                # 普通用户只能使用 WebDAV 文件代理与个人日历工具；真实路径和读写边界由代理内部解析。
                # 写工具是否注册由用户级 file_write 开关决定，这里不额外放行其它工具。
                from .calendar_tools import CALENDAR_MCP_TOOLS

                if tool_name in FILE_PROXY_TOOLS or tool_name in SAFE_INTERNAL_TOOLS or \
                        tool_name in CLIENT_MCP_TOOLS or tool_name in CALENDAR_MCP_TOOLS:
                    return {}
                return decision("deny", "普通用户只能使用 WebDAV 文件工具，请新建对话")

            # SuperAdmin：整机访问；写操作/命令走审批，这里只硬拦高危命令
            if tool_name == "Bash":
                assessment = self.risk.assess_admin(tool_name, tool_input)
                if assessment.deny:
                    return decision("deny", assessment.reason)
            return {}
        return HookMatcher(matcher=None, hooks=[hook])

    # ---------- conversations ----------
    @staticmethod
    def _normalize_context_path(value):
        path = str(value or "").strip()
        if not path:
            return None
        if len(path) > 500:
            raise ValueError("目录路径过长")
        if not path.startswith("/"):
            path = "/" + path
        # 客户端来源的虚拟路径（/_device/D:/...、/_remote/...）允许盘符里的冒号；
        # 服务器 WebDAV 路径仍然禁止冒号。
        is_client_virtual = (
            path == "/_device"
            or path.startswith("/_device/")
            or path == "/_remote"
            or path.startswith("/_remote/")
        )
        parts = []
        for part in path.replace("\\", "/").split("/"):
            if part in ("", "."):
                continue
            if part == ".." or "\x00" in part:
                raise ValueError("非法目录路径")
            if ":" in part:
                if not (is_client_virtual and re.fullmatch(r"[A-Za-z]:", part)):
                    raise ValueError("非法目录路径")
            parts.append(part)
        return "/" + "/".join(parts)

    @staticmethod
    def _normalize_client_target(value):
        """会话创建时绑定的机器：空/None 表示服务器，local 表示当前电脑，否则为 P2P 设备 id。"""
        target = str(value or "").strip()
        if not target or target in ("server", "none"):
            return None
        if target == "local":
            return "local"
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", target):
            raise ValueError("非法客户端目标设备")
        return target

    @staticmethod
    def _normalize_client_dir(value):
        """目标客户端机器上的真实目录（Windows 盘符路径 / Android 路径 / UNC）。"""
        text = str(value or "").strip()
        if not text:
            return None
        if len(text) > 500:
            raise ValueError("客户端目录路径过长")
        if any(ord(ch) < 32 for ch in text):
            raise ValueError("非法客户端目录路径")
        return text

    def _cwd_for_context(self, username, context_path, client_target=None):
        """按会话绑定目录解析 AI 的服务器本机工作目录。"""
        if client_target:
            # 客户端目标：服务器工作目录与客户端目录无关，固定落在项目根/沙箱，
            # 避免把客户端的 D:\... 当作服务器路径。
            return self.config.project_root if is_superadmin(username) else self.config.agent_sandbox(username)
        if is_superadmin(username):
            if context_path:
                try:
                    from src.webdav.WebdavService import get_full_path_for_user

                    candidate = get_full_path_for_user(username, context_path)
                    if os.path.isdir(candidate):
                        return candidate
                except Exception:
                    # 路径不可用时退回项目根目录；context_path 仍会作为提示传给模型。
                    pass
            return self.config.project_root
        # 普通用户的文件工具走 WebDAV 虚拟路径；不要把主机路径写进会话。
        return self.config.agent_sandbox(username)

    def create_conversation(self, username, title=None, context_path=None, client_target=None,
                            client_dir=None):
        context_path = self._normalize_context_path(context_path)
        client_target = self._normalize_client_target(client_target)
        client_dir = self._normalize_client_dir(client_dir) if client_target else None
        cwd = self._cwd_for_context(username, context_path, client_target)
        storage = self.storage_for(username)
        conv = storage.create_conversation(
            username, title or "新对话", cwd=cwd, context_path=context_path,
            # 空值表示跟随用户默认权限（设置页里配置）。
            model=None, permission_mode=None, client_target=client_target,
            client_dir=client_dir,
        )
        self._conversation_users[conv["id"]] = username
        self._decorate_conversation(conv, storage)
        return conv

    def _decorate_conversation(self, conv, storage=None):
        """给会话补上运行状态和消息数，供前端会话列表显示与过滤。"""
        if not conv:
            return conv
        conversation_id = conv.get("id")
        if storage is None:
            storage = self.storage_for_conversation(conversation_id)
        try:
            conv["message_count"] = storage.count_messages(conversation_id)
        except Exception:
            pass
        try:
            conv["background_tasks_running"] = int(
                storage.count_running_background_tasks(conversation_id) or 0
            )
        except Exception:
            conv["background_tasks_running"] = 0
        raw_usage = conv.pop("last_usage_json", None)
        if raw_usage:
            try:
                conv["last_usage"] = json.loads(raw_usage)
            except (TypeError, ValueError):
                pass
        task = self.active_turns.get(conversation_id)
        session = self.sessions.get(conversation_id)
        running = bool(task is not None and not task.done()) or bool(
            session is not None and session.is_turn_active()
        )
        conv["running"] = running
        if not running:
            conv["waiting_approval"] = False
            return conv
        try:
            conv["waiting_approval"] = bool(
                storage.get_pending_approvals(conversation_id)
            )
        except Exception:
            conv["waiting_approval"] = False
        return conv

    def on_background_tasks_changed(self, conversation_id):
        """后台任务开始/结束时刷新会话列表中的运行中任务数量。"""
        try:
            storage = self.storage_for_conversation(conversation_id)
            conv = storage.get_conversation(conversation_id)
            if not conv:
                return
            self._decorate_conversation(conv, storage)
            username = conv.get("username")
            if username and self.broker:
                self.broker.publish_user(
                    username, events.EV_CONVERSATION_UPDATED, conv
                )
        except Exception:
            pass

    def list_conversations(self, username):
        storage = self.storage_for(username)
        items = storage.list_conversations(username)
        for item in items:
            self._decorate_conversation(item, storage)
        return items

    def get_history(self, username, conversation_id):
        storage = self.storage_for(username)
        conv = storage.get_conversation(conversation_id, username)
        if conv is None:
            raise ValueError("会话不存在")
        self._decorate_conversation(conv, storage)
        return {
            "conversation": conv,
            "messages": storage.get_messages(conversation_id),
            "tool_calls": storage.get_tool_calls(conversation_id),
            "background_tasks": storage.list_background_tasks(conversation_id),
            "pending_approvals": storage.get_pending_approvals(conversation_id),
            "approvals": storage.get_approvals(conversation_id),
            "context_usage": self.context_usage_cache.get(conversation_id),
            # 最近一轮用量：前端加载历史时恢复底部用量行。
            "last_usage": conv.get("last_usage"),
        }

    async def update_conversation_settings(self, username, conversation_id, fields):
        storage = self.storage_for(username)
        conv = storage.get_conversation(conversation_id, username)
        if conv is None:
            raise ValueError("会话不存在")
        current = self.active_turns.get(conversation_id)
        active = current is not None and not current.done()
        if not isinstance(fields, dict):
            raise ValueError("参数错误")

        old_mode = (conv.get("permission_mode") or "default").lower()
        old_plan = bool(conv.get("plan_mode"))
        old_target = conv.get("client_target") or None
        old_context = conv.get("context_path") or None
        old_client_dir = conv.get("client_dir") or None
        context_changed = False
        client_dir_changed = False
        updates = {}
        if "permission_mode" in fields:
            raw = fields.get("permission_mode")
            value = "" if raw is None else str(raw).strip().lower()
            if value in ("", "default"):
                # 清空显式模式，跟随用户默认权限。
                updates["permission_mode"] = None
            elif value in ("standard", "auto", "bypass"):
                updates["permission_mode"] = value
            else:
                raise ValueError("非法权限模式")
        if "plan_mode" in fields:
            value = fields.get("plan_mode")
            updates["plan_mode"] = 1 if value in (True, 1, "1", "true", "on") else 0
        if "client_target" in fields:
            value = str(fields.get("client_target") or "").strip()
            if value in ("", "server", "none"):
                # 目标切回服务器（不绑定客户端）。
                updates["client_target"] = None
            elif value == "local":
                updates["client_target"] = "local"
            elif re.fullmatch(r"[A-Za-z0-9_-]{1,64}", value):
                updates["client_target"] = value
            else:
                raise ValueError("非法客户端目标设备")
        if "context_path" in fields:
            raw = fields.get("context_path")
            value = "" if raw is None else str(raw).strip()
            normalized = self._normalize_context_path(value)
            if normalized != old_context:
                updates["context_path"] = normalized
                context_changed = True
        if "client_dir" in fields:
            normalized_dir = self._normalize_client_dir(fields.get("client_dir"))
            if normalized_dir != old_client_dir:
                updates["client_dir"] = normalized_dir
                client_dir_changed = True
        final_target = updates.get("client_target", old_target)
        final_context = updates.get("context_path", old_context)
        if final_target is None:
            # 服务器目标不保留客户端目录，避免切回服务器后仍把客户端路径提示给模型。
            if old_client_dir is not None or updates.get("client_dir"):
                updates["client_dir"] = None
            final_client_dir = None
        else:
            final_client_dir = updates.get("client_dir", old_client_dir)
        if "context_path" in fields or "client_target" in fields or "client_dir" in fields:
            # 绑定目录/目标机器变化时同步 AI 的服务器本机工作目录。
            new_cwd = self._cwd_for_context(username, final_context, final_target)
            if new_cwd != (conv.get("cwd") or None):
                updates["cwd"] = new_cwd
        if final_client_dir != old_client_dir:
            client_dir_changed = True
        if "effort" in fields:
            value = fields.get("effort")
            if value in (None, "", "default"):
                updates["effort"] = None
            elif str(value).lower() in EFFORT_LEVELS:
                updates["effort"] = str(value).lower()
            else:
                raise ValueError("非法推理深度")
        if "model" in fields:
            value = fields.get("model")
            if value in (None, ""):
                updates["model"] = None
            else:
                value = str(value).strip()
                if not re.fullmatch(r"[A-Za-z0-9._:/\[\]@-]{1,120}", value):
                    raise ValueError("非法模型名称")
                updates["model"] = value
        if updates:
            storage.update_conversation(conversation_id, **updates)
        conv = storage.get_conversation(conversation_id)
        new_mode = (conv.get("permission_mode") or "default").lower()
        if new_mode != old_mode:
            storage.audit(
                "permission_mode_changed", username,
                conversation_id=conversation_id,
                detail={"from": old_mode, "to": new_mode},
            )
        new_plan = bool(conv.get("plan_mode"))
        if new_plan != old_plan:
            storage.audit(
                "plan_mode_changed", username,
                conversation_id=conversation_id,
                detail={"from": old_plan, "to": new_plan},
            )
        new_target = conv.get("client_target") or None
        if new_target != old_target:
            storage.audit(
                "client_target_changed", username,
                conversation_id=conversation_id,
                detail={"from": old_target or "server", "to": new_target or "server"},
            )
        if context_changed:
            storage.audit(
                "context_path_changed", username,
                conversation_id=conversation_id,
                detail={"from": old_context, "to": conv.get("context_path") or None},
            )
        if client_dir_changed:
            storage.audit(
                "client_dir_changed", username,
                conversation_id=conversation_id,
                detail={"from": old_client_dir, "to": conv.get("client_dir") or None},
            )
        session = self.sessions.get(conversation_id)
        if session is not None and (
            new_target != old_target or context_changed or client_dir_changed
        ):
            session.mark_stale()
        if session is not None:
            # 权限模式由审批回调每次从 DB 读取，可立即生效；
            # 模型/推理深度需要重建 SDK client，当前回合/后台任务结束后再应用。
            await session.refresh_from_conversation(
                conv, defer=active or session.has_background_tasks()
            )
        self._decorate_conversation(conv, storage)
        self.broker.publish(conversation_id, events.EV_CONVERSATION_UPDATED, conv)
        return conv

    def clear_plan_mode(self, conversation_id):
        """计划获批后退出计划模式：持久化状态并让会话下一回合重建 client。"""
        storage = self.storage_for_conversation(conversation_id)
        conv = storage.get_conversation(conversation_id)
        if not conv or not bool(conv.get("plan_mode")):
            return
        storage.update_conversation(conversation_id, plan_mode=0)
        updated = storage.get_conversation(conversation_id)
        session = self.sessions.get(conversation_id)
        if session is not None:
            session.mark_stale()
        self._decorate_conversation(updated, storage)
        username = updated.get("username")
        if username:
            self.broker.publish_user(username, events.EV_CONVERSATION_UPDATED, updated)

    def apply_user_settings(self, username):
        """用户默认模型/推理变化后，已有会话下一回合重建 SDK client。"""
        for conversation_id, session in list(self.sessions.items()):
            if getattr(session, "username", None) != username:
                continue
            session.mark_stale()

    async def apply_user_prompt(self, username):
        """用户提示词保存后，让该用户的会话在下一回合重建 SDK client 以生效。"""
        for conversation_id, session in list(self.sessions.items()):
            if getattr(session, "username", None) != username:
                continue
            turn = self.active_turns.get(conversation_id)
            defer = (
                (turn is not None and not turn.done())
                or session.has_background_tasks()
            )
            try:
                await session.refresh_from_conversation(session.conversation, defer=defer)
            except Exception:
                # 会话状态异常时标记为陈旧，下次 ensure_client 再重建。
                session._client_stale = True

    def rename_conversation(self, username, conversation_id, title):
        storage = self.storage_for(username)
        conv = storage.get_conversation(conversation_id, username)
        if conv is None:
            raise ValueError("会话不存在")
        title = (title or "").strip()[:120] or "新对话"
        # 用户手动改过标题后，不再用 AI 标题覆盖。
        storage.update_conversation(conversation_id, title=title, title_auto=0)
        updated = storage.get_conversation(conversation_id)
        return self._decorate_conversation(updated, storage)

    def delete_conversation(self, username, conversation_id):
        storage = self.storage_for(username)
        conv = storage.get_conversation(conversation_id, username)
        if conv is None:
            raise ValueError("会话不存在")
        task = self.active_turns.get(conversation_id)
        session = self.sessions.get(conversation_id)
        # 运行中的会话允许继续执行；删除会中断回合并丢失结果，先让用户等它结束或手动停止。
        if task is not None and not task.done():
            raise RuntimeError("会话正在运行，结束后才能删除")
        if session is not None and (
                session.is_turn_active() or session.has_background_tasks()):
            raise RuntimeError("会话有后台任务运行中，结束后才能删除")
        session = self.sessions.pop(conversation_id, None)
        if session is not None:
            asyncio.create_task(session.close())
        if self.approvals:
            self.approvals.deny_all(conversation_id)
        storage.delete_conversation(conversation_id)
        self._conversation_users.pop(conversation_id, None)
        self.context_usage_cache.pop(conversation_id, None)

    # ---------- turns ----------
    def _get_session(self, conversation):
        conversation_id = conversation["id"]
        session = self.sessions.get(conversation_id)
        if session is None:
            session = AgentSession(self, conversation)
            self.sessions[conversation_id] = session
        return session

    def _clear_active_turn(self, conversation_id, turn_id=None):
        """回合正常结束 / 用户取消后清除运行标记；停机时不调用以保留续跑标记。"""
        try:
            storage = self.storage_for_conversation(conversation_id)
            conv = storage.get_conversation(conversation_id)
            if not conv:
                return
            active = conv.get("active_turn_id")
            if not active:
                return
            if turn_id is not None and active != turn_id:
                return
            storage.update_conversation(conversation_id, active_turn_id=None)
        except Exception:
            pass

    def _auto_resume_settings(self):
        cfg = self.config.cfg

        def number(key, default):
            try:
                value = cfg.get(key, default)
                return float(value) if value is not None else float(default)
            except (TypeError, ValueError):
                return float(default)

        max_age_ms = int(max(0.0, number("auto_resume_max_age_hours", 24)) * 3_600_000)
        max_chain = max(1, int(number("auto_resume_max_chain", 20)))
        delay = max(0.0, number("auto_resume_delay_sec", 2.0))
        return max_age_ms, max_chain, delay

    def _collect_interrupted_turns(self, max_age_ms=None):
        """收集所有用户库中因进程中断而遗留 active_turn_id 的会话。"""
        results = []
        seen = set()

        def collect(storage, fallback_username=None):
            try:
                rows = storage.list_interrupted_turns(max_age_ms)
            except Exception:
                return
            for row in rows:
                conversation_id = row.get("id")
                username = row.get("username") or fallback_username
                if not conversation_id or not username or conversation_id in seen:
                    continue
                seen.add(conversation_id)
                results.append((username, row))

        collect(self.storage)
        names = set(self._known_usernames())
        names.update(getattr(self, "_conversation_users", {}).values())
        for name in sorted(names):
            if not name:
                continue
            if name in self._storages:
                collect(self._storages[name], name)
                continue
            try:
                path = self.config.user_db_path(name)
            except Exception:
                continue
            if not os.path.isfile(path):
                continue
            try:
                collect(self.storage_for(name), name)
            except Exception:
                continue
        results.sort(key=lambda item: int(item[1].get("updated_at") or 0))
        return results

    async def _resume_interrupted_turns(self):
        """8805 重启后自动把被中断的回合接着跑，代替用户手动发“重启完成”。"""
        try:
            max_age_ms, max_chain, delay = self._auto_resume_settings()
            if delay:
                await asyncio.sleep(delay)
            if self._shutting_down:
                return
            candidates = self._collect_interrupted_turns(max_age_ms)
            for username, conv in candidates:
                if self._shutting_down:
                    return
                conversation_id = conv.get("id")
                try:
                    if not can_use_ai_chat(username):
                        storage = self.storage_for_conversation(conversation_id)
                        storage.update_conversation(conversation_id, active_turn_id=None)
                        continue
                    storage = self.storage_for(username)
                    fresh = storage.get_conversation(conversation_id, username)
                    if not fresh or not fresh.get("active_turn_id"):
                        continue
                    if conversation_id in self.active_turns:
                        continue
                    chain = int(fresh.get("auto_resume_chain") or 0)
                    if chain >= max_chain:
                        notice = storage.add_message(
                            conversation_id, "system", "notice",
                            {"text": AUTO_RESUME_FAILED_NOTICE},
                            turn_id=fresh.get("active_turn_id"), complete=1,
                        )
                        self.broker.publish(conversation_id, events.EV_MESSAGE, notice)
                        storage.update_conversation(conversation_id, active_turn_id=None)
                        continue
                    storage.update_conversation(
                        conversation_id, auto_resume_chain=chain + 1
                    )
                    await self.send_message(
                        username, conversation_id, AUTO_RESUME_PROMPT,
                        auto_resume=True,
                    )
                    print(
                        f"[agent] 服务重启后已自动继续会话 "
                        f"{username}/{conversation_id}"
                    )
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    print(
                        f"[agent] 自动继续会话失败 {conversation_id}: {exc}"
                    )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            print(f"[agent] 自动继续会话检查失败: {exc}")

    async def send_message(self, username, conversation_id, text, attachments=None,
                           auto_resume=False):
        text = (text or "").strip()
        try:
            admin = is_superadmin(username)
        except Exception:
            admin = False
        normalized = normalize_attachments(
            self.config, username, attachments, is_admin=admin
        )
        if not text and not normalized:
            raise ValueError("消息为空")
        storage = self.storage_for(username)
        conv = storage.get_conversation(conversation_id, username)
        if conv is None:
            raise ValueError("会话不存在")
        current = self.active_turns.get(conversation_id)
        if current is not None and not current.done():
            raise RuntimeError("上一条消息仍在处理中")
        existing_session = self.sessions.get(conversation_id)
        if existing_session is not None and existing_session.is_turn_active():
            raise RuntimeError("上一条消息仍在处理中")

        public = [public_attachment(item) for item in normalized]
        content = {"text": text}
        if public:
            content["attachments"] = public

        turn_id = uuid.uuid4().hex[:8]
        # 先落库运行标记：进程在回合中被重启/崩溃后，启动时可据此自动续跑。
        marker = {"active_turn_id": turn_id}
        if not auto_resume:
            marker["auto_resume_chain"] = 0
        storage.update_conversation(conversation_id, **marker)
        message = storage.add_message(
            conversation_id,
            "system" if auto_resume else "user",
            "notice" if auto_resume else "text",
            {"text": AUTO_RESUME_NOTICE} if auto_resume else content,
            turn_id=turn_id, complete=1,
        )
        if not auto_resume and (not conv.get("title") or conv["title"] == "新对话"):
            title = text.replace("\n", " ").strip()[:30]
            if not title and public:
                title = public[0].get("name", "")[:30]
            title = title or "新对话"
            storage.update_conversation(conversation_id, title=title)
            self.broker.publish(
                conversation_id,
                events.EV_CONVERSATION_UPDATED,
                self._decorate_conversation(
                    storage.get_conversation(conversation_id), storage
                ),
            )
        self.broker.publish(conversation_id, events.EV_TURN_STARTED, {
            "turn_id": turn_id, "message_id": message["id"],
        })
        self.broker.publish(conversation_id, events.EV_MESSAGE, message)

        session = self._get_session(conv)
        # 立即刷新活跃时间，避免刚拿到 session 就被空闲回收线程判定为过期。
        session.last_used = time.time()
        context_path = str(conv.get("context_path") or "").strip()
        client_target = str(conv.get("client_target") or "").strip()
        client_dir = str(conv.get("client_dir") or "").strip()
        if client_target and client_target not in ("server", "none"):
            # 客户端目标：把目标电脑上的真实目录告诉模型；没有真实目录时
            # 退回设备视图路径（例如 P2P 共享），不要再冒充服务器 WebDAV 目录。
            if client_dir:
                ai_text = f"当前客户端目录：{client_dir}\n{text}"
            elif context_path:
                ai_text = f"当前客户端目录（设备视图路径）：{context_path}\n{text}"
            else:
                ai_text = text
        else:
            ai_text = f"当前目录：{context_path}\n{text}" if context_path else text
        task = asyncio.create_task(
            self._run_turn(session, ai_text, turn_id, normalized)
        )
        self.active_turns[conversation_id] = task

        def _cleanup(finished):
            if self.active_turns.get(conversation_id) is finished:
                self.active_turns.pop(conversation_id, None)
                session.last_used = time.time()
            if not self._shutting_down:
                self._clear_active_turn(conversation_id, turn_id)

        task.add_done_callback(_cleanup)
        return {"turn_id": turn_id, "message": message}

    async def _run_turn(self, session, text, turn_id, attachments=None):
        status = "completed"
        conversation_id = session.conversation_id
        async with self.semaphore:
            try:
                result = await session.run_turn(text, turn_id, attachments)
                status = result.get("status") or "completed"
                if status == "error" and getattr(session, "cancelled", False):
                    # 用户主动停止时 CLI 返回 error_during_execution，按“已取消”处理，
                    # 不弹错误提示、不记录 last_error。
                    status = "canceled"
                if status == "error":
                    self._publish_result_error(conversation_id, result)
                    session.storage.update_conversation(
                        conversation_id,
                        last_error=(result.get("result") or result.get("subtype") or "error")[:500],
                    )
            except asyncio.CancelledError:
                status = "canceled"
            except Exception as e:
                if getattr(session, "cancelled", False):
                    # 中断过程中抛出的传输层错误同样视为用户停止。
                    status = "canceled"
                else:
                    status = "error"
                    if isinstance(e, CLIConnectionError):
                        # 自动重连也失败时才走到这里；给用户可读提示，不回传 SDK 原始英文。
                        text = (
                            "AI 会话连接已中断，已尝试自动重连；"
                            "请重新发送这条消息（上下文会自动恢复）。"
                        )
                    else:
                        text = str(e)
                    session.storage.update_conversation(conversation_id, last_error=text[:500])
                    self.broker.publish(conversation_id, events.EV_ERROR, {
                        "code": "AGENT_ERROR", "message": text, "retryable": True,
                    })
            finally:
                # 记录这一轮的用户消息 UUID / 会话，用于回退文件和对话。
                if not self._shutting_down:
                    self._clear_active_turn(conversation_id, turn_id)
                if session.cli_session_id:
                    try:
                        user_uuid = await session.resolve_user_uuid()
                    except Exception:
                        user_uuid = None
                    if user_uuid:
                        session.storage.save_turn_checkpoint(
                            conversation_id,
                            turn_id,
                            session.cli_session_id,
                            session.work_cwd,
                            user_uuid,
                        )
                await self.publish_context_usage(conversation_id)
                # CLI 会在回合结束后异步生成 ai-title，稍等再读取更新列表标题。
                if session.cli_session_id:
                    asyncio.create_task(self._refresh_ai_title(session))
                self.broker.publish(conversation_id, events.EV_TURN_COMPLETE, {
                    "turn_id": turn_id, "status": status,
                })
                self.broker.publish(conversation_id, events.EV_STATUS, {"status": "idle"})

    async def _refresh_ai_title(self, session, delay=2.0):
        """等 CLI 写完 ai-title 后同步到会话标题；失败不影响对话。"""
        await asyncio.sleep(delay)
        try:
            await self._apply_ai_title(session)
        except Exception:
            pass

    @staticmethod
    def _title_is_auto(conv):
        """判断标题是否仍是自动生成的占位标题（路径名 / 新对话）。"""
        if conv.get("title_auto"):
            return True
        title = str(conv.get("title") or "").strip()
        if not title or title == "新对话":
            return True
        context_path = str(conv.get("context_path") or "").strip().rstrip("/")
        segment = context_path.rsplit("/", 1)[-1] if context_path else ""
        # 旧版本用当前目录名作为初始标题，这类会话也允许改成 AI 标题。
        return bool(segment) and title == segment

    async def _apply_ai_title(self, session):
        conversation_id = session.conversation_id
        conv = session.storage.get_conversation(conversation_id)
        if not conv or not self._title_is_auto(conv):
            return
        title = await session.ai_title()
        if not title:
            return
        # 读取期间用户可能已经手动改名，再确认一次。
        current = session.storage.get_conversation(conversation_id)
        if (not current or not self._title_is_auto(current)
                or current.get("title") == title):
            return
        session.storage.update_conversation(conversation_id, title=title, title_auto=1)
        updated = self._decorate_conversation(
            session.storage.get_conversation(conversation_id), session.storage
        )
        # 用 publish_user：标题变化要更新侧边栏列表，即使当前没订阅该会话。
        self.broker.publish_user(
            updated.get("username") or session.username,
            events.EV_CONVERSATION_UPDATED,
            updated,
        )

    async def rewind_conversation(self, username, conversation_id, message_id=None,
                                  turn_id=None):
        """回退到某个用户轮次之前：恢复文件、截断对话，并让下一轮从该点 fork。"""
        storage = self.storage_for(username)
        conv = storage.get_conversation(conversation_id, username)
        if conv is None:
            raise ValueError("会话不存在")
        active = self.active_turns.get(conversation_id)
        if active is not None and not active.done():
            raise RuntimeError("当前回合仍在进行，结束后再回退")
        running_session = self.sessions.get(conversation_id)
        if running_session is not None and (
                running_session.is_turn_active()
                or running_session.has_background_tasks()):
            raise RuntimeError("会话有后台任务运行中，结束后再回退")

        target = None
        if message_id is not None:
            try:
                message_id = int(message_id)
            except (TypeError, ValueError):
                raise ValueError("消息 ID 非法")
            target = storage.get_message(conversation_id, message_id)
        elif turn_id:
            target = next(
                (item for item in storage.get_messages(conversation_id)
                 if item.get("turn_id") == turn_id and item.get("role") == "user"),
                None,
            )
        else:
            target = storage.get_last_user_message(conversation_id)
        if target is None or target.get("role") != "user":
            raise ValueError("找不到要回退的用户消息")

        turn = target.get("turn_id")
        if not turn:
            raise ValueError("这一轮没有可回退的检查点")
        checkpoint = storage.get_turn_checkpoint(conversation_id, turn)
        if not checkpoint:
            raise ValueError("这一轮没有可回退的检查点（旧会话或本轮未开始）")

        session = self._get_session(conv)
        checkpoint_session = checkpoint.get("cli_session_id")
        checkpoint_cwd = checkpoint.get("cwd") or None
        # 先确认会话记录可回退，再恢复文件：否则记录缺失时会出现
        # “文件已回滚、对话却保留”的不一致状态。
        found, keep_uuid = await session.find_keep_entry(
            checkpoint_session, checkpoint.get("user_uuid"), checkpoint_cwd
        )
        if not found:
            raise RuntimeError("找不到这一轮的会话记录，无法回退会话")

        try:
            await session.rewind_files(
                checkpoint_session, checkpoint.get("user_uuid"), checkpoint_cwd
            )
        except Exception as error:
            raise RuntimeError(f"回退文件失败：{error}") from error

        try:
            self.approvals.deny_all(conversation_id)
        except Exception:
            pass
        storage.truncate_from_seq(conversation_id, int(target["seq"]))

        if keep_uuid:
            storage.update_conversation(
                conversation_id,
                cli_session_id=checkpoint_session,
                resume_at=keep_uuid,
                resume_drops_turn=checkpoint.get("user_uuid"),
                last_error=None,
                active_turn_id=None,
                auto_resume_chain=0,
            )
        else:
            # 回退的是第一轮：下一轮直接开新会话。
            storage.update_conversation(
                conversation_id,
                cli_session_id=None,
                resume_at=None,
                resume_drops_turn=None,
                last_error=None,
                active_turn_id=None,
                auto_resume_chain=0,
            )

        old = self.sessions.pop(conversation_id, None)
        if old is not None and old is not session:
            try:
                await old.close()
            except Exception:
                pass
        try:
            await session.close()
        except Exception:
            pass
        self.context_usage_cache.pop(conversation_id, None)

        updated = self._decorate_conversation(
            storage.get_conversation(conversation_id), storage
        )
        self.broker.publish(conversation_id, events.EV_CONVERSATION_UPDATED, updated)
        self.broker.publish(conversation_id, events.EV_STATUS, {"status": "idle"})
        storage.audit(
            "agent_rewind",
            username,
            conversation_id,
            target=turn,
            detail={
                "message_id": target.get("id"),
                "session_id": checkpoint_session,
                "keep": keep_uuid,
            },
        )
        content = target.get("content") or {}
        return {
            "conversation": updated,
            "messages": storage.get_messages(conversation_id),
            "tool_calls": storage.get_tool_calls(conversation_id),
            "background_tasks": storage.list_background_tasks(conversation_id),
            "approvals": storage.get_approvals(conversation_id),
            "text": content.get("text") or "",
            "turn_id": turn,
        }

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
        task = self.active_turns.get(conversation_id)
        # 用户主动停止：立刻清除续跑标记，避免之后重启时自动接着跑。
        if conv.get("active_turn_id"):
            storage.update_conversation(
                conversation_id, active_turn_id=None, auto_resume_chain=0
            )
        if task and not task.done():
            if session is not None:
                await session.cancel()
            # 先让中断结果自然收尾，而不是立刻 task.cancel()：
            # 1) _run_turn 的 finally 需要消费完消息，才能拿到 cli_session_id 和
            #    用户消息 UUID 写入回退检查点，否则停止后的这一轮无法回退；
            # 2) 被中断的 ResultMessage 若没被本轮消费，会泄漏到下一轮，让下一轮
            #    刚发出就带着 error_during_execution 结束。
            watcher = asyncio.create_task(
                self._watch_cancel(task, session, conversation_id)
            )
            self._cancel_watchers.add(watcher)
            watcher.add_done_callback(self._cancel_watchers.discard)
        elif session is not None and session.is_turn_active():
            # 后台任务完成后的自动续轮没有对应的 active_turns 任务，直接中断。
            await session.cancel()
        if self.approvals:
            self.approvals.deny_all(conversation_id)
        if self.client_tools is not None:
            self.client_tools.cancel_conversation(conversation_id)
        return True

    async def stop_background_task(self, username, conversation_id, task_id):
        storage = self.storage_for(username)
        conv = storage.get_conversation(conversation_id, username)
        if conv is None:
            raise ValueError("会话不存在")
        task = storage.get_background_task(conversation_id, str(task_id))
        if task is None:
            raise ValueError("后台任务不存在")
        if storage.is_terminal_task_status(task.get("status")):
            raise RuntimeError("后台任务已结束")
        session = self.sessions.get(conversation_id)
        if session is None:
            raise RuntimeError("会话未连接，无法停止后台任务")
        await session.stop_task(str(task_id))
        storage.audit(
            "background_task_stop", username, conversation_id,
            target=str(task_id), result="requested",
        )
        return {"task_id": str(task_id), "stopping": True}

    async def _watch_cancel(self, task, session, conversation_id, timeout=20):
        """等待中断自然结束；中断被忽略时补发，超时才强杀。

        SDK client 还在连接时第一次 interrupt 会被丢弃；等连接完成后补发一次，
        避免“发送后马上点停止”却停不下来。
        """
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout
        retry_at = loop.time() + 2.0
        while True:
            remaining = deadline - loop.time()
            if remaining <= 0:
                break
            wait = max(0.1, min(retry_at, deadline) - loop.time())
            done, _ = await asyncio.wait({task}, timeout=wait)
            if task in done:
                return
            if loop.time() < retry_at:
                continue
            # 只有同一轮仍是活动回合时才补发中断，避免误伤之后的对话。
            if (session is not None
                    and self.active_turns.get(conversation_id) is task):
                await session.cancel()
            retry_at = loop.time() + 5.0
        task.cancel()
        if session is not None:
            session.mark_stale()

    async def publish_context_usage(self, conversation_id):
        session = self.sessions.get(conversation_id)
        if session is None:
            return
        try:
            usage = await asyncio.wait_for(session.context_usage(), timeout=10)
        except (asyncio.CancelledError, asyncio.TimeoutError):
            return
        except Exception:
            return
        if not usage:
            return
        try:
            total_tokens = int(usage.get("totalTokens") or 0)
        except (TypeError, ValueError):
            total_tokens = 0
        try:
            max_tokens = int(usage.get("maxTokens") or 0)
        except (TypeError, ValueError):
            max_tokens = 0
        # SDK 只给整数百分比（27、28），大上下文窗口下看起来会长期不变；
        # 这里自己按 token 数算小数，界面才能看出每轮的增长。
        if max_tokens > 0 and total_tokens > 0:
            percentage = round(min(total_tokens / max_tokens * 100, 100.0), 1)
        else:
            try:
                percentage = round(float(usage.get("percentage") or 0), 1)
            except (TypeError, ValueError):
                percentage = 0.0
        payload = {
            "percentage": percentage,
            "total_tokens": total_tokens,
            "max_tokens": max_tokens,
            "model": usage.get("model") or "",
            "auto_compact": bool(usage.get("isAutoCompactEnabled")),
        }
        self.context_usage_cache[conversation_id] = payload
        self.broker.publish(conversation_id, events.EV_CONTEXT_USAGE, payload)

    async def compact_conversation(self, username, conversation_id):
        storage = self.storage_for(username)
        conv = storage.get_conversation(conversation_id, username)
        if conv is None:
            raise ValueError("会话不存在")
        current = self.active_turns.get(conversation_id)
        if current is not None and not current.done():
            raise RuntimeError("上一条消息仍在处理中")
        session = self.sessions.get(conversation_id)
        if session is not None and (
                session.is_turn_active() or session.has_background_tasks()):
            raise RuntimeError("会话有后台任务运行中，结束后才能压缩")
        if session is None and not conv.get("cli_session_id"):
            raise ValueError("该对话尚未建立模型会话，无法压缩")
        if session is None:
            session = self._get_session(conv)

        turn_id = uuid.uuid4().hex[:8]
        command = storage.add_message(
            conversation_id, "user", "command",
            {"text": "/compact", "command": "compact"},
            turn_id=turn_id, complete=1,
        )
        self.broker.publish(conversation_id, events.EV_TURN_STARTED, {
            "turn_id": turn_id, "message_id": command["id"],
        })
        self.broker.publish(conversation_id, events.EV_MESSAGE, command)
        task = asyncio.create_task(self._run_compact(session, turn_id))
        self.active_turns[conversation_id] = task

        def _cleanup(finished):
            if self.active_turns.get(conversation_id) is finished:
                self.active_turns.pop(conversation_id, None)
                session.last_used = time.time()

        task.add_done_callback(_cleanup)
        return {"ok": True, "turn_id": turn_id}

    async def _run_compact(self, session, turn_id):
        conversation_id = session.conversation_id
        status = "completed"
        notice_text = "上下文已压缩，历史消息仍保留"
        async with self.semaphore:
            try:
                await session.run_command("/compact", turn_id)
                if getattr(session, "cancelled", False):
                    # 用户停止时 CLI 正常返回，但不应提示“已压缩”。
                    status = "canceled"
                    notice_text = "上下文压缩已取消"
            except asyncio.CancelledError:
                status = "canceled"
                notice_text = "上下文压缩已取消"
            except Exception as e:
                status = "error"
                if isinstance(e, CLIConnectionError):
                    notice_text = "AI 会话连接已中断，请稍后重新尝试压缩。"
                else:
                    notice_text = f"上下文压缩失败：{str(e)[:200]}"
                self.broker.publish(conversation_id, events.EV_ERROR, {
                    "code": "COMPACT_ERROR", "message": notice_text, "retryable": True,
                })
            try:
                notice = session.storage.add_message(
                    conversation_id, "system", "notice",
                    {"text": notice_text}, turn_id=turn_id, complete=1,
                )
                self.broker.publish(conversation_id, events.EV_MESSAGE, notice)
            except Exception:
                pass
            await self.publish_context_usage(conversation_id)
            self.broker.publish(conversation_id, events.EV_TURN_COMPLETE, {
                "turn_id": turn_id, "status": status,
            })
            self.broker.publish(conversation_id, events.EV_STATUS, {"status": "idle"})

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
