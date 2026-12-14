"""审批历史落库：旧库补列、问题答案、计划决定。"""

import os
import sqlite3
import tempfile
import unittest

from src.agent.storage import AgentStorage

OLD_APPROVALS_DDL = """
CREATE TABLE approvals(
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    tool_call_id TEXT,
    tool_name TEXT NOT NULL,
    input_json TEXT,
    summary TEXT,
    risk_level TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    decided_at INTEGER,
    decided_by TEXT,
    note TEXT
);
"""


class ApprovalStorageTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.mkdtemp(prefix="dragon-storage-test-")
        self.db_path = os.path.join(self.temp_dir, "agent.db")
        conn = sqlite3.connect(self.db_path)
        conn.executescript(OLD_APPROVALS_DDL)
        conn.execute(
            "INSERT INTO approvals(id, conversation_id, tool_name, input_json, status, created_at) "
            "VALUES('old-pending', 'conv-old', 'Write', '{}', 'pending', 1)"
        )
        conn.commit()
        conn.close()
        self.storage = AgentStorage(self.db_path)

    def tearDown(self):
        self.storage.close()
        import shutil
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    def test_migrates_old_table_and_keeps_row(self):
        columns = {
            row["name"] for row in self.storage._conn.execute(
                "PRAGMA table_info(approvals)"
            )
        }
        self.assertIn("decision", columns)
        self.assertIn("answers_json", columns)
        # 启动时的 _recover_interrupted 会把没有内存 future 的 pending 标为 expired，
        # 但记录本身必须保留下来，刷新历史时仍能看到这张卡片。
        resolved = self.storage.get_approvals("conv-old")
        self.assertEqual([item["id"] for item in resolved], ["old-pending"])
        self.assertEqual(resolved[0]["status"], "expired")
        self.assertEqual(self.storage.get_pending_approvals("conv-old"), [])

    def test_question_answers_survive_resolution(self):
        approval_id = self.storage.add_approval(
            "conv-question",
            "tool-question",
            "AskUserQuestion",
            {"questions": [{"question": "选哪个？"}]},
            "选哪个？",
            "low",
        )
        self.storage.resolve_approval(
            approval_id,
            "allowed",
            "dragon",
            decision="allow_once",
            answers={"选哪个？": ["方案 A", "方案 B"]},
        )
        resolved = self.storage.get_approvals("conv-question")
        self.assertEqual(len(resolved), 1)
        self.assertEqual(resolved[0]["decision"], "allow_once")
        self.assertEqual(resolved[0]["answers"], {"选哪个？": ["方案 A", "方案 B"]})
        self.assertEqual(self.storage.get_pending_approvals("conv-question"), [])

    def test_plan_decision_survives_resolution(self):
        approval_id = self.storage.add_approval(
            "conv-plan",
            "tool-plan",
            "ExitPlanMode",
            {"plan": "# 计划"},
            "计划已就绪",
            "low",
        )
        self.storage.resolve_approval(
            approval_id, "allowed", "dragon", decision="allow_once"
        )
        resolved = self.storage.get_approvals("conv-plan")
        self.assertEqual(resolved[0]["status"], "allowed")
        self.assertEqual(resolved[0]["decision"], "allow_once")
        self.assertEqual(resolved[0]["input"]["plan"], "# 计划")


if __name__ == "__main__":
    unittest.main()
