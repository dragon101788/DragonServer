"""用户轻服务运行时配置：主服务代理（8800/8900）与运行时（8806）共用。"""

from src.config import PythonConfig

DEFAULT_CONFIG = {
    "enabled": True,
    "url": "http://127.0.0.1:8806",
    # 单次用户函数调用的最长执行时间（秒），超时会杀掉该用户的沙箱子进程。
    "request_timeout": 3.0,
    "startup_timeout": 5.0,
    "max_body_bytes": 65536,
    "max_response_bytes": 2 * 1024 * 1024,
    "max_db_bytes": 20 * 1024 * 1024,
    "max_memory_bytes": 64 * 1024 * 1024,
    "max_rows": 1000,
    # 用户沙箱子进程空闲多久后回收（秒）。
    "idle_seconds": 300,
    "max_children": 16,
    # 用户 WebDAV 主目录下的服务代码目录与入口文件。
    "service_dir": "service",
    "entry": "main.js",
    # 实时房间限制（网关运行在 8806 内存中）。
    "max_rooms": 100,
    "max_rooms_per_user": 20,
    "max_ws_message_bytes": 4096,
}

config_obj = PythonConfig("config/user_runtime.py", default_config=DEFAULT_CONFIG)


def get(key, default=None):
    return config_obj.get(key, DEFAULT_CONFIG.get(key, default))


def as_int(value, default):
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def as_float(value, default):
    try:
        return float(value)
    except (TypeError, ValueError):
        return default
