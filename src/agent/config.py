"""Agent 配置与本地环境探测。"""

import json
import os
import shutil
import subprocess

from src.config import PythonConfig
import Resource

DEFAULT_CONFIG = {
    "cli_path": "",
    "model": "",
    "workspace_dir": "workspace",
    "data_dir": "data/agent",
    "db_path": "data/agent/agent.db",
    "max_turns": 30,
    "max_concurrent_turns": 2,
    "idle_timeout_min": 30,
    "approval_timeout_sec": 300,
    "max_tool_output": 8192,
    "reserved_ports": [8001, 8443, 8800, 8801, 8804, 8866, 8900, 8901, 8980],
    "host_port_start": 9000,
    "host_port_end": 9999,
    "git_timeout_sec": 180,
    "install_timeout_sec": 900,
    "disallowed_tools": ["Task", "BashOutput", "KillShell", "WebFetch"],
    "allowed_roots": [],
    "sensitive_paths": [".claude", "account", "config", "data/agent", "*.key", "*.crt", ".env"],
}


class AgentConfig:
    """读取 config/agent.py，并解析出运行期路径与 CLI 信息。"""

    def __init__(self):
        self.cfg = PythonConfig("config/agent.py", default_config=DEFAULT_CONFIG)
        self.project_root = os.path.abspath(Resource.get_executable_path())
        self.workspace_root = self._resolve(self.cfg.get("workspace_dir") or "workspace")
        self.data_dir = self._resolve(self.cfg.get("data_dir") or "data/agent")
        self.db_path = self._resolve(self.cfg.get("db_path") or "data/agent/agent.db")
        self.cli_path = self._detect_cli()
        self.cli_version = self._probe_cli()

    def _resolve(self, path):
        if not path:
            return self.project_root
        if os.path.isabs(path):
            return os.path.normpath(path)
        return os.path.normpath(os.path.join(self.project_root, path))

    def resolve(self, path):
        return self._resolve(path)

    @property
    def max_turns(self):
        return int(self.cfg.get("max_turns", 30))

    @property
    def max_concurrent_turns(self):
        return int(self.cfg.get("max_concurrent_turns", 2))

    @property
    def idle_timeout_sec(self):
        return int(self.cfg.get("idle_timeout_min", 30)) * 60

    @property
    def approval_timeout_sec(self):
        return int(self.cfg.get("approval_timeout_sec", 300))

    @property
    def max_tool_output(self):
        return int(self.cfg.get("max_tool_output", 8192))

    @property
    def model(self):
        return (self.cfg.get("model") or "").strip() or None

    @property
    def reserved_ports(self):
        return set(int(p) for p in (self.cfg.get("reserved_ports") or []))

    @property
    def port_range(self):
        start = int(self.cfg.get("host_port_start", 9000))
        end = int(self.cfg.get("host_port_end", 9999))
        return start, end

    @property
    def allowed_roots(self):
        roots = [self.project_root, self.workspace_root]
        for extra in self.cfg.get("allowed_roots") or []:
            roots.append(self._resolve(extra))
        result = []
        for root in roots:
            root = os.path.normcase(os.path.abspath(root))
            if root not in result:
                result.append(root)
        return result

    @property
    def sensitive_paths(self):
        return list(self.cfg.get("sensitive_paths") or [])

    @property
    def disallowed_tools(self):
        return list(self.cfg.get("disallowed_tools") or [])

    def _detect_cli(self):
        override = (self.cfg.get("cli_path") or "").strip()
        if override:
            return override if os.path.exists(override) else ""

        appdata = os.environ.get("APPDATA") or ""
        candidates = []
        if appdata:
            candidates.append(
                os.path.join(
                    appdata, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"
                )
            )
        which = shutil.which("claude.exe")
        if which:
            candidates.append(which)
        candidates.append(os.path.expanduser("~/.local/bin/claude.exe"))
        candidates.append(os.path.expanduser("~/.claude/local/claude.exe"))
        for candidate in candidates:
            if candidate and os.path.exists(candidate):
                return candidate
        return ""

    def _probe_cli(self):
        if not self.cli_path:
            return ""
        try:
            result = subprocess.run(
                [self.cli_path, "--version"],
                capture_output=True,
                text=True,
                timeout=15,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            text = (result.stdout or result.stderr or "").strip()
            return text.splitlines()[0] if text else ""
        except Exception:
            return ""

    def auth_configured(self):
        """只判断是否存在鉴权配置，不读取/返回任何密钥值。"""
        if os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN"):
            return True
        settings = os.path.join(os.path.expanduser("~"), ".claude", "settings.json")
        try:
            with open(settings, "r", encoding="utf-8") as f:
                data = json.load(f)
            env = data.get("env") or {}
            return bool(env.get("ANTHROPIC_API_KEY") or env.get("ANTHROPIC_AUTH_TOKEN"))
        except Exception:
            return False

    def public_info(self):
        """供 /api/agent/health 使用，绝不包含密钥。"""
        return {
            "cli_path": self.cli_path,
            "cli_version": self.cli_version,
            "auth_configured": self.auth_configured(),
            "model": self.model,
            "project_root": self.project_root,
            "workspace_root": self.workspace_root,
            "max_turns": self.max_turns,
            "max_concurrent_turns": self.max_concurrent_turns,
        }


def ensure_dirs(config):
    os.makedirs(config.data_dir, exist_ok=True)
    os.makedirs(os.path.dirname(config.db_path), exist_ok=True)
    os.makedirs(config.workspace_root, exist_ok=True)
