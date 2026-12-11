"""普通用户的 WebDAV 只读文件代理（MCP 工具）。

模型只看到逻辑路径（/ 表示 WebDAV 根目录，/webstation 等为虚拟目录），
真实路径解析和边界校验全部在这里完成，不把宿主盘符暴露给模型。
"""

import json
import os
import time

from claude_agent_sdk import create_sdk_mcp_server, tool

FILE_PROXY_TOOLS = [
    "mcp__files__list_files",
    "mcp__files__read_file",
    "mcp__files__search_files",
]

MAX_READ_BYTES = 192 * 1024
MAX_LIST_ENTRIES = 500
MAX_SEARCH_FILES = 800
MAX_SEARCH_RESULTS = 100
MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024
SEARCH_TIME_LIMIT = 6.0
SKIP_DIRS = {".git", ".agent-backups", "__pycache__"}


def _text(payload, limit=8192):
    if not isinstance(payload, str):
        payload = json.dumps(payload, ensure_ascii=False, default=str)
    return {"content": [{"type": "text", "text": payload[:limit]}]}


def _within(base, target):
    base = os.path.normcase(os.path.realpath(base))
    target = os.path.normcase(os.path.realpath(target))
    prefix = base if base.endswith(os.sep) else base + os.sep
    return target == base or target.startswith(prefix)


def _decode(data):
    for encoding in ("utf-8", "gbk", "latin-1"):
        try:
            return data.decode(encoding), encoding
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="replace"), "utf-8"


class FileProxy:
    def __init__(self, config, username):
        self.config = config
        self.username = username
        roots = config.user_roots(username)
        self.primary = os.path.realpath(roots[0][1]) if roots else None
        self.virtuals = {}
        for label, path in roots[1:]:
            self.virtuals[label] = os.path.realpath(path)

    # ---------- paths ----------
    def _parts(self, logical):
        raw = str(logical or "").replace("\\", "/").strip().lstrip("/")
        if not raw:
            return []
        parts = [part for part in raw.split("/") if part not in ("", ".")]
        if any(part == ".." for part in parts):
            raise ValueError("路径不允许包含 ..")
        if any(":" in part or "\x00" in part for part in parts):
            raise ValueError("非法路径")
        return parts

    def resolve(self, logical):
        """逻辑路径 -> (真实路径, 根目录)。"""
        parts = self._parts(logical)
        if parts and parts[0] in self.virtuals:
            root = self.virtuals[parts[0]]
            rest = parts[1:]
        else:
            root = self.primary
            rest = parts
        if not root:
            raise ValueError("用户没有可访问的 WebDAV 目录")
        target = os.path.join(root, *rest) if rest else root
        if not _within(root, target):
            raise ValueError("路径越界")
        return target, root

    @staticmethod
    def _logical(prefix, relative):
        relative = relative.replace("\\", "/")
        path = (prefix + "/" + relative).replace("//", "/").strip("/")
        return "/" + path if path else "/"

    # ---------- listing ----------
    def _entry(self, real, logical):
        stat = os.lstat(real)
        is_link = os.path.islink(real)
        is_dir = os.path.isdir(real) and not is_link
        if is_link:
            kind = "link"
        elif is_dir:
            kind = "dir"
        else:
            kind = "file"
        return {
            "name": os.path.basename(real),
            "path": logical,
            "type": kind,
            "size": stat.st_size,
            "modified": time.strftime("%Y-%m-%d %H:%M", time.localtime(stat.st_mtime)),
        }

    def list_files(self, logical):
        parts = self._parts(logical)
        target, root = self.resolve(logical)
        prefix = self._logical("", "/".join(parts)) if parts else "/"

        if not os.path.isdir(target):
            return {"path": prefix, "entries": [self._entry(target, prefix)]}

        entries = []
        if not parts:
            for label, path in self.virtuals.items():
                if os.path.isdir(path):
                    entries.append({
                        "name": label,
                        "path": "/" + label,
                        "type": "dir",
                        "size": 0,
                        "modified": "",
                        "virtual": True,
                    })
        try:
            names = os.listdir(target)
        except OSError as e:
            raise ValueError(f"无法读取目录: {e}")
        names.sort(key=lambda item: (not os.path.isdir(os.path.join(target, item)), item.lower()))
        truncated = len(names) > MAX_LIST_ENTRIES
        for name in names[:MAX_LIST_ENTRIES]:
            real = os.path.join(target, name)
            entries.append(self._entry(real, self._logical(prefix, name)))
        return {
            "path": prefix,
            "entries": entries,
            "truncated": truncated,
        }

    # ---------- read ----------
    def read_file(self, logical, offset=0, max_bytes=MAX_READ_BYTES):
        target, _root = self.resolve(logical)
        if not os.path.isfile(target):
            raise ValueError("文件不存在或不是一个普通文件")
        try:
            offset = max(0, int(offset or 0))
        except (TypeError, ValueError):
            offset = 0
        try:
            max_bytes = int(max_bytes or MAX_READ_BYTES)
        except (TypeError, ValueError):
            max_bytes = MAX_READ_BYTES
        max_bytes = max(1, min(max_bytes, MAX_READ_BYTES))

        size = os.path.getsize(target)
        with open(target, "rb") as f:
            f.seek(offset)
            data = f.read(max_bytes)
        binary = b"\x00" in data[:8192]
        result = {
            "path": self._logical("", "/".join(self._parts(logical))),
            "size": size,
            "offset": offset,
            "truncated": offset + len(data) < size,
        }
        if binary:
            result.update({"binary": True, "note": "二进制文件，未返回内容"})
        else:
            text, encoding = _decode(data)
            result.update({"binary": False, "encoding": encoding, "text": text})
        return result

    # ---------- search ----------
    def _search_roots(self, logical):
        parts = self._parts(logical)
        if not parts:
            roots = []
            if self.primary and os.path.isdir(self.primary):
                roots.append((self.primary, ""))
            for label, path in self.virtuals.items():
                if os.path.isdir(path):
                    roots.append((path, "/" + label))
            return roots
        target, _root = self.resolve(logical)
        prefix = self._logical("", "/".join(parts))
        if os.path.isdir(target):
            return [(target, prefix)]
        return [(target, prefix)]

    def search_files(self, query, logical="", max_results=MAX_SEARCH_RESULTS):
        query = str(query or "").strip()
        if not query:
            raise ValueError("搜索内容不能为空")
        try:
            max_results = max(1, min(int(max_results or MAX_SEARCH_RESULTS), MAX_SEARCH_RESULTS))
        except (TypeError, ValueError):
            max_results = MAX_SEARCH_RESULTS

        needle = query.lower()
        deadline = time.time() + SEARCH_TIME_LIMIT
        matches = []
        scanned = 0
        truncated = False

        def scan_file(real, logical_path):
            nonlocal scanned, truncated
            scanned += 1
            name = os.path.basename(real)
            if needle in name.lower():
                matches.append({"path": logical_path, "line": 0, "text": name, "name_match": True})
            try:
                if os.path.getsize(real) > MAX_SEARCH_FILE_BYTES:
                    return
                with open(real, "rb") as f:
                    data = f.read(MAX_SEARCH_FILE_BYTES)
            except OSError:
                return
            if b"\x00" in data[:8192]:
                return
            text, _encoding = _decode(data)
            for index, line in enumerate(text.splitlines(), 1):
                if needle in line.lower():
                    matches.append({
                        "path": logical_path,
                        "line": index,
                        "text": line.strip()[:240],
                    })
                    if len(matches) >= max_results:
                        return

        for root, prefix in self._search_roots(logical):
            if os.path.isfile(root):
                scan_file(root, prefix)
                continue
            for current, dirs, files in os.walk(root, followlinks=False):
                if time.time() > deadline:
                    truncated = True
                    break
                dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
                for name in files:
                    if time.time() > deadline:
                        truncated = True
                        break
                    real = os.path.join(current, name)
                    if os.path.islink(real):
                        continue
                    relative = os.path.relpath(real, root)
                    logical_path = self._logical(prefix, relative)
                    if scanned >= MAX_SEARCH_FILES:
                        truncated = True
                        break
                    scan_file(real, logical_path)
                    if len(matches) >= max_results:
                        truncated = True
                        break
                if truncated:
                    break
            if truncated:
                break

        return {
            "query": query,
            "path": self._logical("", "/".join(self._parts(logical))) if self._parts(logical) else "/",
            "matches": matches[:max_results],
            "scanned_files": scanned,
            "truncated": truncated,
        }


def build_user_file_mcp(service, username):
    proxy = FileProxy(service.config, username)
    cfg = service.config

    @tool("list_files", "列出 WebDAV 目录内容。path 使用逻辑路径，/ 表示根目录，/webstation 等为虚拟目录。",
          {"type": "object", "properties": {"path": {"type": "string", "description": "逻辑路径，默认 /"}}})
    async def list_files(args):
        try:
            return _text(proxy.list_files(args.get("path") or ""), limit=cfg.max_tool_output)
        except Exception as e:
            return _text({"error": str(e)})

    @tool("read_file", "读取 WebDAV 内的文本文件。path 使用逻辑路径；大文件请用 offset/max_bytes 分段读取。",
          {"type": "object",
           "properties": {"path": {"type": "string", "description": "逻辑路径"},
                          "offset": {"type": "integer", "description": "字节偏移，默认 0"},
                          "max_bytes": {"type": "integer", "description": "最多读取字节数"}},
           "required": ["path"]})
    async def read_file(args):
        try:
            result = proxy.read_file(args.get("path", ""),
                                     args.get("offset", 0),
                                     args.get("max_bytes", MAX_READ_BYTES))
            return _text(result, limit=MAX_READ_BYTES + 4096)
        except Exception as e:
            return _text({"error": str(e)})

    @tool("search_files", "在 WebDAV 内按文件名或文本内容搜索。path 使用逻辑路径，/ 表示全部目录。",
          {"type": "object",
           "properties": {"query": {"type": "string", "description": "搜索内容"},
                          "path": {"type": "string", "description": "逻辑路径，默认 /"},
                          "max_results": {"type": "integer", "description": "最多返回条数"}},
           "required": ["query"]})
    async def search_files(args):
        try:
            return _text(proxy.search_files(args.get("query", ""),
                                            args.get("path") or "",
                                            args.get("max_results", MAX_SEARCH_RESULTS)),
                         limit=cfg.max_tool_output)
        except Exception as e:
            return _text({"error": str(e)})

    return create_sdk_mcp_server(
        name="files", version="1.0.0",
        tools=[list_files, read_file, search_files],
    )
