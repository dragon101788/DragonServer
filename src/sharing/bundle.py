"""勾选打包下载。

创建票据时完成路径校验、展开和限额检查；下载时再用当前分享记录重新校验
文件仍在分享范围内，并用队列边压缩边发送，不在磁盘上生成完整压缩包。
"""

from __future__ import annotations

import os
import queue
import secrets
import stat
import threading
import time
import zipfile

from fastapi import HTTPException

import src.vfs_service as vfs_service
from src.sharing import config, access, store
from src.sharing.access import ShareContext
from src.sharing.files import ZIP_STORED_EXTENSIONS, _content_disposition, is_media_name

_LOCK = threading.RLock()
_TICKETS: dict[str, dict] = {}
_ACTIVE: dict[str, float] = {}
_END = object()


class BundleError(Exception):
    def __init__(self, message: str, status_code: int = 400):
        super().__init__(message)
        self.message = message
        self.status_code = status_code


class _Cancelled(Exception):
    pass


def _human_size(value: int) -> str:
    number = float(value)
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if number < 1024 or unit == "TB":
            return f"{int(number)} {unit}" if unit == "B" else f"{number:.1f} {unit}"
        number /= 1024
    return f"{value} B"


def _cleanup_tickets(now: int) -> None:
    for key in list(_TICKETS):
        if int(_TICKETS[key].get("expires_at") or 0) <= now:
            _TICKETS.pop(key, None)


def _walk_files(ctx: ShareContext, resolved: access.ResolvedPath, found: dict[str, str], budget: list[int]) -> None:
    """把目录下的普通文件加入 found；budget[0] 是还能继续检查的目录项数量。"""
    stack = [resolved]
    while stack:
        current = stack.pop()
        if current.is_file:
            if ctx.view_mode == "theater" and not is_media_name(current.name):
                continue
            if current.rel not in found:
                found[current.rel] = current.full
                if len(found) > config.max_bundle_files():
                    raise BundleError(
                        f"所选文件超过 {config.max_bundle_files()} 个，请减少勾选后再试",
                        413,
                    )
            continue
        if not current.is_dir:
            continue
        try:
            raw = list(os.scandir(current.full))
        except OSError:
            continue
        for entry in raw:
            budget[0] -= 1
            if budget[0] < 0:
                raise BundleError("所选目录内容过多，请减少勾选后再试", 413)
            name = entry.name
            if not vfs_service._visible_name(name, False):
                continue
            try:
                if vfs_service._is_reparse_point(entry.path):
                    continue
                if entry.is_dir(follow_symlinks=False):
                    is_dir = True
                elif entry.is_file(follow_symlinks=False):
                    is_dir = False
                else:
                    continue
            except OSError:
                continue
            child_rel = f"{current.rel}/{name}" if current.rel else name
            if is_dir:
                try:
                    child = access.resolve_path(ctx, child_rel, must_exist=True)
                except Exception:
                    continue
                if child.is_dir:
                    stack.append(child)
            else:
                if ctx.view_mode == "theater" and not is_media_name(name):
                    continue
                if child_rel in found:
                    continue
                found[child_rel] = entry.path
                if len(found) > config.max_bundle_files():
                    raise BundleError(
                        f"所选文件超过 {config.max_bundle_files()} 个，请减少勾选后再试",
                        413,
                    )


def _current_files(ctx: ShareContext, selections: list[str]) -> list[tuple[str, str, int]]:
    """把勾选项展开为 (相对路径, 主机路径, 大小)，并检查数量与总大小。"""
    found: dict[str, str] = {}
    budget = [max(config.max_bundle_files() * 50, 5000)]
    for raw in selections:
        try:
            rel = access.normalize_relative(raw)
        except HTTPException:
            continue
        if not rel:
            continue
        try:
            resolved = access.resolve_path(ctx, rel, must_exist=True)
        except access.ShareError as exc:
            if exc.code == "not_found":
                continue
            raise
        _walk_files(ctx, resolved, found, budget)
    total = 0
    files: list[tuple[str, str, int]] = []
    for rel, full in found.items():
        if vfs_service._is_reparse_point(full):
            continue
        try:
            info = os.stat(full, follow_symlinks=False)
        except OSError:
            continue
        if not stat.S_ISREG(info.st_mode):
            continue
        size = int(info.st_size)
        total += size
        if total > config.max_bundle_bytes():
            raise BundleError(
                f"所选文件总大小超过 {_human_size(config.max_bundle_bytes())}，请减少勾选后再试",
                413,
            )
        files.append((rel, full, size))
    files.sort(key=lambda item: item[0].lower())
    return files


def create_ticket(ctx: ShareContext, selections: object) -> str:
    if ctx.kind != "dir":
        raise HTTPException(status_code=400, detail="单个文件分享不支持打包")
    if not ctx.allow_bundle:
        raise access.forbidden("该分享不允许打包下载")
    if not ctx.allow_download:
        raise access.forbidden("该分享不允许下载")
    if not isinstance(selections, list) or not selections:
        raise HTTPException(status_code=400, detail="请选择要下载的文件")
    if len(selections) > 1000 or not all(isinstance(item, str) for item in selections):
        raise HTTPException(status_code=400, detail="所选文件过多")
    files = _current_files(ctx, selections)
    if not files:
        raise access.not_found()
    now = int(time.time())
    ticket_id = secrets.token_urlsafe(24)
    with _LOCK:
        _cleanup_tickets(now)
        existing = sum(1 for item in _TICKETS.values() if item.get("share_id") == ctx.share_id)
        if existing >= config.max_bundle_tickets_per_share():
            raise access.ShareError("busy", "正在生成其他压缩包，请稍后再试", 429)
        _TICKETS[ticket_id] = {
            "share_id": ctx.share_id,
            "link_version": int(ctx.record.get("link_version") or 0),
            "files": [rel for rel, _full, _size in files],
            "expires_at": now + config.bundle_ticket_seconds(),
        }
    return ticket_id


def _consume_ticket(share_id: str, ticket_id: str) -> dict:
    now = int(time.time())
    with _LOCK:
        _cleanup_tickets(now)
        record = _TICKETS.get(ticket_id)
        if not record or record.get("share_id") != share_id:
            raise access.invalid_share()
        _TICKETS.pop(ticket_id, None)
        if int(record.get("expires_at") or 0) <= now:
            raise access.invalid_share()
        return record


class _QueueWriter:
    """给 zipfile 用的不可定位输出流，把压缩结果放进队列。"""

    def __init__(self, out: queue.Queue, stop: threading.Event):
        self._out = out
        self._stop = stop
        self._count = 0

    def writable(self) -> bool:
        return True

    def seekable(self) -> bool:
        return False

    def tell(self):
        raise OSError("stream is not seekable")

    def flush(self) -> None:
        return None

    def close(self) -> None:
        return None

    def write(self, data) -> int:
        if self._stop.is_set():
            raise _Cancelled()
        chunk = bytes(data)
        if not chunk:
            return 0
        while not self._stop.is_set():
            try:
                self._out.put(chunk, timeout=0.2)
                self._count += len(chunk)
                return len(chunk)
            except queue.Full:
                continue
        raise _Cancelled()


def _produce_zip(files: list[tuple[str, str]], out: queue.Queue, stop: threading.Event) -> None:
    writer = _QueueWriter(out, stop)
    try:
        with zipfile.ZipFile(writer, "w", compression=zipfile.ZIP_DEFLATED, allowZip64=True) as archive:
            for rel, full in files:
                if stop.is_set():
                    break
                try:
                    if vfs_service._is_reparse_point(full):
                        continue
                    info = os.stat(full, follow_symlinks=False)
                    if not stat.S_ISREG(info.st_mode):
                        continue
                    ext = os.path.splitext(rel)[1].lower()
                    method = zipfile.ZIP_STORED if ext in ZIP_STORED_EXTENSIONS else zipfile.ZIP_DEFLATED
                    archive.write(full, rel, compress_type=method)
                except _Cancelled:
                    raise
                except Exception:
                    # 打包期间文件被删除或无法读取时跳过它，其余文件继续。
                    continue
    except _Cancelled:
        pass
    except Exception as exc:  # noqa: BLE001 - 交给响应生成器中断连接
        try:
            out.put(exc, timeout=1)
        except Exception:
            pass
    finally:
        try:
            out.put(_END, timeout=1)
        except Exception:
            pass


def _release_active(share_id: str) -> None:
    with _LOCK:
        _ACTIVE.pop(share_id, None)


def prepare_download(ctx: ShareContext, ticket_id: str) -> tuple[list[tuple[str, str]], str, callable]:
    record = _consume_ticket(ctx.share_id, ticket_id)
    if int(record.get("link_version") or 0) != int(ctx.record.get("link_version") or 0):
        raise access.invalid_share()
    files = _current_files(ctx, list(record.get("files") or []))
    if not files:
        raise access.not_found()
    with _LOCK:
        now = int(time.time())
        _cleanup_tickets(now)
        stale = [key for key, started in _ACTIVE.items() if now - started > 3600]
        for key in stale:
            _ACTIVE.pop(key, None)
        if ctx.share_id in _ACTIVE:
            raise access.ShareError("busy", "正在生成其他压缩包，请稍后再试", 429)
        _ACTIVE[ctx.share_id] = now
    filename = (ctx.title or os.path.splitext(os.path.basename(ctx.root_full.rstrip("\\/")))[0] or "分享") + ".zip"
    filename = filename.replace("\r", "").replace("\n", "")
    return [(rel, full) for rel, full, _size in files], filename, lambda: _release_active(ctx.share_id)


def stream_zip(
    ctx: ShareContext,
    files: list[tuple[str, str]],
    filename: str,
    release,
):
    import asyncio

    out: queue.Queue = queue.Queue(maxsize=8)
    stop = threading.Event()
    producer = threading.Thread(
        target=_produce_zip,
        args=(files, out, stop),
        name="share-bundle",
        daemon=True,
    )
    producer.start()

    async def generate():
        try:
            while True:
                item = await asyncio.to_thread(out.get)
                if item is _END:
                    break
                if isinstance(item, Exception):
                    raise item
                yield item
        finally:
            stop.set()
            release()
            try:
                producer.join(timeout=2)
            except Exception:
                pass

    headers = {
        "Content-Type": "application/zip",
        "Content-Disposition": _content_disposition("attachment", filename),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "X-Robots-Tag": "noindex, nofollow",
    }
    from fastapi.responses import StreamingResponse

    store.record_download(ctx.share_id)
    return StreamingResponse(generate(), headers=headers)
