"""监管事件总线：把 ProcessManager 的状态/日志推给 SSE 客户端。"""

import asyncio
import re
import threading
import time

ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


class SupervisorEventHub:
    def __init__(self, process_manager, max_queue=600, task_scheduler=None):
        self.pm = process_manager
        self.max_queue = max_queue
        self.loop = None
        self.queues = set()
        self._lock = threading.Lock()
        self.pm.register_notify(self._on_status)
        self.pm.register_log_callback(self._on_log)
        if task_scheduler is not None:
            task_scheduler.set_hub(self)

    def subscribe(self, loop):
        self.loop = loop
        queue = asyncio.Queue(maxsize=self.max_queue)
        with self._lock:
            self.queues.add(queue)
        return queue

    def unsubscribe(self, queue):
        with self._lock:
            self.queues.discard(queue)

    def _publish(self, item):
        with self._lock:
            queues = list(self.queues)
        for queue in queues:
            try:
                queue.put_nowait(item)
            except asyncio.QueueFull:
                try:
                    queue.get_nowait()
                except asyncio.QueueEmpty:
                    pass
                try:
                    queue.put_nowait(item)
                except asyncio.QueueFull:
                    pass

    def _call_in_loop(self, item):
        loop = self.loop
        if loop is None or loop.is_closed():
            return
        try:
            loop.call_soon_threadsafe(self._publish, item)
        except RuntimeError:
            pass

    def _on_status(self, **event):
        safe = {
            key: value
            for key, value in event.items()
            if isinstance(value, (str, int, float, bool)) or value is None
        }
        self._call_in_loop({
            "type": "status",
            "ts": int(time.time() * 1000),
            **safe,
        })

    def _on_log(self, name, line):
        clean = ANSI_RE.sub("", str(line))
        clean = CONTROL_RE.sub("", clean).replace("\r", "")[:2000]
        self._call_in_loop({
            "type": "log",
            "ts": int(time.time() * 1000),
            "name": str(name),
            "line": clean,
        })

    def publish_task_log(self, task_id, line):
        clean = ANSI_RE.sub("", str(line))
        clean = CONTROL_RE.sub("", clean).replace("\r", "")[:2000]
        self._call_in_loop({
            "type": "task-log",
            "ts": int(time.time() * 1000),
            "task": str(task_id),
            "line": clean,
        })

    def publish_task_status(self, task_id, **event):
        safe = {
            key: value
            for key, value in event.items()
            if isinstance(value, (str, int, float, bool)) or value is None
        }
        self._call_in_loop({
            "type": "task-status",
            "ts": int(time.time() * 1000),
            "task": str(task_id),
            **safe,
        })
