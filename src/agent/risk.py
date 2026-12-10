"""工具调用风险分级与路径策略。"""

import fnmatch
import hashlib
import json
import os
import re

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
}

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
]

SHELL_META = re.compile(r"[;&|><`$]")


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

    # ---------- assessment ----------
    def assess_admin(self, tool_name, input_data):
        """SuperAdmin：全盘可访问，写操作/命令仍需审批；仅硬拦高危系统命令。"""
        input_data = input_data or {}
        if tool_name == "Bash":
            command = str(input_data.get("command") or input_data.get("cmd") or "").strip()
            for pattern in DANGEROUS_COMMAND_PATTERNS:
                if re.search(pattern, command):
                    return RiskAssessment(
                        level=RISK_CRITICAL, reason="检测到高危系统命令", deny=True,
                        summary=command,
                    )
            return RiskAssessment(level=RISK_HIGH, reason="执行本地命令", summary=command)
        if tool_name in WRITE_TOOLS:
            return RiskAssessment(level=RISK_HIGH, reason="写入文件",
                                  summary=f"{tool_name}: {input_data.get('file_path', '')}")
        if tool_name in MUTATING_MCP:
            return RiskAssessment(level=RISK_HIGH, reason="修改托管服务/工作区",
                                  summary=tool_name)
        return RiskAssessment(level=RISK_MEDIUM, reason="SuperAdmin 操作", summary=tool_name)

    def assess(self, tool_name, input_data):
        input_data = input_data or {}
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
            for pattern in DANGEROUS_COMMAND_PATTERNS:
                if re.search(pattern, command):
                    return RiskAssessment(
                        level=RISK_CRITICAL, reason="检测到高危系统命令", deny=True,
                        summary=command,
                    )
            risk = RISK_HIGH if SHELL_META.search(command) else RISK_HIGH
            return RiskAssessment(level=risk, reason="执行本地命令", summary=command)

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
