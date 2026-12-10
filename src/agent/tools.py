"""暴露给 Claude Code 的 launcher MCP 工具。"""

import asyncio
import json
import os

from claude_agent_sdk import create_sdk_mcp_server, tool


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
    return result


def build_launcher_mcp(service, conversation_id, username):
    process_manager = service.process_manager
    workspace = service.workspace
    cfg = service.config

    @tool("list_services", "列出当前托管的服务及其运行状态", {"type": "object", "properties": {}})
    async def list_services(_args):
        items = [_service_snapshot(process_manager, name) for name in list(process_manager.programs)]
        return _text({"services": items}, cfg.max_tool_output)

    @tool("get_service", "获取某个托管服务的详细信息",
          {"type": "object", "properties": {"name": {"type": "string"}}, "required": ["name"]})
    async def get_service(args):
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
        return _text({"workspace": workspace.list_workspace()}, cfg.max_tool_output)

    @tool("get_runtime_status", "获取 Agent 运行环境状态", {"type": "object", "properties": {}})
    async def get_runtime_status(_args):
        return _text(cfg.public_info(), cfg.max_tool_output)

    @tool("host_from_zip", "把本地 zip 解压到 workspace 并识别项目类型",
          {"type": "object",
           "properties": {"zip_path": {"type": "string"}, "name": {"type": "string"}},
           "required": ["zip_path"]})
    async def host_from_zip(args):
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
        path = workspace.path_for(args.get("slug", ""))
        if not os.path.isdir(path):
            return _text({"error": "项目不存在"})
        return _text(workspace.detect_project(path), cfg.max_tool_output)

    @tool("install_dependencies", "为 workspace 项目安装独立依赖（Python/.venv 或 node_modules）",
          {"type": "object", "properties": {"slug": {"type": "string"}}, "required": ["slug"]})
    async def install_dependencies(args):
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
            name = args.get("name", "")
            if name not in process_manager.programs:
                return _text({"error": f"服务不存在: {name}"})
            try:
                if action == "start":
                    ok = await asyncio.to_thread(process_manager.start_process_by_name, name)
                elif action == "stop":
                    ok = await asyncio.to_thread(process_manager.stop_process_by_name, name, 3)
                else:
                    await asyncio.to_thread(process_manager.stop_process_by_name, name, 3)
                    await asyncio.sleep(1)
                    ok = await asyncio.to_thread(process_manager.start_process_by_name, name)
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

    tools = [
        list_services, get_service, get_service_logs, get_workspace_info,
        get_runtime_status, host_from_zip, host_from_git, detect_project,
        install_dependencies, create_service, start_service, stop_service,
        restart_service,
    ]
    return create_sdk_mcp_server(name="launcher", version="1.0.0", tools=tools)
