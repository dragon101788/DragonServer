"""监管服务配置：只读解析 config/task_manager.py，不重写用户配置。"""

import ast
import os

import Resource

DEFAULT_CONFIG = {
    "enabled": True,
    "launcher_url": "http://127.0.0.1:8804/",
    "ignore_services": [],
    "cooldown_sec": 900,
    "max_alerts_per_hour": 10,
    "log_max_bytes": 65536,
    "log_lines": 30,
    "email": {
        "enabled": False,
        "dry_run": True,
        "host": "",
        "port": 465,
        "use_ssl": True,
        "use_starttls": False,
        "username": "",
        "password": "",
        "from": "",
        "to": [],
        "subject_prefix": "[DragonServer]",
        "log_lines": 30,
        "send_analysis_followup": False,
    },
}


def _deep_merge(base, override):
    result = dict(base)
    for key, value in (override or {}).items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = _deep_merge(result[key], value)
        else:
            result[key] = value
    return result


def _parse_config(path):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            tree = ast.parse(handle.read())
    except (OSError, SyntaxError, ValueError):
        return {}
    for node in tree.body:
        if not isinstance(node, ast.Assign):
            continue
        for target in node.targets:
            if isinstance(target, ast.Name) and target.id == "config":
                try:
                    value = ast.literal_eval(node.value)
                except (ValueError, SyntaxError):
                    return {}
                return value if isinstance(value, dict) else {}
    return {}


class SupervisorConfig:
    def __init__(self, path="config/task_manager.py"):
        self.project_root = os.path.abspath(Resource.get_executable_path())
        self.path = self.resolve(path)
        self._mtime = None
        self._raw = {}

    def _reload(self):
        try:
            mtime = os.path.getmtime(self.path)
        except OSError:
            self._raw = {}
            self._mtime = None
            return
        if mtime != self._mtime:
            self._raw = _parse_config(self.path)
            self._mtime = mtime

    def cfg(self):
        self._reload()
        return _deep_merge(DEFAULT_CONFIG, self._raw)

    def resolve(self, path):
        if not path:
            return self.project_root
        if os.path.isabs(path):
            return os.path.normpath(path)
        return os.path.normpath(os.path.join(self.project_root, path))
