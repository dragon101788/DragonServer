"""性能监控存储与请求计数测试：聚合、峰值、7×24 矩阵、清理。"""

import os
import shutil
import tempfile
import unittest
from datetime import datetime

from src.monitoring import requests as req_counter
from src.monitoring.store import MonitorStore


def local_ts(year, month, day, hour, minute=0, second=0):
    return int(datetime(year, month, day, hour, minute, second).timestamp())


class ResourceMonitorStoreTests(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="dragon-monitor-test-")
        self.store = MonitorStore(os.path.join(self.root, "metrics.db"))
        self.store.ensure_schema()

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def add(self, ts, cpu=10.0, mem=100, total=1000, dr=0, dw=0, ns=0, nr=0):
        self.store.add_sample(
            ts, cpu, mem, total, dr, dw, 0, 0, ns, nr
        )

    def test_series_aggregation_and_request_rate(self):
        base = local_ts(2026, 12, 15, 10, 0, 0)
        self.add(base, cpu=20, mem=200, total=1000, dr=100, dw=10, ns=5, nr=8)
        self.add(base + 10, cpu=40, mem=400, total=1000, dr=300, dw=30, ns=15, nr=24)
        self.store.add_requests(base, 6)
        self.store.add_requests(base + 10, 12)
        result = self.store.query_stats(base, base + 60, bucket=60)
        point = result["series"]["points"][0]
        self.assertEqual(point["t"], base)
        self.assertAlmostEqual(point["cpu"], 30.0)
        self.assertAlmostEqual(point["memPct"], 30.0)
        self.assertAlmostEqual(point["req"], 18.0)  # 18 次 / 1 分钟
        self.assertEqual(point["diskRead"], 200)

    def test_peaks_and_top_request_minutes(self):
        base = local_ts(2026, 12, 15, 3, 0, 0)
        self.add(base, cpu=95, mem=900, total=1000, dr=5000, dw=100, nr=700, ns=90)
        self.add(base + 10, cpu=10, mem=100, total=1000, dr=10, dw=900, nr=20, ns=10)
        self.store.add_requests(base, 30)
        self.store.add_requests(base + 10, 30)
        self.store.add_requests(base + 60, 5)
        result = self.store.query_stats(base, base + 120)
        peaks = result["peaks"]
        self.assertEqual(peaks["cpu"]["ts"], base)
        self.assertEqual(peaks["cpu"]["value"], 95)
        self.assertEqual(peaks["mem"]["pct"], 90.0)
        self.assertEqual(peaks["diskRead"]["value"], 5000)
        self.assertEqual(peaks["diskWrite"]["value"], 900)
        self.assertEqual(peaks["requests"]["value"], 60)
        self.assertEqual(peaks["topRequestMinutes"][0]["ts"], base)
        self.assertEqual(len(peaks["topRequestMinutes"]), 2)
        self.assertAlmostEqual(result["current"]["sample"]["cpu"], 10)

    def test_profile_matrix_by_local_hour(self):
        day = local_ts(2026, 12, 15, 12, 0, 0)
        early = local_ts(2026, 12, 15, 3, 5, 0)
        late = local_ts(2026, 12, 15, 3, 55, 0)
        self.add(early, cpu=80, mem=500, total=1000, dr=1000, dw=2000, nr=300, ns=30)
        self.add(late, cpu=60, mem=700, total=1000, dr=100, dw=100, nr=900, ns=90)
        self.store.add_requests(early, 100)
        self.store.add_requests(late, 50)
        profile = self.store.query_profile(days=7, now=day)
        self.assertEqual(profile["dates"][-1], "2026-12-15")
        idx = profile["dates"].index("2026-12-15")
        metrics = profile["metrics"]
        self.assertEqual(metrics["requests"]["cells"][idx][3], 150)
        self.assertAlmostEqual(metrics["cpu"]["cells"][idx][3], 80.0)
        self.assertAlmostEqual(metrics["mem"]["cells"][idx][3], 70.0)
        self.assertEqual(metrics["disk"]["cells"][idx][3], 3000)
        self.assertEqual(metrics["netRecv"]["cells"][idx][3], 900)
        self.assertEqual(metrics["netSent"]["cells"][idx][3], 90)
        self.assertIsNone(metrics["cpu"]["cells"][idx][4])
        self.assertEqual(metrics["requests"]["peak"]["hour"], 3)

    def test_prune_removes_old_rows(self):
        now = local_ts(2026, 12, 15, 12, 0, 0)
        old = now - 31 * 86400
        self.add(old, cpu=50)
        self.add(now, cpu=10)
        self.store.add_requests(old, 3)
        self.store.add_requests(now, 4)
        self.assertGreater(self.store.prune(now=now), 0)
        result = self.store.query_stats(old - 60, now + 60, bucket=60)
        self.assertEqual(len(result["series"]["points"]), 1)
        self.assertEqual(result["series"]["points"][0]["req"], 4.0)


class RequestCounterTests(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="dragon-monitor-req-")
        self.store = MonitorStore(os.path.join(self.root, "metrics.db"))
        self.store.ensure_schema()
        with req_counter._lock:
            req_counter._pending.clear()

    def tearDown(self):
        with req_counter._lock:
            req_counter._pending.clear()
        shutil.rmtree(self.root, ignore_errors=True)

    def test_flush_only_completed_buckets(self):
        base = 1_700_000_000 - (1_700_000_000 % 10)
        req_counter.record_request(now=base + 1)
        req_counter.record_request(now=base + 2)
        req_counter.record_request(now=base + 11)
        self.assertEqual(req_counter.flush_to_store(self.store, now=base + 15), 2)
        result = self.store.query_stats(base, base + 30)
        self.assertEqual(result["series"]["points"][0]["req"], 12.0)
        self.assertEqual(req_counter.flush_to_store(self.store, now=base + 25, force=True), 1)

    def test_middleware_counts_non_options(self):
        seen = []

        async def app(scope, receive, send):
            seen.append(scope.get("method"))

        middleware = req_counter.RequestCounterMiddleware(app)

        import asyncio

        async def run():
            await middleware({"type": "http", "method": "GET"}, None, None)
            await middleware({"type": "http", "method": "OPTIONS"}, None, None)
            await middleware({"type": "lifespan"}, None, None)

        now_bucket = int(__import__("time").time()) // 10 * 10
        with req_counter._lock:
            req_counter._pending.clear()
        asyncio.run(run())
        with req_counter._lock:
            total = sum(req_counter._pending.values())
        self.assertEqual(total, 1)
        self.assertTrue(all(bucket >= now_bucket for bucket in req_counter._pending))
        self.assertEqual(seen, ["GET", "OPTIONS", None])


if __name__ == "__main__":
    unittest.main()
