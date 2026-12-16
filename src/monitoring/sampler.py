"""主机资源采样线程：运行在 8804，每 10 秒写一条 samples。"""

from __future__ import annotations

import os
import threading
import time

import psutil

from .store import BUCKET_SECONDS, MonitorStore

PRUNE_INTERVAL = 3600


def _is_loopback(name: str) -> bool:
    lowered = name.lower()
    return "loopback" in lowered or lowered in ("lo", "lo0")


class ResourceSampler(threading.Thread):
    def __init__(self, store: MonitorStore | None = None, interval: int = BUCKET_SECONDS):
        super().__init__(name="resource-sampler", daemon=True)
        self.store = store or MonitorStore()
        self.interval = max(1, int(interval))
        self._stop = threading.Event()
        self._last_prune = 0.0
        self._counter_lock = threading.Lock()
        self._last_sample: dict | None = None

    # ---------- process / disk helpers ----------
    @staticmethod
    def _disk_root() -> str:
        try:
            drive, _ = os.path.splitdrive(os.path.abspath(os.getcwd()))
            if drive:
                return drive + os.sep
        except Exception:
            pass
        return "/"

    def _read_counters(self) -> dict:
        disk = psutil.disk_io_counters(perdisk=False)
        sent = recv = 0
        try:
            stats = psutil.net_if_stats()
            for name, counters in psutil.net_io_counters(pernic=True).items():
                if _is_loopback(name):
                    continue
                stat = stats.get(name)
                if stat is not None and not stat.isup:
                    continue
                sent += int(counters.bytes_sent)
                recv += int(counters.bytes_recv)
        except Exception:
            net = psutil.net_io_counters(pernic=False)
            sent = int(net.bytes_sent) if net else 0
            recv = int(net.bytes_recv) if net else 0
        return {
            "disk_read": int(disk.read_bytes) if disk else 0,
            "disk_write": int(disk.write_bytes) if disk else 0,
            "net_sent": sent,
            "net_recv": recv,
        }

    # ---------- lifecycle ----------
    def start(self) -> None:
        try:
            self.store.ensure_schema()
        except Exception as exc:  # noqa: BLE001
            print(f"[monitor] 初始化数据库失败: {exc}")
        super().start()

    def stop(self) -> None:
        self._stop.set()

    def run(self) -> None:
        psutil.cpu_percent(interval=None)  # 预热，第一次调用返回 0
        try:
            prev = self._read_counters()
        except Exception as exc:  # noqa: BLE001
            print(f"[monitor] 读取基础计数器失败: {exc}")
            prev = None
        prev_mono = time.monotonic()
        while not self._stop.wait(self.interval):
            try:
                self.sample_once(prev, prev_mono)
                prev = self._last_sample["counters"]
                prev_mono = self._last_sample["mono"]
            except Exception as exc:  # noqa: BLE001 - 采样失败不能拖垮线程
                print(f"[monitor] 采样失败: {exc}")
            if time.time() - self._last_prune >= PRUNE_INTERVAL:
                self._last_prune = time.time()
                try:
                    self.store.prune()
                except Exception as exc:  # noqa: BLE001
                    print(f"[monitor] 清理历史数据失败: {exc}")

    def sample_once(self, prev: dict | None, prev_mono: float, now_override: float | None = None) -> dict | None:
        """采集并写入一条样本；counters 为 None 时跳过速率计算。"""
        now = now_override if now_override is not None else time.time()
        mono = time.monotonic()
        counters = self._read_counters()
        cpu = float(psutil.cpu_percent(interval=None))
        mem = psutil.virtual_memory()
        try:
            usage = psutil.disk_usage(self._disk_root())
            disk_used, disk_total = int(usage.used), int(usage.total)
        except Exception:
            disk_used, disk_total = 0, 0

        dt = max(0.001, mono - prev_mono)
        rates = {"disk_read": 0, "disk_write": 0, "net_sent": 0, "net_recv": 0}
        if prev is not None:
            rates["disk_read"] = max(0, int((counters["disk_read"] - prev["disk_read"]) / dt))
            rates["disk_write"] = max(0, int((counters["disk_write"] - prev["disk_write"]) / dt))
            rates["net_sent"] = max(0, int((counters["net_sent"] - prev["net_sent"]) / dt))
            rates["net_recv"] = max(0, int((counters["net_recv"] - prev["net_recv"]) / dt))

        ts = (int(now) // self.interval) * self.interval
        # 第一次采样只有累计值，速率按 0 记；后续每个桶都有完整速率。
        self.store.add_sample(
            ts=ts,
            cpu=cpu,
            mem_used=int(mem.used),
            mem_total=int(mem.total),
            disk_read_bps=rates["disk_read"],
            disk_write_bps=rates["disk_write"],
            disk_used=disk_used,
            disk_total=disk_total,
            net_sent_bps=rates["net_sent"],
            net_recv_bps=rates["net_recv"],
        )
        self._last_sample = {"counters": counters, "mono": mono, "ts": ts}
        return self._last_sample
