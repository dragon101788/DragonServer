"""磁盘操作日志测试：批量写入、筛选分页、级别清理、队列边界与下载合并。"""

import json
import os
import shutil
import sys
import tempfile
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from src import disk_audit  # noqa: E402
from src.disk_audit.store import AuditWriter, DiskAuditStore  # noqa: E402


def _event(ts, **overrides):
    row = {
        "ts": int(ts),
        "level": "medium",
        "action": "upload",
        "result": "ok",
        "username": "alice",
        "source": "webdav",
        "ip": "127.0.0.1",
        "user_agent": "unittest",
        "path": "/a.txt",
        "real_path": "D:/data/a.txt",
        "target_path": "",
        "is_dir": False,
        "size": 10,
        "overwritten": False,
        "detail": "{}",
    }
    row.update(overrides)
    return row


def _write_sync(store, rows):
    writer = AuditWriter(store)
    writer.start()
    try:
        for row in rows:
            assert writer.put(row)
        assert writer.flush(timeout=5)
    finally:
        writer.stop(timeout=5)


class DiskAuditStoreTests(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="dragon-disk-audit-test-")
        self.store = DiskAuditStore(os.path.join(self.root, "disk_ops.db"))

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def test_batch_query_filters_and_pagination(self):
        base = 1_700_000_000
        rows = [
            _event(base + 1, username="alice", action="mkdir", path="/docs"),
            _event(base + 2, username="alice", action="delete", level="critical", path="/docs/a.txt"),
            _event(base + 3, username="bob", action="upload", path="/b.txt"),
            _event(base + 4, username="alice", action="move", level="high", path="/a.txt", target_path="/b.txt"),
            _event(base + 5, username="alice", action="delete", level="critical", path="/x.txt", result="failed"),
        ]
        _write_sync(self.store, rows)

        everything = self.store.query({"from_ts": base, "to_ts": base + 10}, limit=2)
        self.assertEqual(len(everything["items"]), 2)
        self.assertTrue(everything["has_more"])
        second = self.store.query(
            {"from_ts": base, "to_ts": base + 10}, limit=2, cursor=everything["next_cursor"]
        )
        self.assertEqual([item["ts"] for item in second["items"]], [base + 3, base + 2])
        third = self.store.query(
            {"from_ts": base, "to_ts": base + 10}, limit=2, cursor=second["next_cursor"]
        )
        self.assertEqual([item["ts"] for item in third["items"]], [base + 1])
        self.assertFalse(third["has_more"])
        self.assertIsNone(third["next_cursor"])

        by_user = self.store.query(
            {"from_ts": base, "to_ts": base + 10, "username": "alice"}, limit=50
        )
        self.assertEqual({item["username"] for item in by_user["items"]}, {"alice"})
        self.assertEqual(len(by_user["items"]), 4)

        deletes = self.store.query(
            {"from_ts": base, "to_ts": base + 10, "level": "critical", "action": "delete"},
            limit=50,
        )
        self.assertEqual([item["ts"] for item in deletes["items"]], [base + 5, base + 2])

        failed = self.store.query(
            {"from_ts": base, "to_ts": base + 10, "result": "failed"}, limit=50
        )
        self.assertEqual(len(failed["items"]), 1)

        keyword = self.store.query(
            {"from_ts": base, "to_ts": base + 10, "keyword": "b.txt"}, limit=50
        )
        self.assertEqual({item["ts"] for item in keyword["items"]}, {base + 3, base + 4})

    def test_prune_by_level_retention(self):
        now = 1_800_000_000
        rows = [
            _event(now - 10 * 86400, level="critical", path="/old-critical"),
            _event(now - 2 * 86400, level="critical", path="/new-critical"),
            _event(now - 100 * 86400, level="medium", path="/old-medium"),
            _event(now - 1_000 * 86400, level="low", action="download", path="/old-download"),
        ]
        _write_sync(self.store, rows)
        deleted = self.store.prune(
            {"critical": 365, "high": 180, "medium": 90, "low": 30}, now=now, chunk_size=2
        )
        self.assertEqual(deleted, 2)
        remaining = self.store.query({"from_ts": 0, "to_ts": now + 10}, limit=50)["items"]
        self.assertEqual({item["path"] for item in remaining}, {"/new-critical", "/old-critical"})

    def test_export_iterates_all_rows(self):
        base = 1_700_000_000
        _write_sync(self.store, [_event(base + i, path=f"/f{i}.txt") for i in range(1, 6)])
        exported = list(
            self.store.iter_export({"from_ts": base, "to_ts": base + 10}, batch_size=2)
        )
        self.assertEqual(
            [item["path"] for item in exported],
            [f"/f{i}.txt" for i in range(5, 0, -1)],
        )


class DiskAuditQueueTests(unittest.TestCase):
    def test_queue_bounds_drop_low_but_keep_high(self):
        writer = AuditWriter(DiskAuditStore(":memory:"))
        writer.MAX_LOW = 2
        writer.MAX_HIGH = 2
        self.assertTrue(writer.put(_event(1, level="low", action="download")))
        self.assertTrue(writer.put(_event(2, level="low", action="download")))
        self.assertFalse(writer.put(_event(3, level="low", action="download")))
        self.assertEqual(writer.dropped_low, 1)

        self.assertTrue(writer.put(_event(4, level="critical", action="delete")))
        self.assertTrue(writer.put(_event(5, level="high", action="move")))
        self.assertTrue(writer.put(_event(6, level="critical", action="delete")))
        self.assertEqual(writer.dropped_high, 1)
        self.assertEqual([row["level"] for row in writer._high], ["high", "critical"])

    def test_download_coalescing(self):
        disk_audit._download_seen.clear()
        self.assertTrue(disk_audit._should_log_download("alice", "webdav", "D:/x", "/x", "1.1.1.1"))
        self.assertFalse(disk_audit._should_log_download("alice", "webdav", "D:/x", "/x", "1.1.1.1"))
        self.assertTrue(disk_audit._should_log_download("bob", "webdav", "D:/x", "/x", "1.1.1.1"))
        self.assertTrue(disk_audit._should_log_download("alice", "webdav", "D:/x", "/x", "2.2.2.2"))

    def test_sensitive_detail_is_removed(self):
        cleaned = json.loads(
            disk_audit._sanitize_detail({
                "password": "p@ss",
                "token": "secret-token",
                "nested": {"secret_key": "abc", "ok": 1},
                "note": "visible",
            })
        )
        self.assertNotIn("password", cleaned)
        self.assertNotIn("token", cleaned)
        self.assertEqual(cleaned["nested"], {"ok": 1})
        self.assertEqual(cleaned["note"], "visible")
        dumped = json.dumps(cleaned)
        self.assertNotIn("p@ss", dumped)
        self.assertNotIn("secret-token", dumped)

    def test_level_resolution(self):
        self.assertEqual(disk_audit.resolve_level("delete"), "critical")
        self.assertEqual(disk_audit.resolve_level("upload", overwritten=True), "critical")
        self.assertEqual(disk_audit.resolve_level("move"), "high")
        self.assertEqual(disk_audit.resolve_level("download"), "low")
        self.assertEqual(disk_audit.resolve_level("upload"), "medium")

    def test_record_download_respects_config(self):
        calls = []

        def fake_record(**kwargs):
            calls.append(kwargs)
            return True

        disk_audit._download_seen.clear()
        with mock.patch.object(disk_audit, "downloads_enabled", return_value=False):
            with mock.patch.object(disk_audit, "record_disk_event", side_effect=fake_record):
                self.assertFalse(
                    disk_audit.record_download(path="/x", real_path="D:/x", username="alice")
                )
        self.assertEqual(calls, [])

        with mock.patch.object(disk_audit, "downloads_enabled", return_value=True):
            with mock.patch.object(disk_audit, "record_disk_event", side_effect=fake_record):
                self.assertTrue(
                    disk_audit.record_download(path="/x", real_path="D:/x", username="alice")
                )
                self.assertFalse(
                    disk_audit.record_download(path="/x", real_path="D:/x", username="alice")
                )
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["action"], "download")
        self.assertEqual(calls[0]["level"], "low")


if __name__ == "__main__":
    unittest.main()
