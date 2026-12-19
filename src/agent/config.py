"""Agent 配置与本地环境探测。"""

import ast
import json
import os
import re
import shutil
import subprocess
import tempfile

from src.config import PythonConfig
import Resource

EFFORT_LEVELS = ("low", "medium", "high", "xhigh", "max")
MODEL_RE = re.compile(r"[A-Za-z0-9._:/\[\]@-]{1,120}")

DEFAULT_CONFIG = {
    "cli_path": "",
    "model": "",
    "effort": "",
    "image_blocks": True,
    "bash_readonly_auto": True,
    "bash_project_grant_minutes": 30,
    "workspace_dir": "workspace",
    "data_dir": "workspace/.agent",
    "db_path": "log/agent/audit.db",
    "legacy_db_path": "data/agent/agent.db",
    "max_concurrent_turns": 2,
    "idle_timeout_min": 30,
    # 8805 重启/崩溃后自动继续被中断的 AI 任务
    "auto_resume_max_age_hours": 24,
    "auto_resume_max_chain": 20,
    "auto_resume_delay_sec": 2.0,
    "approval_timeout_sec": 300,
    # AskUserQuestion 单独计时；0 表示不自动超时，等用户回答或主动取消。
    "question_timeout_sec": 0,
    "max_tool_output": 8192,
    "reserved_ports": [8001, 8443, 8800, 8801, 8804, 8805, 8866, 8900, 8901, 8980],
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
        self.data_dir = self._resolve(self.cfg.get("data_dir") or "workspace/.agent")
        self.db_path = self._resolve(self.cfg.get("db_path") or "log/agent/audit.db")
        self.legacy_db_path = self._resolve(
            self.cfg.get("legacy_db_path") or "data/agent/agent.db"
        )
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

    def user_agent_prompt_path(self, username):
        """用户自定义提示词文件：account/<用户名>/agent_prompt.md。"""
        safe_name = str(username or "")
        if not safe_name or safe_name in (".", "..") or os.path.basename(safe_name) != safe_name:
            return None
        return os.path.join(self.project_root, "account", safe_name, "agent_prompt.md")

    def user_agent_settings_path(self, username):
        """用户级 AI 偏好：account/<用户名>/agent_settings.json。"""
        safe_name = str(username or "")
        if not safe_name or safe_name in (".", "..") or os.path.basename(safe_name) != safe_name:
            return None
        return os.path.join(self.project_root, "account", safe_name, "agent_settings.json")

    def _read_user_agent_settings(self, username):
        path = self.user_agent_settings_path(username)
        if not path:
            return {}
        try:
            with open(path, "r", encoding="utf-8") as f:
                saved = json.load(f)
        except (OSError, ValueError):
            return {}
        return saved if isinstance(saved, dict) else {}

    @staticmethod
    def _admin_ai_permissions(username):
        """SuperAdmin 在用户管理中授予该用户的 AI 能力上限。"""
        try:
            from src.account import get_ai_permissions
            return get_ai_permissions(username)
        except Exception:
            return {"server_ai": False, "local_ai": False, "p2p_ai": False}

    def user_agent_settings(self, username):
        """用户默认权限/模型/推理；缺省或非法时回退到全局默认。

        server_ai / local_ai / p2p_ai 返回的是「管理员授权 且 用户自己开启」
        后的生效值；同时附带 ai_permissions 告诉前端哪些开关被管理员限制。
        """
        data = self._read_user_agent_settings(username)
        permission = str(data.get("permission_mode") or "").strip().lower()
        model = str(data.get("model") or "").strip()
        effort = str(data.get("effort") or "").strip().lower()
        language = str(data.get("language") or "").strip().lower()
        limits = self._admin_ai_permissions(username)
        return {
            "permission_mode":
                permission if permission in ("standard", "auto", "bypass") else "standard",
            "model": model or None,
            "effort": effort if effort in EFFORT_LEVELS else None,
            # AI 回复语言：zh = 中文，en = English。
            "language": language if language in ("zh", "en") else "zh",
            # 是否允许 AI 在用户自己的 WebDAV 主目录内写文件（默认关闭）。
            "file_write": self._as_bool(data.get("file_write")),
            # 三种 AI 工作位置分别开关（生效值 = 管理员授权 且 用户偏好）：
            # server_ai：服务器端工具；local_ai：本地 AI（仅控制当前电脑客户端）；
            # p2p_ai：客户端 AI（P2P，经 P2P 控制同账号其他设备）。
            "server_ai": self._as_bool(data.get("server_ai", True)) and bool(limits.get("server_ai")),
            "local_ai": self._as_bool(data.get("local_ai", False)) and bool(limits.get("local_ai")),
            "p2p_ai": self._as_bool(data.get("p2p_ai", False)) and bool(limits.get("p2p_ai")),
            "ai_permissions": {
                "server_ai": bool(limits.get("server_ai")),
                "local_ai": bool(limits.get("local_ai")),
                "p2p_ai": bool(limits.get("p2p_ai")),
            },
            "client_ai_caps": self._client_ai_caps(data),
        }

    CLIENT_AI_CAPS = ("diagnose", "files", "command", "registry", "admin")

    def _client_ai_caps(self, data):
        raw = data.get("client_ai_caps")
        caps = {}
        raw = raw if isinstance(raw, dict) else {}
        for name in self.CLIENT_AI_CAPS:
            if name == "diagnose":
                # 只读诊断默认可用；其它能力默认关闭，后续阶段按需开启。
                caps[name] = self._as_bool(raw.get(name, True))
            else:
                caps[name] = self._as_bool(raw.get(name, False))
        return caps

    @staticmethod
    def _as_bool(value):
        if isinstance(value, str):
            return value.strip().lower() in ("1", "true", "yes", "on")
        return bool(value)

    def save_user_agent_settings(self, username, fields):
        """更新用户 AI 偏好，只处理传入的字段并保留其他设置。"""
        path = self.user_agent_settings_path(username)
        if not path:
            raise ValueError("非法用户名")
        data = self._read_user_agent_settings(username)

        if "permission_mode" in fields:
            value = str(fields.get("permission_mode") or "").strip().lower()
            if value not in ("standard", "auto", "bypass"):
                raise ValueError("非法权限模式")
            data["permission_mode"] = value
        if "model" in fields:
            raw = fields.get("model")
            value = "" if raw is None else str(raw).strip()
            if value:
                if not MODEL_RE.fullmatch(value):
                    raise ValueError("非法模型名称")
                data["model"] = value
            else:
                data.pop("model", None)
        if "effort" in fields:
            raw = fields.get("effort")
            value = "" if raw is None else str(raw).strip().lower()
            if value in ("", "default"):
                data.pop("effort", None)
            elif value in EFFORT_LEVELS:
                data["effort"] = value
            else:
                raise ValueError("非法推理深度")
        if "language" in fields:
            value = str(fields.get("language") or "").strip().lower()
            if value not in ("zh", "en"):
                raise ValueError("非法语言")
            data["language"] = value
        if "file_write" in fields:
            data["file_write"] = self._as_bool(fields.get("file_write"))
        for key in ("server_ai", "local_ai", "p2p_ai"):
            if key in fields:
                data[key] = self._as_bool(fields.get(key))
        if "client_ai_caps" in fields:
            raw = fields.get("client_ai_caps")
            if not isinstance(raw, dict):
                raise ValueError("client_ai_caps 必须是对象")
            caps = dict(data.get("client_ai_caps") if isinstance(data.get("client_ai_caps"), dict) else {})
            for name in self.CLIENT_AI_CAPS:
                if name in raw:
                    caps[name] = self._as_bool(raw.get(name))
            data["client_ai_caps"] = caps

        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8", newline="\n") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
        return self.user_agent_settings(username)

    def user_default_permission(self, username):
        return self.user_agent_settings(username)["permission_mode"]

    def client_ai_capability(self, username, capability):
        """用户是否开启了客户端 AI（本地或 P2P）并具备指定能力（如 diagnose）。"""
        settings = self.user_agent_settings(username)
        if not (settings.get("local_ai") or settings.get("p2p_ai")):
            return False
        return bool(settings.get("client_ai_caps", {}).get(capability))

    def user_write_enabled(self, username):
        """普通用户的 AI 是否可在自己的 WebDAV 主目录内写文件。

        需要同时满足：用户在 agent_settings.json 里开启 file_write，
        且其 WebDAV 配置不是只读。虚拟目录不在此列（始终只读）。
        """
        if not self.user_agent_settings(username).get("file_write"):
            return False
        return not bool(self._webdav_config(username).get("readonly"))

    def user_agent_prompt(self, username):
        """读取用户提示词文件；没有或为空时返回空字符串（继续使用模板）。"""
        path = self.user_agent_prompt_path(username)
        if not path:
            return ""
        try:
            with open(path, "r", encoding="utf-8") as f:
                return f.read()
        except OSError:
            return ""

    def _webdav_config(self, username):
        username = str(username or "")
        if not username or username in (".", "..") or os.path.basename(username) != username:
            return {}
        config_path = os.path.join(self.project_root, "account", username, "webdav.py")
        try:
            with open(config_path, "r", encoding="utf-8") as f:
                tree = ast.parse(f.read())
        except (OSError, SyntaxError, ValueError):
            return {}
        for node in tree.body:
            if isinstance(node, ast.Assign) and \
                    any(isinstance(target, ast.Name) and target.id == "config"
                        for target in node.targets):
                try:
                    data = ast.literal_eval(node.value)
                except (ValueError, SyntaxError):
                    return {}
                return data if isinstance(data, dict) else {}
        return {}

    def user_roots(self, username):
        """返回用户 WebDAV 命名空间的根目录列表 [(显示名, 绝对路径)]。

        主目录来自 account/<username>/webdav.py 的 path，虚拟目录来自 virtual_paths。
        """
        safe_name = str(username or "")
        if not safe_name or safe_name in (".", "..") or os.path.basename(safe_name) != safe_name:
            safe_name = "_invalid"
        cfg = self._webdav_config(safe_name)
        primary = cfg.get("path") or os.path.join("account", safe_name, "webdav")
        roots = [("WebDAV 根目录", self._resolve(primary))]
        seen = {os.path.normcase(roots[0][1])}
        virtuals = cfg.get("virtual_paths") or {}
        if isinstance(virtuals, dict):
            for name, item in virtuals.items():
                path = item.get("path") if isinstance(item, dict) else None
                if not path:
                    continue
                resolved = self._resolve(path)
                key = os.path.normcase(resolved)
                if key in seen:
                    continue
                seen.add(key)
                roots.append((str(name), resolved))
        return roots

    def user_home(self, username):
        """用户的 WebDAV 主目录。"""
        roots = self.user_roots(username)
        return roots[0][1] if roots else self.project_root

    def agent_uploads_dir(self, username):
        """聊天附件目录：用户 WebDAV 主目录下的 agent-uploads/。"""
        path = os.path.join(self.user_home(username), "agent-uploads")
        os.makedirs(path, exist_ok=True)
        return os.path.normpath(path)

    def user_db_path(self, username):
        """每个用户的历史对话数据库，放在 account/<用户名>/ 下，与 profile.json 同级。"""
        name = str(username or "")
        if not name or name in (".", "..") or os.path.basename(name) != name:
            raise ValueError("非法用户名")
        return os.path.normpath(os.path.join(self.project_root, "account", name, "agent.db"))

    # ---------- 普通用户隔离运行环境 ----------
    @staticmethod
    def _safe_name(username):
        name = str(username or "guest")
        if not name or name in (".", "..") or os.path.basename(name) != name:
            return "_invalid"
        return re.sub(r"[^A-Za-z0-9_.-]", "_", name)

    def agent_runtime_dir(self):
        base = os.environ.get("LOCALAPPDATA") or os.environ.get("TEMP") or tempfile.gettempdir()
        return os.path.normpath(os.path.join(base, "DragonAgent"))

    def agent_sandbox(self, username):
        """普通用户 CLI 的中立工作目录，不含任何 WebDAV 文件。"""
        path = os.path.join(self.agent_runtime_dir(), "sandbox", self._safe_name(username))
        os.makedirs(path, exist_ok=True)
        return path

    def agent_config_dir(self, username):
        """每个用户独立的 Claude CLI 配置目录，避免共享宿主会话/记忆。"""
        path = os.path.join(self.agent_runtime_dir(), "claude-config", self._safe_name(username))
        os.makedirs(path, exist_ok=True)
        return path

    def claude_env(self):
        """只提取 CLI 需要的鉴权/模型环境变量，不把整个 settings.json 暴露给会话。"""
        keys = (
            "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
            "ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL",
            "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        )
        result = {}
        for key in keys:
            value = os.environ.get(key)
            if value:
                result[key] = value
        settings = os.path.join(os.path.expanduser("~"), ".claude", "settings.json")
        try:
            with open(settings, "r", encoding="utf-8") as f:
                data = json.load(f)
            env = data.get("env") or {}
            for key in keys:
                value = env.get(key)
                if value and key not in result:
                    result[key] = value
        except Exception:
            pass
        return result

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
    def question_timeout_sec(self):
        try:
            return max(0, int(self.cfg.get("question_timeout_sec", 0)))
        except (TypeError, ValueError):
            return 0

    @property
    def max_tool_output(self):
        return int(self.cfg.get("max_tool_output", 8192))

    @property
    def model(self):
        return (self.cfg.get("model") or "").strip() or None

    @property
    def effort(self):
        value = (self.cfg.get("effort") or "").strip().lower()
        return value if value in ("low", "medium", "high", "xhigh", "max") else None

    @property
    def image_blocks(self):
        return bool(self.cfg.get("image_blocks", True))

    @property
    def bash_readonly_auto(self):
        return bool(self.cfg.get("bash_readonly_auto", True))

    @property
    def bash_project_grant_sec(self):
        try:
            return max(0, int(self.cfg.get("bash_project_grant_minutes", 30))) * 60
        except (TypeError, ValueError):
            return 30 * 60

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
            "max_concurrent_turns": self.max_concurrent_turns,
            # 前端据此决定是否订阅全部会话、显示执行中的圈圈（旧后端没有该字段）。
            "conversation_activity": True,
        }


def ensure_dirs(config):
    os.makedirs(config.data_dir, exist_ok=True)
    os.makedirs(os.path.dirname(config.db_path), exist_ok=True)
    os.makedirs(config.workspace_root, exist_ok=True)
