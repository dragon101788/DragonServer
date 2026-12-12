"""监管 API 的本机 token：优先环境变量，其次持久化文件。"""

import os
import secrets

import Resource

TOKEN_ENV = "DRAGON_SUPERVISOR_TOKEN"
TOKEN_HEADER = "x-supervisor-token"
TOKEN_PATH = os.path.join(
    Resource.get_executable_path(), "config", "supervisor_token"
)


def _read(path):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            value = handle.read().strip()
        return value or None
    except OSError:
        return None


def load_token(create=True):
    env = os.environ.get(TOKEN_ENV)
    if env:
        return env.strip()

    value = _read(TOKEN_PATH)
    if value:
        return value
    if not create:
        return None

    value = secrets.token_urlsafe(32)
    try:
        os.makedirs(os.path.dirname(TOKEN_PATH), exist_ok=True)
        fd = os.open(TOKEN_PATH, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            os.write(fd, value.encode("utf-8"))
        finally:
            os.close(fd)
        return value
    except FileExistsError:
        return _read(TOKEN_PATH) or value
    except OSError:
        return value
