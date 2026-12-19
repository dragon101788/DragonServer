"""客户端 AI 工具：由 8805 推理，把本机操作调用下发到客户端执行。

链路：
  8805 MCP 工具(mcp__client__*) → ClientToolBridge 选择当前对话的在线页面连接
  → 推送 agent_client_tool_call 事件 → 页面在本机执行或经 P2P 转发给目标设备
  → 页面回传 agent_client_tool_result → 唤醒等待中的调用并返回给模型。

能力分级（client_ai_caps）：
  diagnose 只读诊断 / files 文件操作 / command 命令与脚本 /
  registry 注册表与系统设置 / admin 管理员提权。
"""

import asyncio
import json
import time
import uuid

from claude_agent_sdk import create_sdk_mcp_server, tool

from . import events

# 只读诊断工具（裸名称，MCP 中为 mcp__client__<name>）。
DIAG_TOOLS = [
    "client_system_info",
    "client_disk_usage",
    "client_list_dir",
    "client_search_files",
    "client_large_files",
    "client_cleanup_scan",
    "client_read_file",
]

# 阶段 2：受控文件操作（写入/编辑/移动/复制/回收站删除/打开）。
FILE_TOOLS = [
    "client_write_file",
    "client_edit_file",
    "client_move_path",
    "client_copy_path",
    "client_delete_path",
    "client_reveal_path",
]

# 阶段 3：命令与脚本。
COMMAND_TOOLS = [
    "client_run_command",
    "client_run_script",
]

# 阶段 3：注册表与系统设置。
REGISTRY_TOOLS = [
    "client_registry_read",
    "client_registry_write",
    "client_registry_delete",
]

# 阶段 3：管理员提权。
ADMIN_TOOLS = [
    "client_run_elevated",
]

CAPABILITY_TOOLS = {
    "diagnose": DIAG_TOOLS,
    "files": FILE_TOOLS,
    "command": COMMAND_TOOLS,
    "registry": REGISTRY_TOOLS,
    "admin": ADMIN_TOOLS,
}

CAPABILITY_LABELS = {
    "diagnose": "只读诊断",
    "files": "文件操作",
    "command": "命令与脚本",
    "registry": "注册表与系统设置",
    "admin": "管理员权限",
}

ALL_CLIENT_TOOLS = [name for names in CAPABILITY_TOOLS.values() for name in names]
TOOL_CAPABILITY = {
    name: cap for cap, names in CAPABILITY_TOOLS.items() for name in names
}

CLIENT_READ_ONLY_MCP_TOOLS = [f"mcp__client__{name}" for name in DIAG_TOOLS]
CLIENT_MCP_TOOLS = [f"mcp__client__{name}" for name in ALL_CLIENT_TOOLS]


def client_mcp_tools_for_caps(caps):
    """按用户开启的能力分级返回 MCP 工具全名列表。"""
    caps = caps if isinstance(caps, dict) else {}
    names = []
    for cap, tools in CAPABILITY_TOOLS.items():
        if caps.get(cap):
            names.extend(f"mcp__client__{name}" for name in tools)
    return names


TOOL_TIMEOUT_SEC = {
    "client_cleanup_scan": 120,
    "client_large_files": 90,
    "client_search_files": 90,
    "client_list_dir": 45,
    "client_read_file": 45,
    "client_system_info": 30,
    "client_disk_usage": 30,
    "client_write_file": 60,
    "client_edit_file": 60,
    "client_move_path": 90,
    "client_copy_path": 120,
    "client_delete_path": 90,
    "client_reveal_path": 30,
    "client_run_command": 70,
    "client_run_script": 70,
    "client_registry_read": 45,
    "client_registry_write": 120,
    "client_registry_delete": 120,
    "client_run_elevated": 150,
}

LONG_TOOLS = {"client_run_command", "client_run_script", "client_run_elevated",
              "client_registry_write", "client_registry_delete"}


def _text(payload, limit=8192):
    if not isinstance(payload, str):
        payload = json.dumps(payload, ensure_ascii=False, default=str)
    return {"content": [{"type": "text", "text": payload[:limit]}]}


class ClientToolBridge:
    """管理进行中的客户端工具调用并等待对应页面回传结果。"""

    def __init__(self, service):
        self.service = service
        self.pending = {}

    def _storage(self, conversation_id):
        return self.service.storage_for_conversation(conversation_id)

    def _target_mode(self, conversation):
        target = str((conversation or {}).get("client_target") or "").strip()
        if not target or target in ("server", "none"):
            # 空/None 表示服务器目标，未绑定任何客户端。
            return ""
        return target

    async def call(self, conversation_id, username, tool_name, args, timeout_ms=None):
        if tool_name not in ALL_CLIENT_TOOLS:
            return {"ok": False, "error": f"未知的客户端工具：{tool_name}"}
        storage = self._storage(conversation_id)
        conversation = storage.get_conversation(conversation_id, username)
        if conversation is None:
            return {"ok": False, "error": "会话不存在"}
        settings = self.service.config.user_agent_settings(username)
        permissions = settings.get("ai_permissions") or {}
        caps = settings.get("client_ai_caps") or {}
        required_cap = TOOL_CAPABILITY.get(tool_name, "diagnose")
        if not caps.get(required_cap):
            label = CAPABILITY_LABELS.get(required_cap, required_cap)
            return {
                "ok": False,
                "error": f"未开启「客户端 AI → {label}」能力，请在 设置 → AI 能力 中开启",
            }
        target = self._target_mode(conversation)
        if not target:
            return {
                "ok": False,
                "error": "当前对话目标是服务器，未绑定客户端；请在「主机」中选择一个客户端后再试",
            }
        if target == "local":
            if not settings.get("local_ai"):
                if not permissions.get("local_ai", True):
                    return {"ok": False, "error": "管理员未授权该用户使用「本地 AI」，请联系 SuperAdmin"}
                return {
                    "ok": False,
                    "error": "未开启「本地 AI（仅当前电脑）」开关，请在 设置 → AI 能力 中开启",
                }
        else:
            if not settings.get("p2p_ai"):
                if not permissions.get("p2p_ai", True):
                    return {"ok": False, "error": "管理员未授权该用户使用「客户端 AI（P2P）」，请联系 SuperAdmin"}
                return {
                    "ok": False,
                    "error": "未开启「客户端 AI（P2P）」开关，请在 设置 → AI 能力 中开启",
                }
        broker = self.service.broker
        subscribers = [
            conn for conn in broker.subscribers(conversation_id)
            if conn.alive and conn.username == username
        ]
        if not subscribers:
            return {
                "ok": False,
                "error": "没有已连接的对话页面可执行本机操作，请打开对话页面后重试",
            }
        if target == "local":
            # 本地 AI：必须由正在查看该对话的桌面客户端窗口执行（只控制当前这台电脑）。
            desktop = [c for c in subscribers if c.presence.get("has_desktop")]
            active_desktop = [
                c for c in desktop
                if c.presence.get("conversation_id") == conversation_id
            ]
            candidates = active_desktop or desktop
            if not candidates:
                return {
                    "ok": False,
                    "error": "本地 AI 只能控制当前电脑，请在电脑桌面客户端的对话页面中使用",
                }
            conn = candidates[-1]
        else:
            active = [
                c for c in subscribers
                if c.presence.get("conversation_id") == conversation_id
            ]
            candidates = active or subscribers
            conn = candidates[-1]
        loop = self.service.loop or asyncio.get_running_loop()
        call_id = uuid.uuid4().hex
        try:
            if timeout_ms:
                timeout = float(timeout_ms) / 1000
            else:
                timeout = float(TOOL_TIMEOUT_SEC.get(tool_name, 60))
                if tool_name in LONG_TOOLS and isinstance(args, dict):
                    try:
                        requested = int(args.get("timeout_sec") or 0)
                    except (TypeError, ValueError):
                        requested = 0
                    if requested > 0:
                        timeout = max(timeout, min(requested, 240) + 25.0)
        except (TypeError, ValueError):
            timeout = 60.0
        timeout = max(5.0, min(timeout, 300.0))
        future = loop.create_future()
        self.pending[call_id] = {
            "future": future,
            "conversation_id": conversation_id,
            "username": username,
            "conn": conn,
            "tool": tool_name,
            "target": target,
            "created_at": time.time(),
        }
        body = {
            "call_id": call_id,
            "conversation_id": conversation_id,
            "tool": tool_name,
            "args": args if isinstance(args, dict) else {},
            "target": target,
            "timeout_ms": int(timeout * 1000),
        }
        conn.push({"tag": events.EV_CLIENT_TOOL_CALL, "body": events.redact_obj(body)})
        try:
            storage.audit(
                "client_tool_call", username, conversation_id=conversation_id,
                target=target, detail={"call_id": call_id, "tool": tool_name,
                                       "args": args, "timeout_sec": timeout},
                result="pending",
            )
        except Exception:
            pass
        try:
            result = await asyncio.wait_for(future, timeout)
        except asyncio.TimeoutError:
            result = {"ok": False, "error": f"目标客户端未响应（超时 {int(timeout)} 秒）"}
        finally:
            self.pending.pop(call_id, None)
        ok = bool(isinstance(result, dict) and result.get("ok"))
        try:
            storage.audit(
                "client_tool_result", username, conversation_id=conversation_id,
                target=target,
                detail={
                    "call_id": call_id,
                    "tool": tool_name,
                    "ok": ok,
                    "error": (result or {}).get("error", "") if isinstance(result, dict) else "",
                },
                result="ok" if ok else "error",
            )
        except Exception:
            pass
        return result if isinstance(result, dict) else {"ok": False, "error": "客户端返回格式错误"}

    def resolve(self, conn, username, call_id, ok, result=None, error=None):
        item = self.pending.get(call_id)
        if not item or item["future"].done():
            return False
        if item["username"] != username:
            return False
        if item["target"] == "local" and item["conn"] is not conn:
            return False
        item["future"].set_result({
            "ok": bool(ok),
            "result": result,
            "error": "" if ok else str(error or "客户端执行失败"),
        })
        return True

    def cancel_conversation(self, conversation_id, reason="对话已取消"):
        for call_id, item in list(self.pending.items()):
            if item["conversation_id"] != conversation_id:
                continue
            self.pending.pop(call_id, None)
            if not item["future"].done():
                item["future"].set_result({"ok": False, "error": reason})


def build_client_mcp(service, conversation_id, username):
    """按用户开启的 client_ai_caps 构建 mcp__client__* 工具集。"""
    cfg = service.config
    settings = cfg.user_agent_settings(username)
    caps = settings.get("client_ai_caps") or {}

    async def _run(tool_name, args):
        bridge = getattr(service, "client_tools", None)
        if bridge is None:
            return {"ok": False, "error": "客户端 AI 工具桥尚未启动"}
        return await bridge.call(conversation_id, username, tool_name, args or {})

    def _payload(result):
        return _text(result, cfg.max_tool_output)

    tools = []

    if caps.get("diagnose"):
        @tool("client_system_info", "获取用户电脑客户端（不是服务器）的系统信息：主机名、系统版本、CPU、内存、显卡型号、当前用户等。只读诊断。",
              {"type": "object", "properties": {}})
        async def client_system_info(args):
            return _payload(await _run("client_system_info", args))

        @tool("client_disk_usage", "获取用户电脑客户端各磁盘分区的总容量、已用与剩余空间。只读诊断。",
              {"type": "object", "properties": {}})
        async def client_disk_usage(args):
            return _payload(await _run("client_disk_usage", args))

        @tool("client_list_dir",
              "列出用户电脑客户端上某个目录的内容。path 使用 Windows 绝对路径（例如 C:\\Users\\name\\Downloads）。只读诊断。",
              {"type": "object",
               "properties": {
                   "path": {"type": "string", "description": "Windows 绝对路径"},
                   "limit": {"type": "integer", "description": "最多返回条数，默认 200，最大 1000"},
               },
               "required": ["path"]})
        async def client_list_dir(args):
            return _payload(await _run("client_list_dir", args))

        @tool("client_search_files",
              "在用户电脑客户端上按文件名/通配符递归搜索文件（受限深度与数量）。path 为 Windows 绝对路径根目录。只读诊断。",
              {"type": "object",
               "properties": {
                   "path": {"type": "string", "description": "搜索根目录（Windows 绝对路径）"},
                   "query": {"type": "string", "description": "文件名关键字或通配符（如 *.log）"},
                   "max_results": {"type": "integer", "description": "最多返回条数，默认 50，最大 200"},
                   "max_depth": {"type": "integer", "description": "最大递归深度，默认 6，最大 10"},
               },
               "required": ["path", "query"]})
        async def client_search_files(args):
            return _payload(await _run("client_search_files", args))

        @tool("client_large_files",
              "在用户电脑客户端上查找大于指定体积的大文件（默认 >=100MB），按大小降序返回。path 为空时扫描所有本地磁盘。只读诊断。",
              {"type": "object",
               "properties": {
                   "path": {"type": "string", "description": "可选：扫描根目录（Windows 绝对路径）；留空扫描所有本地磁盘"},
                   "min_size_mb": {"type": "integer", "description": "最小文件体积（MB），默认 100"},
                   "limit": {"type": "integer", "description": "最多返回条数，默认 50，最大 200"},
                   "max_depth": {"type": "integer", "description": "最大递归深度，默认 8"},
               }})
        async def client_large_files(args):
            return _payload(await _run("client_large_files", args))

        @tool("client_cleanup_scan",
              "扫描用户电脑客户端上可以清理的内容：临时目录、浏览器缓存、Windows 更新缓存、回收站、各类开发缓存，以及下载目录里的大文件。只返回分类汇总与 Top 文件，不删除任何东西。只读诊断。",
              {"type": "object", "properties": {}})
        async def client_cleanup_scan(args):
            return _payload(await _run("client_cleanup_scan", args))

        @tool("client_read_file",
              "读取用户电脑客户端上的文本文件片段（限制字节数，拒绝二进制与敏感路径）。path 为 Windows 绝对路径。只读诊断。",
              {"type": "object",
               "properties": {
                   "path": {"type": "string", "description": "Windows 绝对路径"},
                   "offset": {"type": "integer", "description": "起始字节偏移，默认 0"},
                   "max_bytes": {"type": "integer", "description": "最多读取字节数，默认 32768，最大 262144"},
               },
               "required": ["path"]})
        async def client_read_file(args):
            return _payload(await _run("client_read_file", args))

        tools.extend([
            client_system_info, client_disk_usage, client_list_dir,
            client_search_files, client_large_files, client_cleanup_scan,
            client_read_file,
        ])

    if caps.get("files"):
        @tool("client_write_file",
              "在用户电脑客户端写入文本文件（创建、覆盖或追加）。路径为 Windows 绝对路径；敏感路径会被拒绝。",
              {"type": "object",
               "properties": {
                   "path": {"type": "string", "description": "Windows 绝对路径"},
                   "content": {"type": "string", "description": "文件内容（UTF-8 文本）"},
                   "append": {"type": "boolean", "description": "是否追加到文件末尾，默认 false（覆盖）"},
               },
               "required": ["path", "content"]})
        async def client_write_file(args):
            return _payload(await _run("client_write_file", args))

        @tool("client_edit_file",
              "在用户电脑客户端编辑文本文件：把 old_text 精确替换为 new_text（需含缩进）。",
              {"type": "object",
               "properties": {
                   "path": {"type": "string", "description": "Windows 绝对路径"},
                   "old_text": {"type": "string", "description": "要被替换的原文，需精确匹配"},
                   "new_text": {"type": "string", "description": "替换后的内容"},
                   "replace_all": {"type": "boolean", "description": "是否替换全部匹配，默认 false"},
               },
               "required": ["path", "old_text", "new_text"]})
        async def client_edit_file(args):
            return _payload(await _run("client_edit_file", args))

        @tool("client_move_path",
              "在用户电脑客户端移动/重命名文件或目录。source 与 target 均为 Windows 绝对路径。",
              {"type": "object",
               "properties": {
                   "source": {"type": "string", "description": "源路径（Windows 绝对路径）"},
                   "target": {"type": "string", "description": "目标路径（Windows 绝对路径）"},
                   "overwrite": {"type": "boolean", "description": "目标存在时是否覆盖，默认 false"},
               },
               "required": ["source", "target"]})
        async def client_move_path(args):
            return _payload(await _run("client_move_path", args))

        @tool("client_copy_path",
              "在用户电脑客户端复制文件或目录（目录递归复制）。source 与 target 均为 Windows 绝对路径。",
              {"type": "object",
               "properties": {
                   "source": {"type": "string", "description": "源路径（Windows 绝对路径）"},
                   "target": {"type": "string", "description": "目标路径（Windows 绝对路径）"},
                   "overwrite": {"type": "boolean", "description": "目标存在时是否覆盖，默认 false"},
               },
               "required": ["source", "target"]})
        async def client_copy_path(args):
            return _payload(await _run("client_copy_path", args))

        @tool("client_delete_path",
              "删除用户电脑客户端上的文件或目录。默认移入回收站（可恢复）；只有用户明确要求永久删除时才传 permanent=true。",
              {"type": "object",
               "properties": {
                   "path": {"type": "string", "description": "Windows 绝对路径"},
                   "recursive": {"type": "boolean", "description": "删除非空目录时需为 true"},
                   "permanent": {"type": "boolean", "description": "是否永久删除（不走回收站），默认 false"},
               },
               "required": ["path"]})
        async def client_delete_path(args):
            return _payload(await _run("client_delete_path", args))

        @tool("client_reveal_path",
              "在用户电脑客户端的文件资源管理器中显示/打开文件或目录。path 为 Windows 绝对路径。",
              {"type": "object",
               "properties": {"path": {"type": "string", "description": "Windows 绝对路径"}},
               "required": ["path"]})
        async def client_reveal_path(args):
            return _payload(await _run("client_reveal_path", args))

        tools.extend([
            client_write_file, client_edit_file, client_move_path,
            client_copy_path, client_delete_path, client_reveal_path,
        ])

    if caps.get("command"):
        @tool("client_run_command",
              "在用户电脑客户端执行命令（cmd 或 PowerShell），返回退出码、stdout 与 stderr。高风险操作需用户审批。",
              {"type": "object",
               "properties": {
                   "command": {"type": "string", "description": "要执行的命令文本"},
                   "shell": {"type": "string", "enum": ["cmd", "powershell"], "description": "cmd 或 powershell，默认 cmd"},
                   "cwd": {"type": "string", "description": "可选工作目录（Windows 绝对路径）"},
                   "timeout_sec": {"type": "integer", "description": "超时秒数，默认 60，最大 240"},
                   "env": {"type": "object", "description": "可选：额外环境变量对象"},
               },
               "required": ["command"]})
        async def client_run_command(args):
            return _payload(await _run("client_run_command", args))

        @tool("client_run_script",
              "在用户电脑客户端运行临时脚本（PowerShell .ps1 / 批处理 .bat/.cmd / Python .py），执行后自动清理临时脚本文件。",
              {"type": "object",
               "properties": {
                   "language": {"type": "string", "enum": ["powershell", "bat", "cmd", "python"], "description": "脚本语言，默认 powershell"},
                   "script": {"type": "string", "description": "脚本内容"},
                   "args": {"type": "array", "items": {"type": "string"}, "description": "可选：传给脚本的参数"},
                   "cwd": {"type": "string", "description": "可选工作目录（Windows 绝对路径）"},
                   "timeout_sec": {"type": "integer", "description": "超时秒数，默认 60，最大 240"},
               },
               "required": ["script"]})
        async def client_run_script(args):
            return _payload(await _run("client_run_script", args))

        tools.extend([client_run_command, client_run_script])

    if caps.get("registry"):
        @tool("client_registry_read",
              "读取用户电脑客户端注册表键或某个值。key 必须是完整根键（如 HKLM\\Software\\... 或 HKCU\\Software\\...）。",
              {"type": "object",
               "properties": {
                   "key": {"type": "string", "description": "完整注册表键路径"},
                   "value_name": {"type": "string", "description": "可选：值名称；留空读取整个键"},
                   "view": {"type": "string", "enum": ["32", "64"], "description": "可选：32 或 64 位视图"},
               },
               "required": ["key"]})
        async def client_registry_read(args):
            return _payload(await _run("client_registry_read", args))

        @tool("client_registry_write",
              "写入/修改用户电脑客户端注册表值。修改前自动导出 .reg 备份；系统敏感键拒绝操作；HKLM 等需要管理员权限时传 elevate=true 触发 UAC 提权。",
              {"type": "object",
               "properties": {
                   "key": {"type": "string", "description": "完整注册表键路径"},
                   "value_name": {"type": "string", "description": "值名称；留空表示默认值"},
                   "value_type": {"type": "string", "description": "REG_SZ / REG_EXPAND_SZ / REG_DWORD / REG_QWORD / REG_BINARY / REG_MULTI_SZ，默认 REG_SZ"},
                   "data": {"type": "string", "description": "值数据"},
                   "view": {"type": "string", "enum": ["32", "64"], "description": "可选：32 或 64 位视图"},
                   "elevate": {"type": "boolean", "description": "是否以管理员权限执行（触发 UAC）"},
               },
               "required": ["key", "data"]})
        async def client_registry_write(args):
            return _payload(await _run("client_registry_write", args))

        @tool("client_registry_delete",
              "删除用户电脑客户端注册表值或注册表项（删除整个项需 recursive=true，修改前自动备份）。",
              {"type": "object",
               "properties": {
                   "key": {"type": "string", "description": "完整注册表键路径"},
                   "value_name": {"type": "string", "description": "要删除的值名称；留空表示删除整个注册表项"},
                   "recursive": {"type": "boolean", "description": "删除整个项及其子项时需为 true"},
                   "view": {"type": "string", "enum": ["32", "64"], "description": "可选：32 或 64 位视图"},
                   "elevate": {"type": "boolean", "description": "是否以管理员权限执行（触发 UAC）"},
               },
               "required": ["key"]})
        async def client_registry_delete(args):
            return _payload(await _run("client_registry_delete", args))

        tools.extend([client_registry_read, client_registry_write, client_registry_delete])

    if caps.get("admin"):
        @tool("client_run_elevated",
              "在用户电脑客户端以管理员权限（触发 UAC 确认弹窗）执行 PowerShell 脚本，输出回传。高风险操作需用户审批。",
              {"type": "object",
               "properties": {
                   "command": {"type": "string", "description": "要执行的 PowerShell 脚本内容"},
                   "cwd": {"type": "string", "description": "可选工作目录（Windows 绝对路径）"},
                   "timeout_sec": {"type": "integer", "description": "超时秒数，默认 120，最大 240"},
               },
               "required": ["command"]})
        async def client_run_elevated(args):
            return _payload(await _run("client_run_elevated", args))

        tools.append(client_run_elevated)

    return create_sdk_mcp_server(
        name="client",
        version="2.0.0",
        tools=tools,
    )
