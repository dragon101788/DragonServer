"""暴露给 Claude Code 的 launcher MCP 工具。"""

import asyncio
import json
import os
import re
import socket

from claude_agent_sdk import create_sdk_mcp_server, tool

from src.account import is_superadmin


def _text(payload, limit=8192):
    if not isinstance(payload, str):
        payload = json.dumps(payload, ensure_ascii=False, default=str)
    return {"content": [{"type": "text", "text": payload[:limit]}]}


def _service_snapshot(process_manager, name):
    program = process_manager.programs.get(name)
    if program is None:
        return None
    result = dict(program)
    result["running"] = process_manager.is_program_running(name)
    getter = getattr(process_manager, "get_service_snapshot", None)
    if getter:
        try:
            result.update(getter(name) or {})
        except Exception:
            pass
    # 环境变量可能包含密钥，不作为工具结果返回给模型
    result.pop("env", None)
    return result


def _resolve_service_dir(cfg, risk, raw):
    """校验目录存在、位于允许的根目录内且不属于敏感目录。"""
    if not raw or not str(raw).strip():
        raise ValueError("directory 不能为空")
    path = cfg.resolve(str(raw))
    if not os.path.isdir(path):
        raise ValueError(f"目录不存在: {path}")
    real = os.path.normcase(os.path.realpath(path))
    roots = [os.path.normcase(os.path.realpath(r)) for r in cfg.allowed_roots]
    if not any(real == root or real.startswith(root + os.sep) for root in roots):
        raise ValueError("项目目录必须在项目根目录或 workspace 内")
    reason = risk.sensitive_reason(path)
    if reason:
        raise ValueError(f"不允许从敏感目录启动服务: {reason}")
    return path


def _validate_service_port(process_manager, cfg, port):
    try:
        port = int(port)
    except (TypeError, ValueError):
        raise ValueError("port 必须是整数")
    if not 1 <= port <= 65535:
        raise ValueError("port 必须在 1-65535 之间")
    if port in cfg.reserved_ports:
        raise ValueError(f"端口 {port} 已被保留，不能使用")
    for name, program in list(process_manager.programs.items()):
        try:
            existing = int((program or {}).get("port"))
        except (TypeError, ValueError):
            continue
        if existing == port:
            raise ValueError(f"端口 {port} 已被服务 {name} 使用")
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.settimeout(0.3)
            if sock.connect_ex(("127.0.0.1", port)) == 0:
                raise ValueError(f"端口 {port} 已被其他程序占用")
    except OSError:
        pass
    return port


def build_launcher_mcp(service, conversation_id, username):
    process_manager = service.process_manager
    workspace = service.workspace
    cfg = service.config

    def _denied():
        """每次调用都重新检查角色，避免会话期间被降权后仍可使用管理工具。"""
        if is_superadmin(username):
            return None
        return _text({"error": "仅 SuperAdmin 可管理主机与托管服务"})

    @tool("list_services", "列出当前托管的服务及其运行状态", {"type": "object", "properties": {}})
    async def list_services(_args):
        denied = _denied()
        if denied is not None:
            return denied
        items = [_service_snapshot(process_manager, name) for name in list(process_manager.programs)]
        return _text({"services": items}, cfg.max_tool_output)

    @tool("get_service", "获取某个托管服务的详细信息",
          {"type": "object", "properties": {"name": {"type": "string"}}, "required": ["name"]})
    async def get_service(args):
        denied = _denied()
        if denied is not None:
            return denied
        name = args.get("name", "")
        item = _service_snapshot(process_manager, name)
        if item is None:
            return _text({"error": f"服务不存在: {name}"})
        return _text(item, cfg.max_tool_output)

    @tool("get_service_logs", "获取某个托管服务最近的日志",
          {"type": "object",
           "properties": {"name": {"type": "string"}, "lines": {"type": "integer"}},
           "required": ["name"]})
    async def get_service_logs(args):
        denied = _denied()
        if denied is not None:
            return denied
        name = args.get("name", "")
        lines = int(args.get("lines", 100) or 100)
        getter = getattr(process_manager, "get_service_logs", None)
        if getter:
            data = getter(name, lines)
        else:
            data = {"error": "当前不支持日志读取"}
        return _text(data, cfg.max_tool_output)

    @tool("get_workspace_info", "列出 workspace 下已解压/克隆的项目", {"type": "object", "properties": {}})
    async def get_workspace_info(_args):
        denied = _denied()
        if denied is not None:
            return denied
        return _text({"workspace": workspace.list_workspace()}, cfg.max_tool_output)

    @tool("get_runtime_status", "获取 Agent 运行环境状态", {"type": "object", "properties": {}})
    async def get_runtime_status(_args):
        denied = _denied()
        if denied is not None:
            return denied
        return _text(cfg.public_info(), cfg.max_tool_output)

    @tool("host_from_zip", "把本地 zip 解压到 workspace 并识别项目类型",
          {"type": "object",
           "properties": {"zip_path": {"type": "string"}, "name": {"type": "string"}},
           "required": ["zip_path"]})
    async def host_from_zip(args):
        denied = _denied()
        if denied is not None:
            return denied
        try:
            result = await asyncio.to_thread(workspace.host_from_zip, args["zip_path"], args.get("name"))
            service.storage.audit("workspace_host_zip", username, conversation_id,
                                  target=result["slug"], detail={"zip_path": args["zip_path"]})
            return _text(result, cfg.max_tool_output)
        except Exception as e:
            return _text({"error": str(e)})

    @tool("host_from_git", "克隆公开 Git 仓库到 workspace 并识别项目类型",
          {"type": "object",
           "properties": {"url": {"type": "string"}, "name": {"type": "string"},
                          "branch": {"type": "string"}},
           "required": ["url"]})
    async def host_from_git(args):
        denied = _denied()
        if denied is not None:
            return denied
        try:
            result = await asyncio.to_thread(
                workspace.clone_repo, args["url"], args.get("name"), args.get("branch")
            )
            service.storage.audit("workspace_host_git", username, conversation_id,
                                  target=result["slug"], detail={"url": args["url"]})
            return _text(result, cfg.max_tool_output)
        except Exception as e:
            return _text({"error": str(e)})

    @tool("detect_project", "重新识别 workspace 中某个项目的类型",
          {"type": "object", "properties": {"slug": {"type": "string"}}, "required": ["slug"]})
    async def detect_project(args):
        denied = _denied()
        if denied is not None:
            return denied
        path = workspace.path_for(args.get("slug", ""))
        if not os.path.isdir(path):
            return _text({"error": "项目不存在"})
        return _text(workspace.detect_project(path), cfg.max_tool_output)

    @tool("install_dependencies", "为 workspace 项目安装独立依赖（Python/.venv 或 node_modules）",
          {"type": "object", "properties": {"slug": {"type": "string"}}, "required": ["slug"]})
    async def install_dependencies(args):
        denied = _denied()
        if denied is not None:
            return denied
        slug = args.get("slug", "")
        path = workspace.path_for(slug)
        if not os.path.isdir(path):
            return _text({"error": "项目不存在"})
        try:
            def progress(text):
                service.broker.publish_threadsafe(conversation_id, "workspace_progress", {
                    "slug": slug, "line": text[-400:],
                })
            result = await asyncio.to_thread(
                workspace.install_dependencies, path, None, progress
            )
            service.storage.audit("workspace_install", username, conversation_id,
                                  target=slug, result="ok")
            return _text(result, cfg.max_tool_output)
        except Exception as e:
            service.storage.audit("workspace_install", username, conversation_id,
                                  target=slug, result=f"error: {e}")
            return _text({"error": str(e)})

    @tool("create_service", "把已安装的 workspace 项目注册为托管服务（自动分配端口）",
          {"type": "object", "properties": {"slug": {"type": "string"}}, "required": ["slug"]})
    async def create_service(args):
        denied = _denied()
        if denied is not None:
            return denied
        slug = args.get("slug", "")
        path = workspace.path_for(slug)
        if not os.path.isdir(path):
            return _text({"error": "项目不存在"})
        detection = workspace.detect_project(path)
        try:
            port = workspace.allocate_port()
            entry = workspace.build_service_entry(slug, path, detection, port)
            if entry["name"] in process_manager.programs:
                return _text({"error": f"服务已存在: {entry['name']}"})
            process_manager.add_program(entry)
            service.storage.audit("service_create", username, conversation_id,
                                  target=entry["name"], detail={"port": port})
            return _text(entry, cfg.max_tool_output)
        except Exception as e:
            return _text({"error": str(e)})

    def _control(action):
        async def handler(args):
            denied = _denied()
            if denied is not None:
                return denied
            name = args.get("name", "")
            if name not in process_manager.programs:
                return _text({"error": f"服务不存在: {name}"})
            try:
                if action == "start":
                    ok = await asyncio.to_thread(process_manager.start_process_by_name, name)
                elif action == "stop":
                    ok = await asyncio.to_thread(process_manager.stop_process_by_name, name, 3)
                else:
                    # 由 8804 内部完成 stop→start，避免重启自身（如 8800）时调用方被杀、start 永远发不出去。
                    ok = await asyncio.to_thread(process_manager.restart_process_by_name, name)
                service.storage.audit(f"service_{action}", username, conversation_id,
                                      target=name, result="ok" if ok else "failed")
                return _text({"name": name, "action": action, "ok": bool(ok)})
            except Exception as e:
                return _text({"error": str(e)})
        return handler

    @tool("start_service", "启动托管服务",
          {"type": "object", "properties": {"name": {"type": "string"}}, "required": ["name"]})
    async def start_service(args):
        return await _control("start")(args)

    @tool("stop_service", "停止托管服务",
          {"type": "object", "properties": {"name": {"type": "string"}}, "required": ["name"]})
    async def stop_service(args):
        return await _control("stop")(args)

    @tool("restart_service", "重启托管服务",
          {"type": "object", "properties": {"name": {"type": "string"}}, "required": ["name"]})
    async def restart_service(args):
        return await _control("restart")(args)

    @tool(
        "add_service",
        "把本地项目目录/启动命令注册为托管服务，并指定端口。"
        "适用于用户给出本地目录和明确端口（例如 8803）的部署需求。"
        "调用前先用 Read/Glob/Grep 研究项目启动方式；需要安装依赖时先用 Bash 安装。",
        {
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "服务名称，必须唯一，例如 SillyTavern"},
                "directory": {"type": "string", "description": "项目目录，绝对路径或相对项目根目录"},
                "port": {"type": "integer", "description": "监听端口，不能与现有服务/保留端口冲突"},
                "command": {"type": "string", "description": "启动命令（由 cmd /c 执行），与 argv 二选一"},
                "argv": {"type": "array", "items": {"type": "string"},
                         "description": "启动参数数组，与 command 二选一"},
                "env": {"type": "object", "description": "额外环境变量"},
                "url": {"type": "string", "description": "访问地址，默认 http://127.0.0.1:<port>"},
                "health_type": {"type": "string", "enum": ["tcp", "http", "none"],
                                "description": "健康检查方式，默认 tcp"},
                "health_path": {"type": "string", "description": "HTTP 健康检查路径，默认 /"},
                "display_name": {"type": "string", "description": "界面显示名称，默认同 name"},
                "start": {"type": "boolean", "description": "注册后是否立即启动，默认 true"},
                "startup_with_windows": {"type": "boolean", "description": "是否随启动器开机自启，默认 false"},
            },
            "required": ["name", "directory", "port"],
        },
    )
    async def add_service(args):
        denied = _denied()
        if denied is not None:
            return denied
        try:
            name = str(args.get("name") or "").strip()
            if not name or len(name) > 60:
                raise ValueError("name 不能为空且不超过 60 个字符")
            if name in process_manager.programs:
                raise ValueError(f"服务已存在: {name}，请换一个名称或先调用 remove_service")

            cwd = _resolve_service_dir(cfg, service.risk, args.get("directory"))
            port = _validate_service_port(process_manager, cfg, args.get("port"))

            argv = args.get("argv")
            command = str(args.get("command") or "").strip()
            if argv and command:
                raise ValueError("command 和 argv 只能提供一个")
            if argv:
                if not isinstance(argv, list) or not argv or \
                        not all(isinstance(item, str) and item for item in argv):
                    raise ValueError("argv 必须是非空字符串数组")
                launch_argv = [str(item) for item in argv]
            elif command:
                launch_argv = ["cmd", "/d", "/s", "/c", command]
            else:
                raise ValueError("必须提供 command 或 argv")

            health_type = str(args.get("health_type") or "tcp").lower()
            if health_type not in ("tcp", "http", "none"):
                raise ValueError("health_type 只能是 tcp/http/none")
            health = {"type": health_type, "timeout": 30}
            if health_type == "http":
                health["path"] = str(args.get("health_path") or "/")

            safe_name = re.sub(r"[^0-9A-Za-z_.-]+", "-", name).strip("-") or "service"
            entry = {
                "name": name,
                "display_name": str(args.get("display_name") or name),
                "kind": "command",
                "path": launch_argv[0],
                "argv": launch_argv,
                "args": "",
                "cwd": cwd,
                "env": {str(k): str(v) for k, v in (args.get("env") or {}).items()},
                "port": port,
                "health": health,
                "url": str(args.get("url") or f"http://127.0.0.1:{port}"),
                "log_file": f"log/services/{safe_name}.log",
                "startup_with_windows": bool(args.get("startup_with_windows", False)),
            }
            process_manager.add_program(entry)

            started = False
            if args.get("start", True):
                started = await asyncio.to_thread(process_manager.start_process_by_name, name)

            service.storage.audit(
                "service_add", username, conversation_id, target=name,
                detail={"port": port, "directory": cwd, "argv": launch_argv},
                result="started" if started else "registered",
            )
            return _text({
                "name": name,
                "port": port,
                "directory": cwd,
                "started": started,
                "url": entry["url"],
                "note": "" if started else "服务已注册但未成功启动，请用 get_service_logs 查看日志",
            }, cfg.max_tool_output)
        except Exception as e:
            return _text({"error": str(e)})

    @tool("remove_service", "从托管列表中移除服务（只删除配置项，不会删除项目文件）",
          {"type": "object", "properties": {"name": {"type": "string"}}, "required": ["name"]})
    async def remove_service(args):
        denied = _denied()
        if denied is not None:
            return denied
        name = args.get("name", "")
        if name not in process_manager.programs:
            return _text({"error": f"服务不存在: {name}"})
        try:
            if process_manager.is_program_running(name):
                await asyncio.to_thread(process_manager.stop_process_by_name, name, 3)
            process_manager.remove_program(name)
            service.storage.audit("service_remove", username, conversation_id,
                                  target=name, result="ok")
            return _text({"name": name, "removed": True})
        except Exception as e:
            return _text({"error": str(e)})

    def _task_public(task):
        if not isinstance(task, dict):
            return task
        item = dict(task)
        env = item.get("env")
        if isinstance(env, dict) and env:
            item["env_keys"] = sorted(str(key) for key in env)
        item.pop("env", None)
        return item

    _task_fields = {
        "id": {"type": "string", "description": "可选任务 ID（小写字母/数字/-/_，留空自动生成）"},
        "name": {"type": "string", "description": "任务名称"},
        "kind": {"type": "string", "enum": ["python", "command"],
                 "description": "执行方式：python 脚本或命令行，默认 command"},
        "path": {"type": "string", "description": "python 任务脚本路径（相对项目根目录或绝对路径）"},
        "args": {"type": "string", "description": "python 任务参数字符串"},
        "command": {"type": "string", "description": "command 任务的命令行"},
        "argv": {"type": "array", "items": {"type": "string"},
                 "description": "command 任务的参数数组，与 command 二选一"},
        "cwd": {"type": "string", "description": "工作目录，留空为项目根目录"},
        "env": {"type": "object", "description": "额外环境变量"},
        "timeout_sec": {"type": "integer", "description": "超时秒数，默认 1200"},
        "enabled": {"type": "boolean", "description": "是否启用，默认 true"},
        "schedule": {
            "type": "object",
            "description": "调度配置。一次性任务用 {\"type\":\"once\",\"at\":\"2026-12-15T08:00:00\"}"
                           "（本地时间，执行完自动删除）。其他 type：manual/startup/interval/daily/weekly/cron",
            "properties": {
                "type": {"type": "string",
                         "enum": ["manual", "startup", "interval", "daily", "weekly", "cron", "once"]},
                "at": {"type": "string",
                       "description": "一次性任务执行时间，本地时间 ISO 格式，如 2026-12-15T08:00:00"},
                "hour": {"type": "integer"},
                "minute": {"type": "integer"},
                "weekday": {"type": "integer"},
                "interval_sec": {"type": "integer"},
                "cron": {"type": "string"},
                "startup_delay_sec": {"type": "integer"},
                "run_on_start": {"type": "boolean"},
            },
        },
    }

    def _task_payload(args, allow_id=True):
        keys = ("name", "kind", "path", "args", "command", "argv", "cwd", "env",
                "timeout_sec", "enabled", "schedule")
        payload = {key: args[key] for key in keys if key in args and args[key] is not None}
        if allow_id and args.get("id"):
            payload["id"] = str(args["id"])
        return payload

    @tool("list_tasks", "列出 8804 的计划任务（含调度、下次运行时间与上次结果）",
          {"type": "object", "properties": {}})
    async def list_tasks(_args):
        denied = _denied()
        if denied is not None:
            return denied
        try:
            tasks = await asyncio.to_thread(process_manager.list_tasks)
            return _text({"tasks": [_task_public(item) for item in tasks]},
                         cfg.max_tool_output)
        except Exception as e:
            return _text({"error": str(e)})

    @tool("get_task", "获取 8804 某个计划任务的详细信息",
          {"type": "object", "properties": {"task_id": {"type": "string"}},
           "required": ["task_id"]})
    async def get_task(args):
        denied = _denied()
        if denied is not None:
            return denied
        try:
            task = await asyncio.to_thread(
                process_manager.get_task, str(args.get("task_id") or "")
            )
            if task is None:
                return _text({"error": f"任务不存在: {args.get('task_id', '')}"})
            return _text(_task_public(task), cfg.max_tool_output)
        except Exception as e:
            return _text({"error": str(e)})

    @tool(
        "add_task",
        "在 8804 新增计划任务（Python 脚本或命令行）。"
        "一次性计划任务（如提醒/定时发邮件）用 schedule={\"type\":\"once\",\"at\":\"YYYY-MM-DDTHH:MM:SS\"}，"
        "时间为本机本地时间，到点执行一次后自动删除。",
        {"type": "object", "properties": _task_fields,
         "required": ["name", "schedule"]},
    )
    async def add_task(args):
        denied = _denied()
        if denied is not None:
            return denied
        try:
            payload = _task_payload(args)
            if "schedule" not in payload:
                raise ValueError("必须提供 schedule")
            task = await asyncio.to_thread(process_manager.add_task, payload)
            service.storage.audit(
                "task_add", username, conversation_id, target=str(task.get("id") or ""),
                detail={"schedule": payload.get("schedule")}, result="ok",
            )
            return _text(_task_public(task), cfg.max_tool_output)
        except Exception as e:
            return _text({"error": str(e)})

    @tool("update_task", "更新 8804 计划任务（只传需要修改的字段）",
          {"type": "object",
           "properties": {"task_id": {"type": "string"}, **_task_fields},
           "required": ["task_id"]})
    async def update_task(args):
        denied = _denied()
        if denied is not None:
            return denied
        try:
            task_id = str(args.get("task_id") or "")
            payload = _task_payload(args, allow_id=False)
            if not payload:
                raise ValueError("没有需要更新的字段")
            task = await asyncio.to_thread(process_manager.update_task, task_id, payload)
            service.storage.audit(
                "task_update", username, conversation_id, target=task_id,
                detail={"fields": sorted(payload)}, result="ok",
            )
            return _text(_task_public(task), cfg.max_tool_output)
        except Exception as e:
            return _text({"error": str(e)})

    @tool("remove_task", "删除 8804 计划任务（只移除配置，不删除日志）",
          {"type": "object", "properties": {"task_id": {"type": "string"}},
           "required": ["task_id"]})
    async def remove_task(args):
        denied = _denied()
        if denied is not None:
            return denied
        try:
            task_id = str(args.get("task_id") or "")
            await asyncio.to_thread(process_manager.remove_task, task_id)
            service.storage.audit(
                "task_remove", username, conversation_id, target=task_id, result="ok",
            )
            return _text({"task_id": task_id, "removed": True})
        except Exception as e:
            return _text({"error": str(e)})

    @tool("run_task", "立即运行一次 8804 计划任务",
          {"type": "object", "properties": {"task_id": {"type": "string"}},
           "required": ["task_id"]})
    async def run_task(args):
        denied = _denied()
        if denied is not None:
            return denied
        try:
            task_id = str(args.get("task_id") or "")
            started = await asyncio.to_thread(process_manager.run_task, task_id)
            service.storage.audit(
                "task_run", username, conversation_id, target=task_id,
                result="started" if started else "busy",
            )
            return _text({"task_id": task_id, "started": bool(started)})
        except Exception as e:
            return _text({"error": str(e)})

    @tool("stop_task", "停止正在运行的 8804 计划任务",
          {"type": "object", "properties": {"task_id": {"type": "string"}},
           "required": ["task_id"]})
    async def stop_task(args):
        denied = _denied()
        if denied is not None:
            return denied
        try:
            task_id = str(args.get("task_id") or "")
            stopped = await asyncio.to_thread(process_manager.stop_task, task_id)
            return _text({"task_id": task_id, "stopped": bool(stopped)})
        except Exception as e:
            return _text({"error": str(e)})

    @tool("get_task_logs", "获取 8804 计划任务最近的日志",
          {"type": "object",
           "properties": {"task_id": {"type": "string"}, "lines": {"type": "integer"}},
           "required": ["task_id"]})
    async def get_task_logs(args):
        denied = _denied()
        if denied is not None:
            return denied
        try:
            task_id = str(args.get("task_id") or "")
            lines = int(args.get("lines", 100) or 100)
            data = await asyncio.to_thread(process_manager.get_task_logs, task_id, lines)
            return _text(data, cfg.max_tool_output)
        except Exception as e:
            return _text({"error": str(e)})

    tools = [
        list_services, get_service, get_service_logs, get_workspace_info,
        get_runtime_status, host_from_zip, host_from_git, detect_project,
        install_dependencies, create_service, start_service, stop_service,
        restart_service, add_service, remove_service,
        list_tasks, get_task, add_task, update_task, remove_task,
        run_task, stop_task, get_task_logs,
    ]
    return create_sdk_mcp_server(name="launcher", version="1.0.0", tools=tools)
