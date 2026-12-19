"""工具调用风险分级与路径策略。"""

import fnmatch
import hashlib
import json
import os
import re
import shlex

from .models import RiskAssessment, RISK_LOW, RISK_MEDIUM, RISK_HIGH, RISK_CRITICAL

AUTO_TOOLS = {
    "Read",
    "Glob",
    "Grep",
    "mcp__launcher__list_services",
    "mcp__launcher__get_service",
    "mcp__launcher__get_service_logs",
    "mcp__launcher__get_workspace_info",
    "mcp__launcher__get_runtime_status",
    "mcp__launcher__list_tasks",
    "mcp__launcher__get_task",
    "mcp__launcher__get_task_logs",
    "mcp__calendar__calendar_list",
    "mcp__calendar__calendar_create",
    "mcp__calendar__calendar_update",
    "mcp__calendar__calendar_delete",
    "mcp__calendar__calendar_snooze",
    "mcp__calendar__calendar_journal_list",
    "mcp__calendar__calendar_journal_save",
    "mcp__calendar__calendar_journal_delete",
}
CALENDAR_MCP = {
    "mcp__calendar__calendar_list",
    "mcp__calendar__calendar_create",
    "mcp__calendar__calendar_update",
    "mcp__calendar__calendar_delete",
    "mcp__calendar__calendar_snooze",
    "mcp__calendar__calendar_journal_list",
    "mcp__calendar__calendar_journal_save",
    "mcp__calendar__calendar_journal_delete",
}

# 客户端只读诊断工具：只读取用户自己的电脑客户端，不修改任何内容。
CLIENT_READONLY_MCP = {
    "mcp__client__client_system_info",
    "mcp__client__client_disk_usage",
    "mcp__client__client_list_dir",
    "mcp__client__client_search_files",
    "mcp__client__client_large_files",
    "mcp__client__client_cleanup_scan",
    "mcp__client__client_read_file",
}

# 客户端写文件操作。
CLIENT_FILE_MCP = {
    "mcp__client__client_write_file",
    "mcp__client__client_edit_file",
    "mcp__client__client_move_path",
    "mcp__client__client_copy_path",
    "mcp__client__client_delete_path",
    "mcp__client__client_reveal_path",
}

# 客户端命令与脚本。
CLIENT_COMMAND_MCP = {
    "mcp__client__client_run_command",
    "mcp__client__client_run_script",
}

# 客户端注册表操作。
CLIENT_REGISTRY_MCP = {
    "mcp__client__client_registry_read",
    "mcp__client__client_registry_write",
    "mcp__client__client_registry_delete",
}

# 客户端管理员提权。
CLIENT_ADMIN_MCP = {
    "mcp__client__client_run_elevated",
}

CLIENT_ALL_MCP = (
    CLIENT_READONLY_MCP | CLIENT_FILE_MCP | CLIENT_COMMAND_MCP
    | CLIENT_REGISTRY_MCP | CLIENT_ADMIN_MCP
)

WRITE_TOOLS = {"Write", "Edit", "MultiEdit", "NotebookEdit"}

MUTATING_MCP = {
    "mcp__launcher__host_from_git",
    "mcp__launcher__host_from_zip",
    "mcp__launcher__detect_project",
    "mcp__launcher__install_dependencies",
    "mcp__launcher__create_service",
    "mcp__launcher__add_service",
    "mcp__launcher__start_service",
    "mcp__launcher__stop_service",
    "mcp__launcher__restart_service",
    "mcp__launcher__remove_service",
    "mcp__launcher__add_task",
    "mcp__launcher__update_task",
    "mcp__launcher__remove_task",
    "mcp__launcher__run_task",
    "mcp__launcher__stop_task",
}

DANGEROUS_COMMAND_PATTERNS = [
    r"(?i)\bformat\s+[a-z]:",
    r"(?i)\bdiskpart\b",
    r"(?i)\bmkfs\b",
    r"(?i)\bshutdown\s+/(s|r|f)",
    r"(?i)\brd\s+/s\s+/q\s+[a-z]:\\?\s*$",
    r"(?i)\bdel\s+/[fs]\s+/[sq]\s+[a-z]:\\?\s*$",
    r"(?i)\breg\s+delete\s+hklm",
    r"(?i)\bbcdedit\b",
    r"(?i)\bcipher\s+/w",
    r"(?i)\bnet\s+user\s+\S+\s+.*\s+/add",
    r"(?i)\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+/(?:\s|$|[;&|])",
    r"(?i)\brm\s+-[a-z]*f[a-z]*r[a-z]*\s+/(?:\s|$|[;&|])",
    r"(?i)\brm\s+-rf\s+[a-z]:[\\/]?\s*(?:$|[;&|])",
    r"(?i)(curl|wget|iwr|invoke-webrequest).*\|\s*(bash|sh|iex|invoke-expression)",
    r"(?i)\b(iex|invoke-expression)\b",
]

DANGEROUS_META_RE = re.compile(r"[`$\n\r]|<\s*\(|>\s*\(")
SAFE_REDIRECT_RE = re.compile(
    r"(?i)(?:[12]?\s*>>?\s*(?:/dev/null|nul)\b|2>&1\b|1>&2\b|&>\s*(?:/dev/null|nul)\b)"
)

BASH_READONLY_PROGRAMS = {
    "dir", "ls", "cat", "type", "head", "tail", "more", "find", "where",
    "which", "grep", "rg", "wc", "sort", "uniq", "echo", "pwd", "tree",
    "tasklist", "netstat", "systeminfo", "whoami",
    "get-childitem", "gci", "get-content", "gc", "get-process", "gps",
    "get-service", "gsv", "get-command", "gcm", "get-location", "gl",
    "test-path", "resolve-path", "select-string", "sls", "measure-object",
}

BASH_GIT_READONLY = {
    "status", "diff", "log", "show", "rev-parse", "blame", "ls-files",
    "describe", "shortlog", "show-ref", "for-each-ref", "whatchanged",
}

BASH_PYTHON_PROJECT_MODULES = {"pytest", "unittest", "py_compile", "compileall"}

SENSITIVE_BASH_RE = re.compile(
    r"(?i)(?:^|[\s\"'=])(?:[A-Za-z]:[\\/][^\s\"']*[\\/])?(?:account|config)[\\/]"
    r"|\.env\b"
    r"|(?:password|passwd|token|secret|credential)\s*[:=]"
    r"|--(?:password|passwd|token|secret|api[_-]?key)\b"
    r"|id_rsa|\.key\b|\.pem\b|\.crt\b|settings\.json"
)


def split_shell_segments(command):
    """按未引用的 ; | || & && 切分命令；保留 2>&1 / &> 这类重定向。"""
    segments = []
    buf = []
    quote = None
    index = 0
    length = len(command)
    while index < length:
        char = command[index]
        if quote:
            buf.append(char)
            if char == quote:
                quote = None
            index += 1
            continue
        if char in ("'", '"'):
            quote = char
            buf.append(char)
            index += 1
            continue
        if char in (";", "|", "&"):
            previous = buf[-1] if buf else ""
            following = command[index + 1] if index + 1 < length else ""
            if char == "&" and (previous == ">" or following == ">"):
                buf.append(char)
                index += 1
                continue
            segments.append("".join(buf).strip())
            buf = []
            if following == char:
                index += 1
            index += 1
            continue
        buf.append(char)
        index += 1
    segments.append("".join(buf).strip())
    return [segment for segment in segments if segment]


def strip_safe_redirects(segment):
    previous = None
    while previous != segment:
        previous = segment
        segment = SAFE_REDIRECT_RE.sub(" ", segment)
    return segment.strip()


def has_unquoted_redirect(text):
    quote = None
    for char in text:
        if quote:
            if char == quote:
                quote = None
        elif char in ("'", '"'):
            quote = char
        elif char in "<>":
            return True
    return False


class RiskPolicy:
    def __init__(self, config):
        self.config = config
        self.roots = config.allowed_roots
        self.project_root = os.path.normcase(os.path.abspath(config.project_root))
        self.workspace_root = os.path.normcase(os.path.abspath(config.workspace_root))

    # ---------- path helpers ----------
    def inside_roots(self, path):
        try:
            real = os.path.normcase(os.path.realpath(path))
        except Exception:
            return False
        for root in self.roots:
            if real == root or real.startswith(root + os.sep):
                return True
        return False

    def sensitive_reason(self, path):
        try:
            real = os.path.normcase(os.path.realpath(path))
        except Exception:
            return ""
        rel = ""
        if real.startswith(self.project_root + os.sep):
            rel = os.path.relpath(real, self.project_root)
        parts = [p for p in re.split(r"[\\/]+", rel.lower()) if p]
        if parts:
            head = parts[0]
            if head in (".git", ".claude", "account"):
                return f"敏感目录: {head}"
            if head == "config":
                return "敏感目录: config"
            if head == "data":
                return "敏感目录: data"
        name = os.path.basename(real)
        for pattern in self.config.sensitive_paths:
            if any(ch in pattern for ch in "*?[]"):
                if fnmatch.fnmatch(name.lower(), pattern.lower()):
                    return f"敏感文件: {name}"
            elif pattern.lower() in parts:
                return f"敏感路径: {pattern}"
        if name.lower() in (".env", "settings.json"):
            return f"敏感文件: {name}"
        return ""

    def _extract_paths(self, tool_name, input_data):
        if not isinstance(input_data, dict):
            return []
        keys = {
            "Read": ["file_path"],
            "Write": ["file_path"],
            "Edit": ["file_path"],
            "MultiEdit": ["file_path"],
            "NotebookEdit": ["notebook_path"],
            "Glob": ["path"],
            "Grep": ["path"],
        }.get(tool_name)
        if keys:
            paths = [input_data.get(k) for k in keys if input_data.get(k)]
        elif tool_name == "Bash":
            paths = []
        else:
            path_keys = ("path", "directory", "dir", "cwd")
            paths = [
                v for k, v in input_data.items()
                if isinstance(v, str) and ("path" in k.lower() or k.lower() in path_keys)
            ]
        result = []
        for p in paths:
            try:
                result.append(self.config.resolve(p))
            except Exception:
                continue
        return result

    # ---------- bash policy ----------
    @staticmethod
    def _program(token):
        name = os.path.basename(str(token or "").strip("\"'")).lower()
        if name.endswith(".exe"):
            name = name[:-4]
        return name

    def _project_paths_ok(self, command):
        """项目开发命令只允许项目/工作区内的绝对路径，以及不逃逸的相对路径。"""
        roots = [self.project_root, self.workspace_root]
        for match in re.finditer(r"[A-Za-z]:[\\/][^\s\"']*", command):
            path = os.path.normcase(os.path.abspath(match.group(0).strip("\"'")))
            if not any(path == root or path.startswith(root + os.sep) for root in roots):
                return False
        if re.search(r"(^|[\s\"'=])\.\.[\\/]", command):
            return False
        if "\\\\" in command:  # UNC 路径
            return False
        return True

    def classify_bash(self, command):
        result = self._classify_bash(command)
        if result.auto_allow and not self.config.bash_readonly_auto:
            result.auto_allow = False
            result.level = RISK_MEDIUM
            result.reason = (result.reason + "（只读自动放行已关闭）").strip()
        return result

    def _classify_bash(self, command):
        command = str(command or "").strip()
        if not command:
            return RiskAssessment(level=RISK_LOW, auto_allow=True,
                                  reason="空命令", summary="", category="read_only")

        for pattern in DANGEROUS_COMMAND_PATTERNS:
            if re.search(pattern, command):
                return RiskAssessment(level=RISK_CRITICAL, reason="检测到高危系统命令",
                                      deny=True, summary=command, category="system")

        if SENSITIVE_BASH_RE.search(command):
            return RiskAssessment(level=RISK_HIGH, reason="命令涉及敏感路径/凭据",
                                  summary=command, category="sensitive")

        if DANGEROUS_META_RE.search(command):
            return RiskAssessment(level=RISK_HIGH, reason="命令包含替换/子 shell，需要确认",
                                  summary=command, category="compound")

        segments = split_shell_segments(command)
        if not segments:
            return RiskAssessment(level=RISK_HIGH, reason="空命令",
                                  summary=command, category="compound")

        results = []
        for segment in segments:
            cleaned = strip_safe_redirects(segment)
            if not cleaned:
                results.append(RiskAssessment(
                    level=RISK_HIGH, reason="只有重定向的空命令",
                    summary=command, category="compound",
                ))
                continue
            results.append(self._classify_simple(cleaned))

        denied = [item for item in results if item.deny]
        if denied:
            first = denied[0]
            return RiskAssessment(level=first.level, reason=first.reason, deny=True,
                                  summary=command, category=first.category)

        high = [item for item in results if item.level in (RISK_HIGH, RISK_CRITICAL)]
        if high:
            first = high[0]
            return RiskAssessment(
                level=first.level, reason=f"组合命令包含：{first.reason}",
                summary=command, category=first.category,
            )

        project = [item for item in results if item.category == "project_dev"]
        if project:
            return RiskAssessment(level=RISK_MEDIUM, reason="项目开发管道/组合命令",
                                  summary=command, category="project_dev")

        return RiskAssessment(level=RISK_LOW, auto_allow=True,
                              reason="只读管道/组合命令", summary=command,
                              category="read_only")

    def _classify_simple(self, command):
        command = str(command or "").strip()
        if not command:
            return RiskAssessment(level=RISK_HIGH, reason="空命令",
                                  summary="", category="compound")

        for pattern in DANGEROUS_COMMAND_PATTERNS:
            if re.search(pattern, command):
                return RiskAssessment(level=RISK_CRITICAL, reason="检测到高危系统命令",
                                      deny=True, summary=command, category="system")

        if SENSITIVE_BASH_RE.search(command):
            return RiskAssessment(level=RISK_HIGH, reason="命令涉及敏感路径/凭据",
                                  summary=command, category="sensitive")

        if has_unquoted_redirect(command):
            return RiskAssessment(level=RISK_HIGH, reason="命令包含文件重定向，需要确认",
                                  summary=command, category="compound")

        try:
            tokens = shlex.split(command, posix=True)
        except ValueError:
            return RiskAssessment(level=RISK_HIGH, reason="无法安全解析的命令",
                                  summary=command, category="compound")
        if not tokens:
            return RiskAssessment(level=RISK_HIGH, reason="空命令",
                                  summary=command, category="compound")

        program = self._program(tokens[0])
        args = tokens[1:]

        if program in ("powershell", "pwsh", "cmd", "bash", "sh", "zsh", "sudo"):
            return RiskAssessment(level=RISK_HIGH, reason="通过 shell 包装执行，需要确认",
                                  summary=command, category="system")

        if program in BASH_READONLY_PROGRAMS:
            if program == "find" and any(
                    flag in args for flag in
                    ("-exec", "-execdir", "-delete", "-ok", "-okdir",
                     "-fprint", "-fprintf", "-fls")):
                return RiskAssessment(level=RISK_HIGH, reason="find 执行了写/删动作",
                                      summary=command, category="mutating")
            if program == "sort" and any(
                    item in ("-o", "--output") or item.startswith("--output=")
                    for item in args):
                return RiskAssessment(level=RISK_HIGH, reason="sort 写入文件，需要确认",
                                      summary=command, category="mutating")
            if program == "tree" and any(
                    item == "-o" or item.startswith("--output")
                    for item in args):
                return RiskAssessment(level=RISK_HIGH, reason="tree 写入文件，需要确认",
                                      summary=command, category="mutating")
            return RiskAssessment(level=RISK_LOW, auto_allow=True,
                                  reason="只读检查命令", summary=command,
                                  category="read_only")

        if program == "git":
            return self._classify_git(command, args)

        if program in ("python", "py"):
            return self._classify_python(command, args)

        if program in ("pip", "pip3"):
            if args and args[0].lower() in ("list", "show", "freeze", "--version", "-v"):
                return RiskAssessment(level=RISK_LOW, auto_allow=True,
                                      reason="只读 pip 查询", summary=command,
                                      category="read_only")
            return RiskAssessment(level=RISK_HIGH, reason="修改 Python 环境，需要确认",
                                  summary=command, category="mutating")

        if program == "npm":
            return self._classify_npm(command, args)

        if program in ("pytest", "py.test"):
            if self._project_paths_ok(command):
                return RiskAssessment(level=RISK_MEDIUM, reason="项目内测试命令",
                                      summary=command, category="project_dev")
            return RiskAssessment(level=RISK_HIGH, reason="测试命令访问了项目外路径",
                                  summary=command, category="mutating")

        if program in ("node", "nodejs"):
            if args and args[0].lower() in ("--version", "-v"):
                return RiskAssessment(level=RISK_LOW, auto_allow=True,
                                      reason="只读版本查询", summary=command,
                                      category="read_only")
            return RiskAssessment(level=RISK_HIGH, reason="执行 Node 脚本，需要确认",
                                  summary=command, category="mutating")

        if program in ("npx", "pnpx", "uvx"):
            return RiskAssessment(level=RISK_HIGH, reason="临时执行第三方包，需要确认",
                                  summary=command, category="mutating")

        if program in ("curl", "wget", "iwr", "invoke-webrequest", "ssh", "scp", "ftp"):
            return RiskAssessment(level=RISK_HIGH, reason="网络访问，需要确认",
                                  summary=command, category="network")

        return RiskAssessment(level=RISK_HIGH, reason="未列入自动放行的命令，需要确认",
                              summary=command, category="mutating")

    def _classify_git(self, command, args):
        if not args:
            return RiskAssessment(level=RISK_LOW, auto_allow=True,
                                  reason="只读 git 查询", summary=command,
                                  category="read_only")
        sub = args[0].lower()
        rest = [item.lower() for item in args[1:]]
        if sub in BASH_GIT_READONLY:
            if any(item in ("--output", "--ext-diff") for item in rest):
                return RiskAssessment(level=RISK_HIGH, reason="git 输出到文件/外部程序",
                                      summary=command, category="mutating")
            return RiskAssessment(level=RISK_LOW, auto_allow=True,
                                  reason="只读 git 查询", summary=command,
                                  category="read_only")
        if sub == "branch":
            mutating = {"-d", "--delete", "-m", "--move", "-c", "--copy", "-D", "-M", "-C",
                        "--set-upstream-to", "--unset-upstream"}
            if not any(item in mutating for item in rest):
                return RiskAssessment(level=RISK_LOW, auto_allow=True,
                                      reason="只读 git branch 查询", summary=command,
                                      category="read_only")
        if sub == "remote":
            if not rest or all(item in ("-v", "--verbose") for item in rest):
                return RiskAssessment(level=RISK_LOW, auto_allow=True,
                                      reason="只读 git remote 查询", summary=command,
                                      category="read_only")
        if sub == "tag":
            mutating = {"-d", "--delete", "-a", "--annotate", "-s", "--sign", "-f", "--force"}
            if not any(item in mutating for item in rest):
                return RiskAssessment(level=RISK_LOW, auto_allow=True,
                                      reason="只读 git tag 查询", summary=command,
                                      category="read_only")
        if sub == "config":
            if any(item in ("--get", "--get-all", "--list", "-l") for item in rest):
                return RiskAssessment(level=RISK_LOW, auto_allow=True,
                                      reason="只读 git config 查询", summary=command,
                                      category="read_only")
            return RiskAssessment(level=RISK_HIGH, reason="修改 git 配置，需要确认",
                                  summary=command, category="mutating")
        if sub == "stash" and rest and rest[0] in ("list", "show"):
            return RiskAssessment(level=RISK_LOW, auto_allow=True,
                                  reason="只读 git stash 查询", summary=command,
                                  category="read_only")
        return RiskAssessment(level=RISK_HIGH, reason="git 写操作/网络操作，需要确认",
                              summary=command, category="mutating")

    def _classify_python(self, command, args):
        if not args:
            return RiskAssessment(level=RISK_HIGH, reason="未指定 Python 操作，需要确认",
                                  summary=command, category="mutating")
        first = args[0].lower()
        if first in ("--version", "-v", "--help", "-h"):
            return RiskAssessment(level=RISK_LOW, auto_allow=True,
                                  reason="只读 Python 查询", summary=command,
                                  category="read_only")
        if first in ("-c", "--command"):
            return RiskAssessment(level=RISK_HIGH, reason="内联 Python 代码，需要确认",
                                  summary=command, category="system")
        if first == "-m" and len(args) >= 2:
            module = args[1].lower()
            if module == "pip":
                if len(args) >= 3 and args[2].lower() in ("list", "show", "freeze", "--version"):
                    return RiskAssessment(level=RISK_LOW, auto_allow=True,
                                          reason="只读 pip 查询", summary=command,
                                          category="read_only")
                return RiskAssessment(level=RISK_HIGH, reason="修改 Python 环境，需要确认",
                                      summary=command, category="mutating")
            if module in BASH_PYTHON_PROJECT_MODULES:
                if self._project_paths_ok(command):
                    return RiskAssessment(level=RISK_MEDIUM, reason="项目内 Python 开发命令",
                                          summary=command, category="project_dev")
                return RiskAssessment(level=RISK_HIGH, reason="Python 命令访问了项目外路径",
                                      summary=command, category="mutating")
        return RiskAssessment(level=RISK_HIGH, reason="执行 Python 脚本，需要确认",
                              summary=command, category="mutating")

    def _classify_npm(self, command, args):
        if not args:
            return RiskAssessment(level=RISK_HIGH, reason="未指定 npm 操作，需要确认",
                                  summary=command, category="mutating")
        first = args[0].lower()
        if first in ("--version", "-v", "ls", "list"):
            return RiskAssessment(level=RISK_LOW, auto_allow=True,
                                  reason="只读 npm 查询", summary=command,
                                  category="read_only")
        if first in ("test", "start", "run", "run-script"):
            if self._project_paths_ok(command):
                return RiskAssessment(level=RISK_MEDIUM, reason="项目内 npm 开发命令",
                                      summary=command, category="project_dev")
            return RiskAssessment(level=RISK_HIGH, reason="npm 命令访问了项目外路径",
                                  summary=command, category="mutating")
        return RiskAssessment(level=RISK_HIGH, reason="修改依赖/发布包，需要确认",
                              summary=command, category="mutating")

    # ---------- assessment ----------
    def _assess_client_tool(self, tool_name, input_data):
        """客户端 AI 非只读工具的风险分级（需要审批）。"""
        input_data = input_data or {}
        if tool_name in CLIENT_COMMAND_MCP or tool_name in CLIENT_ADMIN_MCP:
            text = str(
                input_data.get("command") or input_data.get("script") or ""
            )
            for pattern in DANGEROUS_COMMAND_PATTERNS:
                if re.search(pattern, text):
                    return RiskAssessment(
                        level=RISK_CRITICAL, deny=True,
                        reason="包含高危系统命令",
                        summary=f"{tool_name}: {text[:160]}",
                        category="dangerous",
                    )
            if tool_name in CLIENT_ADMIN_MCP:
                return RiskAssessment(
                    level=RISK_HIGH, reason="以管理员权限执行客户端 PowerShell 脚本（会弹出 UAC）",
                    summary=f"{tool_name}: {text[:160]}",
                    category="mutating",
                )
            return RiskAssessment(
                level=RISK_HIGH, reason="在客户端执行命令/脚本",
                summary=f"{tool_name}: {text[:160]}",
                category="mutating",
            )
        if tool_name in CLIENT_REGISTRY_MCP:
            key = str(input_data.get("key") or "")
            if tool_name == "mcp__client__client_registry_read":
                return RiskAssessment(
                    level=RISK_LOW, auto_allow=True, reason="读取客户端注册表",
                    summary=f"{tool_name}: {key}", category="read_only",
                )
            return RiskAssessment(
                level=RISK_HIGH, reason="修改客户端注册表",
                summary=f"{tool_name}: {key}", category="mutating",
            )
        if tool_name in CLIENT_FILE_MCP:
            target = str(
                input_data.get("path") or input_data.get("target")
                or input_data.get("source") or ""
            )
            return RiskAssessment(
                level=RISK_HIGH, reason="修改客户端文件",
                summary=f"{tool_name}: {target}", category="mutating",
            )
        return None

    def assess_admin(self, tool_name, input_data):
        """SuperAdmin：全盘可访问，写操作/命令仍需审批；仅硬拦高危系统命令。"""
        input_data = input_data or {}
        if tool_name in CALENDAR_MCP:
            return RiskAssessment(
                level=RISK_LOW, auto_allow=True, reason="读写个人日历与待办",
                summary=tool_name, category="read_only",
            )
        if tool_name in CLIENT_READONLY_MCP:
            return RiskAssessment(level=RISK_LOW, auto_allow=True,
                                  reason="客户端只读诊断", summary=tool_name,
                                  category="read_only")
        client_risk = self._assess_client_tool(tool_name, input_data)
        if client_risk is not None:
            return client_risk
        if tool_name == "Bash":
            command = str(input_data.get("command") or input_data.get("cmd") or "").strip()
            return self.classify_bash(command)
        if tool_name in ("TaskOutput", "TaskStop"):
            return RiskAssessment(
                level=RISK_LOW, auto_allow=True,
                reason="查看/停止后台任务", summary=tool_name,
            )
        if tool_name in WRITE_TOOLS:
            return RiskAssessment(level=RISK_HIGH, reason="写入文件",
                                  summary=f"{tool_name}: {input_data.get('file_path', '')}")
        if tool_name in MUTATING_MCP:
            return RiskAssessment(level=RISK_HIGH, reason="修改托管服务/工作区",
                                  summary=tool_name)
        return RiskAssessment(level=RISK_MEDIUM, reason="SuperAdmin 操作", summary=tool_name)

    def assess(self, tool_name, input_data):
        input_data = input_data or {}
        if tool_name in CLIENT_READONLY_MCP:
            return RiskAssessment(level=RISK_LOW, auto_allow=True,
                                  reason="客户端只读诊断", summary=tool_name,
                                  category="read_only")
        client_risk = self._assess_client_tool(tool_name, input_data)
        if client_risk is not None:
            return client_risk
        paths = self._extract_paths(tool_name, input_data)

        for path in paths:
            reason = self.sensitive_reason(path)
            if reason:
                return RiskAssessment(
                    level=RISK_CRITICAL, reason=reason, deny=True,
                    summary=f"{tool_name}: {reason}",
                )

        outside = [p for p in paths if not self.inside_roots(p)]

        if tool_name in AUTO_TOOLS:
            if outside:
                return RiskAssessment(
                    level=RISK_MEDIUM,
                    reason="访问项目/workspace 之外的路径",
                    auto_allow=False,
                    summary=f"{tool_name}: {outside[0]}",
                )
            return RiskAssessment(level=RISK_LOW, auto_allow=True,
                                  summary=f"{tool_name}: {paths[0] if paths else 'auto'}")

        if tool_name == "Bash":
            command = str(input_data.get("command") or input_data.get("cmd") or "").strip()
            return self.classify_bash(command)

        if tool_name in WRITE_TOOLS:
            target = paths[0] if paths else ""
            reason = "写入工作区之外的路径" if outside else "写入文件"
            return RiskAssessment(level=RISK_HIGH, reason=reason,
                                  summary=f"{tool_name}: {target}")

        if tool_name in MUTATING_MCP:
            return RiskAssessment(level=RISK_HIGH, reason="修改托管服务/工作区",
                                  summary=tool_name)

        if tool_name.startswith("mcp__launcher__"):
            return RiskAssessment(level=RISK_MEDIUM, reason="调用自定义工具",
                                  summary=tool_name)

        return RiskAssessment(level=RISK_MEDIUM, reason="未知工具",
                              summary=tool_name)

    @staticmethod
    def matcher_for(tool_name, input_data):
        payload = json.dumps(input_data or {}, sort_keys=True, ensure_ascii=False, default=str)
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()
