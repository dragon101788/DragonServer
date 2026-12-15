"""Agent 系统提示词：模板 + 用户自定义文件。

默认提示词只是模板（prompt_templates/admin.md、user.md）。用户在 AI 会话页
创建自定义提示词后，模板会复制到 account/<用户名>/agent_prompt.md，
最终提示词完全以该文件为准，只做运行时变量替换。
"""

import os

TEMPLATE_DIR = os.path.join(os.path.dirname(__file__), "prompt_templates")


def load_prompt_template(is_admin):
    """读取内置模板原文（保留 {{变量}} 占位符）。"""
    name = "admin.md" if is_admin else "user.md"
    try:
        with open(os.path.join(TEMPLATE_DIR, name), "r", encoding="utf-8") as f:
            return f.read()
    except OSError:
        return ""


def _context_block(context_path, is_admin):
    path = (context_path or "").strip()
    if not path:
        return ""
    if is_admin:
        return (
            f"当前对话目录（WebDAV 虚拟路径）：{path}\n"
            "直接在当前 cwd 中读写文件；用户给出的相对路径以该目录为基准。"
        )
    return (
        f"当前对话目录（WebDAV 虚拟路径）：{path}\n"
        "文件工具使用 WebDAV 虚拟路径；以此目录作为工作基准。"
    )


def _write_block(file_write):
    """普通用户开启写权限后追加的能力说明；未开启时为空。"""
    if not file_write:
        return ""
    return (
        "## 写权限（已开启）\n\n"
        "只能在 WebDAV 主目录（\"/\" 下，不含虚拟目录）内修改文件：\n"
        "- mcp__files__write_file(path=\"/...\", content=\"...\", overwrite=false)  新建或整体覆盖\n"
        "- mcp__files__edit_file(path=\"/...\", old_text=\"...\", new_text=\"...\", replace_all=false)  精确替换\n"
        "- mcp__files__make_dir(path=\"/...\")  创建目录\n"
        "- mcp__files__move_file(source=\"/...\", target=\"/...\")  重命名/移动\n"
        "- mcp__files__delete_file(path=\"/...\", confirm=true, recursive=false)  删除（不可恢复）\n\n"
        "写入规则：\n"
        "- 修改已有文件优先用 edit_file，保留其余内容；只有整体重写才用 write_file(overwrite=true)。\n"
        "- 覆盖、移动、删除前先向用户说明会改动哪些文件；删除必须由用户明确同意。\n"
        "- 父目录不存在时先 make_dir；单次写入不超过 2MB。\n"
        "- 虚拟目录始终只读；不能执行命令或访问主目录之外的路径。"
    )


def _light_service_block(file_write):
    """普通用户的站点/轻服务开发说明；写工具和调试工具按写权限开关列出。"""
    tools = "- mcp__files__service_logs(lines=50)：查看自己轻服务的 console 输出、加载错误与房间日志\n"
    if file_write:
        tools += (
            "- mcp__files__service_request(method, path=\"/api/...\", query, headers, body)："
            "直接请求自己的轻服务接口，返回状态码、响应头和响应体\n"
            "- mcp__files__service_room_test(room, actions=[...])：模拟多个 WebSocket 客户端测试房间钩子，"
            "建议使用 test_ 开头的临时房间号\n"
        )
    edit_line = (
        "你可以直接用写工具修改它们。" if file_write
        else "在设置页开启 AI 写文件权限后即可修改它们。"
    )
    return (
        "## 站点与轻服务（游戏/站点开发）\n\n"
        "用户站点由静态前端和可选的轻服务后端组成，两者都在该用户的 WebDAV 目录内：\n"
        "- 静态文件（如 /网站 下的 html/js/css）：改完刷新浏览器立即生效；服务代码目录 /service 不会通过静态站点暴露。\n"
        "- 轻服务入口是 /service/main.js，站点子域的 /api/* 请求会转发给它"
        "（保留路径 /api/vfs/*、/api/list_files、/api/check_path 除外）。\n"
        "- 修改 /service/main.js 后下一次请求自动重载，不需要重启服务，也不需要 SuperAdmin 权限；"
        + edit_line + "\n\n"
        "main.js 约定：\n"
        "- 只支持 `export default { async fetch(req, env) { ... }, room: { ... } }` 或 "
        "`module.exports = ...`；不支持 import 和其他 export 语句。\n"
        "- 运行在 QuickJS 沙箱：没有 Node/浏览器 API（无 require/import、fs、fetch、setTimeout/setInterval）；"
        "单次调用 3 秒超时，请求体上限 64KB，响应上限 2MB，内存 64MB，源码上限 512KB。\n"
        "- req: { method, path, url, query, headers, body, ip, json(), text() }；"
        "返回 env.json(data, status?, headers?) / env.text(...) 或 { status?, headers?, body? } / { status?, json? }。\n"
        "- env: user；db.query(sql, params?)（仅 SELECT/WITH/VALUES）、db.get(...)、db.run(...)"
        "（INSERT/UPDATE/DELETE/REPLACE/CREATE/ALTER/DROP），每用户独立 SQLite，上限 20MB；"
        "store.get/set/remove/list 键值存储；crypto.sha256/hmacSha256/randomHex；json/text；"
        "console.log/warn/error 写入服务日志。\n"
        "- room: { tickMs（0 或 30-1000 毫秒）, maxClients（1-16）, init, onJoin, onMessage, onLeave, tick }；"
        "钩子收到最新的 room.state（普通 JSON 对象，平台自动保存；保存在运行时内存，重启或空房间清理后丢失，"
        "长期数据用 env.db 持久化）；room 提供 send(clientId, msg)、broadcast(msg, {except})、"
        "reject(clientId, detail)、end()；client 提供 id、query、headers、ip"
        "（onJoin 中可用 client.query.token 校验后 room.reject）；客户端连接 "
        "/ws/room?room=<房间号>&token=<令牌>，消息必须是 JSON 文本。\n\n"
        "调试工具：\n" + tools +
        "改动后主动用这些工具请求接口、查看日志或模拟房间验证；不要声称轻服务开发需要 SuperAdmin 权限。"
    )


def render_agent_system_prompt(
    config,
    service_names=None,
    is_admin=True,
    virtual_labels=None,
    context_path=None,
    prompt_text=None,
    file_write=False,
    language=None,
):
    """把模板/用户文件里的变量替换成运行环境。"""
    template = prompt_text if (prompt_text or "").strip() else load_prompt_template(is_admin)
    reply_language = "English" if str(language or "").lower() == "en" else "中文"
    variables = {
        "{{project_root}}": config.project_root,
        "{{workspace_root}}": config.workspace_root,
        "{{services}}": "、".join(service_names or []) or "（暂无）",
        "{{virtual_labels}}": "、".join(virtual_labels or []) or "（无）",
        "{{context_block}}": _context_block(context_path, is_admin),
        "{{write_block}}": _write_block(file_write) if not is_admin else "",
        "{{light_service_block}}": _light_service_block(file_write) if not is_admin else "",
        "{{language}}": reply_language,
    }
    text = template
    for key, value in variables.items():
        text = text.replace(key, str(value))
    return text.strip() + "\n"
