"""监管服务读取日志尾部：不 import AI/SDK，保持 8804 轻量。"""

import os
import re

from src.agent.events import redact

ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
MAX_LINE_CHARS = 500


def _read_tail(path, max_bytes):
    with open(path, "rb") as handle:
        handle.seek(0, os.SEEK_END)
        size = handle.tell()
        start = max(0, size - int(max_bytes))
        handle.seek(start)
        data = handle.read()
    if start > 0:
        newline = data.find(b"\n")
        if newline >= 0:
            data = data[newline + 1:]
    return data.decode("utf-8", errors="replace")


def read_log_tail(config, process_manager, service, max_bytes=65536):
    program = (process_manager.programs.get(service) or {}) if process_manager else {}
    raw = program.get("log_file") or f"log/services/{service}.log"
    resolver = getattr(process_manager, "resolve_path", None)
    path = resolver(raw) if callable(resolver) else config.resolve(raw)

    text = ""
    try:
        text = _read_tail(path, max_bytes)
    except OSError:
        buffer = getattr(process_manager, "log_buffers", {}).get(service)
        if buffer:
            text = "\n".join(list(buffer)[-500:])

    lines = []
    for line in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        line = ANSI_RE.sub("", line)[:MAX_LINE_CHARS]
        lines.append(redact(line))
    return "\n".join(lines)
