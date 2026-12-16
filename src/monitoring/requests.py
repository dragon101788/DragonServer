"""8800 访问请求计数：ASGI 中间件 + 10 秒批量落盘线程。

中间件只在内存里对当前 10 秒桶自增，不写盘、不阻塞响应；
落盘线程把已结束的桶写入 request_buckets（与 8804 采样共用 SQLite）。
"""

from __future__ import annotations

import threading
import time

from .store import BUCKET_SECONDS, MonitorStore

_lock = threading.Lock()
_pending: dict[int, int] = {}
_writer: threading.Thread | None = None
_writer_store: MonitorStore | None = None
_writer_stop = threading.Event()


def _bucket_of(now: float) -> int:
    return (int(now) // BUCKET_SECONDS) * BUCKET_SECONDS


def record_request(now: float | None = None) -> None:
    bucket = _bucket_of(now if now is not None else time.time())
    with _lock:
        _pending[bucket] = _pending.get(bucket, 0) + 1


def flush_to_store(store: MonitorStore, now: float | None = None, force: bool = False) -> int:
    """写入已结束的桶；force=True 时把当前桶也一起写出（用于关闭/测试）。"""
    current = _bucket_of(now if now is not None else time.time())
    with _lock:
        ready = [bucket for bucket in _pending if force or bucket < current]
        batch = {bucket: _pending.pop(bucket) for bucket in ready}
    written = 0
    try:
        store.ensure_schema()
    except Exception:
        pass
    for bucket in sorted(batch):
        try:
            store.add_requests(bucket, batch[bucket])
            written += batch[bucket]
        except Exception:
            with _lock:
                _pending[bucket] = _pending.get(bucket, 0) + batch[bucket]
            break
    return written


class RequestCounterMiddleware:
    """纯 ASGI 中间件，任何计数异常都不能影响正常请求。"""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") == "http" and scope.get("method") != "OPTIONS":
            try:
                record_request()
            except Exception:
                pass
        await self.app(scope, receive, send)


def _writer_loop(store: MonitorStore) -> None:
    while not _writer_stop.wait(BUCKET_SECONDS):
        try:
            flush_to_store(store)
        except Exception as exc:  # noqa: BLE001
            print(f"[monitor] 写入请求计数失败: {exc}")


def start_writer(store: MonitorStore | None = None) -> None:
    global _writer, _writer_store
    if _writer is not None and _writer.is_alive():
        return
    store = store or MonitorStore()
    _writer_store = store
    _writer_stop.clear()
    _writer = threading.Thread(
        target=_writer_loop, args=(store,), name="request-counter-writer", daemon=True
    )
    _writer.start()


def stop_writer() -> None:
    global _writer, _writer_store
    _writer_stop.set()
    writer = _writer
    if writer is not None and writer.is_alive():
        writer.join(timeout=2)
    store = _writer_store or MonitorStore()
    _writer = None
    _writer_store = None
    try:
        flush_to_store(store, force=True)
    except Exception:
        pass
