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
        "{{language}}": reply_language,
    }
    text = template
    for key, value in variables.items():
        text = text.replace(key, str(value))
    return text.strip() + "\n"
