"""性能监控 SQLite 存储：建表、写入、聚合查询、清理。

8804 采样线程写 samples，8800 请求计数线程写 request_buckets，两边都用
独立的短连接 + WAL，互不阻塞；查询接口只读打开数据库。
"""

from __future__ import annotations

import os
import sqlite3
import time
from datetime import datetime, timedelta

import Resource

BUCKET_SECONDS = 10
MINUTE_BUCKETS = (10, 60, 300, 900, 1800, 3600)
RETENTION_DAYS = 30

SCHEMA = """
CREATE TABLE IF NOT EXISTS samples(
    ts INTEGER PRIMARY KEY,
    cpu REAL NOT NULL DEFAULT 0,
    mem_used INTEGER NOT NULL DEFAULT 0,
    mem_total INTEGER NOT NULL DEFAULT 0,
    disk_read_bps INTEGER NOT NULL DEFAULT 0,
    disk_write_bps INTEGER NOT NULL DEFAULT 0,
    disk_used INTEGER NOT NULL DEFAULT 0,
    disk_total INTEGER NOT NULL DEFAULT 0,
    net_sent_bps INTEGER NOT NULL DEFAULT 0,
    net_recv_bps INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS request_buckets(
    ts INTEGER PRIMARY KEY,
    count INTEGER NOT NULL DEFAULT 0
);
"""


def default_db_path() -> str:
    return os.path.join(Resource.get_executable_path(), "data", "monitor", "metrics.db")


def _align(ts: int, bucket: int) -> int:
    return (int(ts) // int(bucket)) * int(bucket)


def pick_bucket(span_seconds: int) -> int:
    """按查询跨度选一个桶大小，让曲线点数保持在几百个以内。"""
    for bucket in MINUTE_BUCKETS:
        if span_seconds / bucket <= 600:
            return bucket
    return MINUTE_BUCKETS[-1]


class MonitorStore:
    def __init__(self, path: str | None = None):
        self.path = path or default_db_path()

    # ---------- connections ----------
    def _connect(self, readonly: bool = False) -> sqlite3.Connection:
        if readonly:
            uri = "file:" + self.path.replace("\\", "/") + "?mode=ro"
            conn = sqlite3.connect(uri, uri=True, timeout=5)
        else:
            os.makedirs(os.path.dirname(self.path) or ".", exist_ok=True)
            conn = sqlite3.connect(self.path, timeout=10)
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA busy_timeout=5000")
        conn.row_factory = sqlite3.Row
        return conn

    def ensure_schema(self) -> None:
        conn = self._connect()
        try:
            conn.executescript(SCHEMA)
            conn.commit()
        finally:
            conn.close()

    # ---------- writes ----------
    def add_sample(
        self,
        ts: int,
        cpu: float,
        mem_used: int,
        mem_total: int,
        disk_read_bps: int,
        disk_write_bps: int,
        disk_used: int,
        disk_total: int,
        net_sent_bps: int,
        net_recv_bps: int,
    ) -> None:
        conn = self._connect()
        try:
            conn.execute(
                """INSERT INTO samples(
                    ts, cpu, mem_used, mem_total, disk_read_bps, disk_write_bps,
                    disk_used, disk_total, net_sent_bps, net_recv_bps
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(ts) DO UPDATE SET
                    cpu=excluded.cpu, mem_used=excluded.mem_used,
                    mem_total=excluded.mem_total,
                    disk_read_bps=excluded.disk_read_bps,
                    disk_write_bps=excluded.disk_write_bps,
                    disk_used=excluded.disk_used,
                    disk_total=excluded.disk_total,
                    net_sent_bps=excluded.net_sent_bps,
                    net_recv_bps=excluded.net_recv_bps""",
                (
                    int(ts), float(cpu), int(mem_used), int(mem_total),
                    int(disk_read_bps), int(disk_write_bps),
                    int(disk_used), int(disk_total),
                    int(net_sent_bps), int(net_recv_bps),
                ),
            )
            conn.commit()
        finally:
            conn.close()

    def add_requests(self, ts: int, count: int) -> None:
        if int(count) <= 0:
            return
        conn = self._connect()
        try:
            conn.execute(
                """INSERT INTO request_buckets(ts, count) VALUES (?, ?)
                ON CONFLICT(ts) DO UPDATE SET count = count + excluded.count""",
                (int(ts), int(count)),
            )
            conn.commit()
        finally:
            conn.close()

    def prune(self, now: float | None = None, retention_days: int = RETENTION_DAYS) -> int:
        cutoff = int((now if now is not None else time.time()) - retention_days * 86400)
        conn = self._connect()
        try:
            cur = conn.execute("DELETE FROM samples WHERE ts < ?", (cutoff,))
            deleted = cur.rowcount or 0
            cur = conn.execute("DELETE FROM request_buckets WHERE ts < ?", (cutoff,))
            deleted += cur.rowcount or 0
            conn.commit()
            return deleted
        finally:
            conn.close()

    # ---------- queries ----------
    def query_stats(self, from_ts: int, to_ts: int, bucket: int | None = None) -> dict:
        now = int(time.time())
        from_ts, to_ts = int(from_ts), int(to_ts)
        span = max(1, to_ts - from_ts)
        bucket = int(bucket) if bucket else pick_bucket(span)
        if bucket <= 0:
            bucket = pick_bucket(span)
        conn = self._connect(readonly=True)
        try:
            series = self._query_series(conn, from_ts, to_ts, bucket)
            peaks = self._query_peaks(conn, from_ts, to_ts)
            current = self._query_current(conn, now)
        finally:
            conn.close()
        return {
            "from": from_ts,
            "to": to_ts,
            "bucket": bucket,
            "range": {"from": from_ts, "to": to_ts},
            "generatedAt": now,
            "series": series,
            "peaks": peaks,
            "current": current,
        }

    def _query_series(self, conn, from_ts: int, to_ts: int, bucket: int) -> dict:
        sample_rows = conn.execute(
            """SELECT ts - (ts % ?) AS b,
                      AVG(cpu) AS cpu,
                      AVG(mem_used) AS mem_used,
                      AVG(mem_total) AS mem_total,
                      AVG(disk_read_bps) AS disk_read,
                      AVG(disk_write_bps) AS disk_write,
                      AVG(net_sent_bps) AS net_sent,
                      AVG(net_recv_bps) AS net_recv
               FROM samples WHERE ts >= ? AND ts < ?
               GROUP BY b ORDER BY b""",
            (bucket, from_ts, to_ts),
        ).fetchall()
        req_rows = conn.execute(
            """SELECT ts - (ts % ?) AS b, SUM(count) AS total
               FROM request_buckets WHERE ts >= ? AND ts < ?
               GROUP BY b ORDER BY b""",
            (bucket, from_ts, to_ts),
        ).fetchall()
        req_map = {int(row["b"]): int(row["total"] or 0) for row in req_rows}
        points = []
        for row in sample_rows:
            b = int(row["b"])
            mem_total = float(row["mem_total"] or 0)
            mem_used = float(row["mem_used"] or 0)
            points.append({
                "t": b,
                "cpu": round(float(row["cpu"] or 0), 2),
                "mem": int(mem_used),
                "memTotal": int(mem_total),
                "memPct": round(mem_used * 100.0 / mem_total, 2) if mem_total else 0.0,
                "diskRead": int(row["disk_read"] or 0),
                "diskWrite": int(row["disk_write"] or 0),
                "netSent": int(row["net_sent"] or 0),
                "netRecv": int(row["net_recv"] or 0),
                "req": round(req_map.pop(b, 0) * 60.0 / bucket, 1),
            })
        # 只有请求、没有主机采样的桶也补上，避免请求图丢点。
        for b, total in sorted(req_map.items()):
            points.append({
                "t": b, "cpu": None, "mem": None, "memTotal": None,
                "memPct": None, "diskRead": None, "diskWrite": None,
                "netSent": None, "netRecv": None,
                "req": round(total * 60.0 / bucket, 1),
            })
        points.sort(key=lambda item: item["t"])
        return {"bucket": bucket, "points": points}

    def _query_peaks(self, conn, from_ts: int, to_ts: int) -> dict:
        def peak(column: str, extra: str = "", params=()):
            row = conn.execute(
                f"""SELECT ts, {column} AS value {extra} FROM samples
                    WHERE ts >= ? AND ts < ? AND {column} IS NOT NULL
                    ORDER BY {column} DESC, ts DESC LIMIT 1""",
                (*params, from_ts, to_ts),
            ).fetchone()
            if row is None:
                return None
            item = {"ts": int(row["ts"]), "value": row["value"]}
            if "pct" in row.keys():
                item["pct"] = row["pct"]
            return item

        mem_peak = peak(
            "mem_used",
            ", CASE WHEN mem_total > 0 THEN mem_used * 100.0 / mem_total ELSE 0 END AS pct",
        )
        if mem_peak is not None:
            mem_peak["value"] = int(mem_peak["value"])
            mem_peak["pct"] = round(float(mem_peak["pct"] or 0), 2)
        cpu_peak = peak("cpu")
        disk_read = peak("disk_read_bps")
        disk_write = peak("disk_write_bps")
        net_sent = peak("net_sent_bps")
        net_recv = peak("net_recv_bps")

        top_rows = conn.execute(
            """SELECT (ts / 60) * 60 AS minute, SUM(count) AS total
               FROM request_buckets WHERE ts >= ? AND ts < ?
               GROUP BY minute ORDER BY total DESC, minute DESC LIMIT 5""",
            (from_ts, to_ts),
        ).fetchall()
        top_minutes = [
            {"ts": int(row["minute"]), "count": int(row["total"] or 0)}
            for row in top_rows if int(row["total"] or 0) > 0
        ]
        req_peak = None
        if top_minutes:
            req_peak = {"ts": top_minutes[0]["ts"], "value": top_minutes[0]["count"]}
        return {
            "cpu": cpu_peak,
            "mem": mem_peak,
            "diskRead": disk_read,
            "diskWrite": disk_write,
            "netSent": net_sent,
            "netRecv": net_recv,
            "requests": req_peak,
            "topRequestMinutes": top_minutes,
        }

    def _query_current(self, conn, now: int) -> dict:
        row = conn.execute(
            "SELECT * FROM samples ORDER BY ts DESC LIMIT 1"
        ).fetchone()
        recent = conn.execute(
            "SELECT COALESCE(SUM(count), 0) AS total FROM request_buckets WHERE ts >= ? AND ts <= ?",
            (now - 60, now),
        ).fetchone()
        current = {
            "reqPerMin": int(recent["total"] or 0) if recent else 0,
            "sample": None,
        }
        if row is not None:
            mem_total = int(row["mem_total"] or 0)
            mem_used = int(row["mem_used"] or 0)
            current["sample"] = {
                "ts": int(row["ts"]),
                "cpu": round(float(row["cpu"] or 0), 2),
                "mem": mem_used,
                "memTotal": mem_total,
                "memPct": round(mem_used * 100.0 / mem_total, 2) if mem_total else 0.0,
                "diskRead": int(row["disk_read_bps"] or 0),
                "diskWrite": int(row["disk_write_bps"] or 0),
                "diskUsed": int(row["disk_used"] or 0),
                "diskTotal": int(row["disk_total"] or 0),
                "netSent": int(row["net_sent_bps"] or 0),
                "netRecv": int(row["net_recv_bps"] or 0),
            }
            current["staleSec"] = max(0, now - int(row["ts"]))
        return current

    def query_profile(self, days: int = 7, now: float | None = None) -> dict:
        now_ts = int(now if now is not None else time.time())
        days = max(1, min(30, int(days)))
        today = datetime.fromtimestamp(now_ts).date()
        start_date = today - timedelta(days=days - 1)
        dates = [(start_date + timedelta(days=i)).isoformat() for i in range(days)]
        date_index = {name: i for i, name in enumerate(dates)}
        start_ts = int(time.mktime((start_date.year, start_date.month, start_date.day, 0, 0, 0, 0, 0, -1)))
        tomorrow = today + timedelta(days=1)
        end_ts = int(time.mktime((tomorrow.year, tomorrow.month, tomorrow.day, 0, 0, 0, 0, 0, -1)))
        offset = int(datetime.fromtimestamp(now_ts).astimezone().utcoffset().total_seconds())

        cells = {key: [[None] * 24 for _ in dates] for key in
                 ("requests", "cpu", "mem", "disk", "netRecv", "netSent")}

        conn = self._connect(readonly=True)
        try:
            sample_rows = conn.execute(
                """SELECT ts - ((ts + ?) % 3600) AS h,
                          MAX(cpu) AS cpu,
                          MAX(CASE WHEN mem_total > 0 THEN mem_used * 100.0 / mem_total ELSE 0 END) AS mem,
                          MAX(disk_read_bps + disk_write_bps) AS disk,
                          MAX(net_recv_bps) AS net_recv,
                          MAX(net_sent_bps) AS net_sent
                   FROM samples WHERE ts >= ? AND ts < ?
                   GROUP BY h""",
                (offset, start_ts, end_ts),
            ).fetchall()
            req_rows = conn.execute(
                """SELECT ts - ((ts + ?) % 3600) AS h, SUM(count) AS total
                   FROM request_buckets WHERE ts >= ? AND ts < ?
                   GROUP BY h""",
                (offset, start_ts, end_ts),
            ).fetchall()
        finally:
            conn.close()

        def place(hour_start_epoch: int):
            local = datetime.fromtimestamp(int(hour_start_epoch))
            day = local.date().isoformat()
            idx = date_index.get(day)
            if idx is None:
                return None
            return idx, local.hour

        for row in sample_rows:
            pos = place(row["h"])
            if pos is None:
                continue
            i, hour = pos
            cells["cpu"][i][hour] = round(float(row["cpu"] or 0), 2)
            cells["mem"][i][hour] = round(float(row["mem"] or 0), 2)
            cells["disk"][i][hour] = int(row["disk"] or 0)
            cells["netRecv"][i][hour] = int(row["net_recv"] or 0)
            cells["netSent"][i][hour] = int(row["net_sent"] or 0)
        for row in req_rows:
            pos = place(row["h"])
            if pos is None:
                continue
            i, hour = pos
            cells["requests"][i][hour] = int(row["total"] or 0)

        units = {
            "requests": "count",
            "cpu": "%",
            "mem": "%",
            "disk": "bytes/s",
            "netRecv": "bytes/s",
            "netSent": "bytes/s",
        }
        metrics = {}
        for key, matrix in cells.items():
            peak = None
            for i, row in enumerate(matrix):
                for hour, value in enumerate(row):
                    if value is None:
                        continue
                    if peak is None or value > peak["value"]:
                        peak = {"date": dates[i], "hour": hour, "value": value}
            metrics[key] = {
                "unit": units[key],
                "cells": matrix,
                "peak": peak,
            }
        return {
            "days": days,
            "dates": dates,
            "from": start_ts,
            "to": end_ts,
            "generatedAt": now_ts,
            "metrics": metrics,
        }
