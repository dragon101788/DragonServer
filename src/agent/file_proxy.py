"""普通用户的 WebDAV 文件代理（MCP 工具）。

模型只看到逻辑路径（/ 表示 WebDAV 根目录，/webstation 等为虚拟目录），
真实路径解析和边界校验全部在这里完成，不把宿主盘符暴露给模型。

写工具默认不注册；只有用户在 agent_settings.json 里开启 file_write 后，
才能修改自己 WebDAV 主目录内的文件（虚拟目录始终只读）。
开启写权限时还会注册 service_request / service_room_test，
用于调用和测试自己的轻服务接口与实时房间；service_logs 始终可用。
"""

import json
import os
import shutil
import tempfile
import time

from claude_agent_sdk import create_sdk_mcp_server, tool

from src.disk_audit import record_disk_event
from .service_dev import UserServiceDev

READ_PROXY_TOOLS = [
    "mcp__files__list_files",
    "mcp__files__read_file",
    "mcp__files__search_files",
    "mcp__files__service_logs",
]

WRITE_PROXY_TOOLS = [
    "mcp__files__write_file",
    "mcp__files__edit_file",
    "mcp__files__make_dir",
    "mcp__files__move_file",
    "mcp__files__delete_file",
    "mcp__files__service_request",
    "mcp__files__service_room_test",
]

FILE_PROXY_TOOLS = READ_PROXY_TOOLS + WRITE_PROXY_TOOLS

MAX_READ_BYTES = 192 * 1024
# 单次写入上限：避免模型一次生成超大文件塞爆磁盘。
MAX_WRITE_BYTES = 2 * 1024 * 1024
TMP_SUFFIX = ".dragon-tmp"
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
    def __init__(self, config, username, allow_write=False):
        self.config = config
        self.username = username
        self.allow_write = bool(allow_write)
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

    # ---------- write ----------
    def _require_write(self):
        if not self.allow_write:
            raise ValueError("当前用户未开启 AI 写文件权限，请到设置页开启")
        if not self.primary:
            raise ValueError("用户没有可写的 WebDAV 目录")

    def resolve_for_write(self, logical):
        """逻辑路径 -> 可写真实路径；只允许主目录，虚拟目录一律只读。"""
        self._require_write()
        parts = self._parts(logical)
        if not parts:
            raise ValueError("不能直接写入 WebDAV 根目录")
        if parts[0] in self.virtuals:
            raise ValueError(f"虚拟目录 /{parts[0]} 是只读的，不能写入")
        target = os.path.join(self.primary, *parts)
        if not _within(self.primary, target):
            raise ValueError("路径越界")
        return target

    def _display(self, logical):
        return self._logical("", "/".join(self._parts(logical)))

    @staticmethod
    def _same_volume_tmp(target, data):
        """在目标目录里写临时文件，避免跨盘替换失败，也避免半截文件。"""
        directory = os.path.dirname(target)
        fd, tmp = tempfile.mkstemp(prefix=".dragon-", suffix=TMP_SUFFIX, dir=directory)
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(data)
        except BaseException:
            try:
                os.remove(tmp)
            except OSError:
                pass
            raise
        return tmp

    def write_file(self, logical, content, overwrite=False):
        if not isinstance(content, str):
            raise ValueError("content 必须是字符串")
        data = content.encode("utf-8")
        if len(data) > MAX_WRITE_BYTES:
            raise ValueError(f"内容过大（{len(data)} 字节），单次最多 {MAX_WRITE_BYTES} 字节")
        target = self.resolve_for_write(logical)
        if os.path.isdir(target):
            raise ValueError("目标是一个目录，不能写入")
        exists = os.path.exists(target)
        if exists and not overwrite:
            raise ValueError("文件已存在；如需整体覆盖请传 overwrite=true（增量修改请用 edit_file）")
        if not os.path.isdir(os.path.dirname(target)):
            raise ValueError("父目录不存在，请先用 make_dir 创建")
        tmp = self._same_volume_tmp(target, data)
        try:
            os.replace(tmp, target)
        except OSError as e:
            try:
                os.remove(tmp)
            except OSError:
                pass
            raise ValueError(f"写入失败: {e}")
        display = self._display(logical)
        record_disk_event(
            action="upload",
            path=display,
            username=self.username,
            source="agent",
            real_path=target,
            size=len(data),
            overwritten=exists,
            detail={"overwrite": bool(overwrite)},
        )
        return {
            "path": display,
            "size": len(data),
            "created": not exists,
        }

    def edit_file(self, logical, old_text, new_text, replace_all=False):
        old_text = "" if old_text is None else str(old_text)
        if not old_text:
            raise ValueError("old_text 不能为空")
        if not isinstance(new_text, str):
            raise ValueError("new_text 必须是字符串")
        target = self.resolve_for_write(logical)
        if not os.path.isfile(target):
            raise ValueError("文件不存在或不是一个普通文件")
        if os.path.getsize(target) > MAX_WRITE_BYTES:
            raise ValueError("文件过大，无法编辑")
        with open(target, "rb") as f:
            data = f.read()
        if b"\x00" in data[:8192]:
            raise ValueError("二进制文件不支持编辑")
        text, encoding = _decode(data)
        count = text.count(old_text)
        if count == 0:
            raise ValueError("未找到要替换的内容，请检查 old_text 是否与文件完全一致（含缩进）")
        if count > 1 and not replace_all:
            raise ValueError(f"匹配到 {count} 处，请提供更精确的上下文或传 replace_all=true")
        updated = text.replace(old_text, new_text) if replace_all \
            else text.replace(old_text, new_text, 1)
        try:
            payload = updated.encode(encoding)
        except UnicodeEncodeError:
            payload = updated.encode("utf-8")
            encoding = "utf-8"
        tmp = self._same_volume_tmp(target, payload)
        try:
            os.replace(tmp, target)
        except OSError as e:
            try:
                os.remove(tmp)
            except OSError:
                pass
            raise ValueError(f"写入失败: {e}")
        display = self._display(logical)
        record_disk_event(
            action="edit",
            path=display,
            username=self.username,
            source="agent",
            real_path=target,
            size=len(payload),
            overwritten=True,
            detail={
                "replacements": count if replace_all else 1,
                "encoding": encoding,
            },
        )
        return {
            "path": display,
            "replacements": count if replace_all else 1,
            "encoding": encoding,
        }

    def make_dir(self, logical):
        target = self.resolve_for_write(logical)
        if os.path.exists(target) and not os.path.isdir(target):
            raise ValueError("同名文件已存在")
        existed = os.path.isdir(target)
        if not existed:
            os.makedirs(target, exist_ok=True)
            record_disk_event(
                action="mkdir",
                path=self._display(logical),
                username=self.username,
                source="agent",
                real_path=target,
                is_dir=True,
            )
        return {"path": self._display(logical), "created": not existed}

    def move_file(self, source, target):
        src = self.resolve_for_write(source)
        dst = self.resolve_for_write(target)
        if not os.path.exists(src):
            raise ValueError("源文件不存在")
        if os.path.exists(dst):
            raise ValueError("目标已存在，不能覆盖")
        if not os.path.isdir(os.path.dirname(dst)):
            raise ValueError("目标父目录不存在，请先用 make_dir 创建")
        src_is_dir = os.path.isdir(src)
        os.rename(src, dst)
        source_display = self._display(source)
        target_display = self._display(target)
        record_disk_event(
            action="move",
            path=source_display,
            username=self.username,
            source="agent",
            real_path=src,
            target_path=target_display,
            target_real_path=dst,
            is_dir=src_is_dir,
        )
        return {"source": source_display, "target": target_display}

    def delete_file(self, logical, recursive=False, confirm=False):
        if not confirm:
            raise ValueError("删除是不可逆操作，请确认后传 confirm=true")
        target = self.resolve_for_write(logical)
        if not self._parts(logical):
            raise ValueError("不能删除 WebDAV 根目录")
        is_dir = os.path.isdir(target) and not os.path.islink(target)
        size = None
        if os.path.isfile(target) and not os.path.islink(target):
            try:
                size = os.path.getsize(target)
            except OSError:
                size = None
        try:
            if os.path.islink(target):
                os.remove(target)
            elif os.path.isdir(target):
                if recursive:
                    shutil.rmtree(target)
                else:
                    os.rmdir(target)  # 非空目录会报错，避免误删
            elif os.path.exists(target):
                os.remove(target)
            else:
                raise ValueError("文件不存在")
        except Exception as exc:
            record_disk_event(
                action="delete",
                path=self._display(logical),
                username=self.username,
                source="agent",
                real_path=target,
                result="failed",
                is_dir=is_dir,
                size=size,
                detail={"recursive": bool(recursive), "error": str(exc)[:300]},
            )
            raise
        record_disk_event(
            action="delete",
            path=self._display(logical),
            username=self.username,
            source="agent",
            real_path=target,
            is_dir=is_dir,
            size=size,
            detail={"recursive": bool(recursive)},
        )
        return {"path": self._display(logical), "deleted": True, "recursive": bool(recursive)}


def build_user_file_mcp(service, username, allow_write=False, conversation_id=None):
    proxy = FileProxy(service.config, username, allow_write=allow_write)
    service_dev = UserServiceDev(username)
    cfg = service.config

    def _audit(action, target, result, detail=None):
        try:
            service.storage_for(username).audit(
                action=action, username=username, conversation_id=conversation_id,
                target=target, detail=detail, result=result,
            )
        except Exception:
            pass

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

    @tool("service_logs", "查看自己站点轻服务最近的运行日志（console.log/warn/error、加载错误、房间事件）。",
          {"type": "object",
           "properties": {"lines": {"type": "integer", "description": "返回最近多少行，默认 50，最多 200"}}})
    async def service_logs(args):
        try:
            result = await service_dev.logs(args.get("lines", 50))
            return _text(result, limit=cfg.max_tool_output)
        except Exception as e:
            return _text({"error": str(e)})

    tools = [list_files, read_file, search_files, service_logs]
    if not allow_write:
        return create_sdk_mcp_server(name="files", version="1.0.0", tools=tools)

    @tool("service_request",
          "直接请求自己站点轻服务（/api/*）并返回状态码、响应头和响应体，用于验证接口改动。"
          "path 必须以 /api 开头；body 可以是字符串或 JSON 对象。",
          {"type": "object",
           "properties": {
               "method": {"type": "string",
                          "enum": ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
                          "description": "HTTP 方法，默认 GET"},
               "path": {"type": "string", "description": "轻服务路径，例如 /api/leaderboard"},
               "query": {"type": "object", "description": "查询参数对象"},
               "headers": {"type": "object", "description": "额外请求头对象"},
               "body": {"description": "请求体；发送 JSON 时可直接传对象或 JSON 字符串"},
           },
           "required": ["path"]})
    async def service_request(args):
        try:
            result = await service_dev.request(
                args.get("method") or "GET",
                args.get("path") or "",
                args.get("query"),
                args.get("headers"),
                args.get("body"),
            )
            return _text(result, limit=cfg.max_tool_output)
        except Exception as e:
            return _text({"error": str(e)})

    @tool("service_room_test",
          "模拟多个 WebSocket 客户端连接自己站点的 /ws/room，按脚本执行 join/send/wait/leave "
          "并返回每个客户端收到的消息，用于测试房间钩子。建议用 test_ 开头的临时房间号。",
          {"type": "object",
           "properties": {
               "room": {"type": "string", "description": "房间号（1-40 位字母数字下划线短横线）"},
               "actions": {
                   "type": "array",
                   "description": "按顺序执行的步骤：join 连接客户端（query 例如 {\"token\":\"...\"}），"
                                  "send 发送消息（client 为客户端序号，从 0 开始；message 为 JSON 或字符串），"
                                  "wait 等待 ms 毫秒收集广播/tick，leave 断开客户端",
                   "items": {
                       "type": "object",
                       "properties": {
                           "action": {"type": "string", "enum": ["join", "send", "wait", "leave"]},
                           "client": {"type": "integer"},
                           "query": {"type": "object"},
                           "headers": {"type": "object"},
                           "message": {},
                           "ms": {"type": "integer"},
                       },
                       "required": ["action"],
                   },
               },
           },
           "required": ["room", "actions"]})
    async def service_room_test(args):
        try:
            result = await service_dev.room_test(args.get("room") or "", args.get("actions"))
            return _text(result, limit=cfg.max_tool_output)
        except Exception as e:
            return _text({"error": str(e)})

    @tool("write_file", "在 WebDAV 主目录内新建文件（或 overwrite=true 整体覆盖）。path 使用逻辑路径。",
          {"type": "object",
           "properties": {"path": {"type": "string", "description": "逻辑路径，例如 /index.html"},
                          "content": {"type": "string", "description": "文件内容"},
                          "overwrite": {"type": "boolean", "description": "是否覆盖同名文件，默认 false"}},
           "required": ["path", "content"]})
    async def write_file(args):
        path = args.get("path", "")
        try:
            result = proxy.write_file(path, args.get("content", ""), bool(args.get("overwrite")))
            _audit("file_write", result["path"], "ok", {"size": result["size"]})
            return _text(result, limit=cfg.max_tool_output)
        except Exception as e:
            _audit("file_write", path, f"error: {e}")
            return _text({"error": str(e)})

    @tool("edit_file", "精确替换 WebDAV 主目录内文本文件中的内容（类似编辑器查找替换）。",
          {"type": "object",
           "properties": {"path": {"type": "string", "description": "逻辑路径"},
                          "old_text": {"type": "string", "description": "要被替换的原文（需精确匹配，含缩进）"},
                          "new_text": {"type": "string", "description": "替换后的内容"},
                          "replace_all": {"type": "boolean", "description": "是否替换全部匹配，默认 false"}},
           "required": ["path", "old_text", "new_text"]})
    async def edit_file(args):
        path = args.get("path", "")
        try:
            result = proxy.edit_file(path, args.get("old_text"), args.get("new_text", ""),
                                     bool(args.get("replace_all")))
            _audit("file_edit", result["path"], "ok", {"replacements": result["replacements"]})
            return _text(result, limit=cfg.max_tool_output)
        except Exception as e:
            _audit("file_edit", path, f"error: {e}")
            return _text({"error": str(e)})

    @tool("make_dir", "在 WebDAV 主目录内创建目录。",
          {"type": "object",
           "properties": {"path": {"type": "string", "description": "逻辑路径"}},
           "required": ["path"]})
    async def make_dir(args):
        path = args.get("path", "")
        try:
            result = proxy.make_dir(path)
            _audit("file_mkdir", result["path"], "ok")
            return _text(result, limit=cfg.max_tool_output)
        except Exception as e:
            _audit("file_mkdir", path, f"error: {e}")
            return _text({"error": str(e)})

    @tool("move_file", "在 WebDAV 主目录内重命名或移动文件/目录（不覆盖已有目标）。",
          {"type": "object",
           "properties": {"source": {"type": "string", "description": "源逻辑路径"},
                          "target": {"type": "string", "description": "目标逻辑路径"}},
           "required": ["source", "target"]})
    async def move_file(args):
        source = args.get("source", "")
        try:
            result = proxy.move_file(source, args.get("target", ""))
            _audit("file_move", result["source"], "ok", {"target": result["target"]})
            return _text(result, limit=cfg.max_tool_output)
        except Exception as e:
            _audit("file_move", source, f"error: {e}")
            return _text({"error": str(e)})

    @tool("delete_file", "删除 WebDAV 主目录内的文件或目录（不可恢复，必须传 confirm=true）。",
          {"type": "object",
           "properties": {"path": {"type": "string", "description": "逻辑路径"},
                          "recursive": {"type": "boolean", "description": "删除非空目录时需为 true"},
                          "confirm": {"type": "boolean", "description": "确认删除"}},
           "required": ["path", "confirm"]})
    async def delete_file(args):
        path = args.get("path", "")
        try:
            result = proxy.delete_file(path, bool(args.get("recursive")), bool(args.get("confirm")))
            _audit("file_delete", result["path"], "ok", {"recursive": result["recursive"]})
            return _text(result, limit=cfg.max_tool_output)
        except Exception as e:
            _audit("file_delete", path, f"error: {e}")
            return _text({"error": str(e)})

    tools.extend([write_file, edit_file, make_dir, move_file, delete_file])
    tools.extend([service_request, service_room_test])
    return create_sdk_mcp_server(name="files", version="1.0.0", tools=tools)
