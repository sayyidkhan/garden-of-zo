import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

from workflow_evidence import workflow_evidence


class WorkflowEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)

    def write(self, name, value):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(value))
        return path

    def test_existing_reports_return_only_bounded_summary_fields(self):
        self.write("Start/garden-of-zo/openzo/.state/last-check.json",
                   {"checked_at": "2026-12-07T01:00:00Z", "status": "unavailable", "private": "secret payload"})
        self.write("Start/garden-of-zo/zo-usage/backend/data/codex-retention/2026-12-07.json",
                   {"time_sgt": "2026-12-07T04:00:00+08:00", "mode": "apply", "counts": {"private": "secret payload"}})
        jobs = "Start/pal/pal-workflow-socialmediawhisperer/.runtime/jobs/"
        self.write(jobs + "older.json", {"updated_at": "2026-12-06T10:00:00Z", "state": "succeeded"})
        self.write(jobs + "latest.json", {"updated_at": "2026-12-07T10:00:00Z", "state": "failed",
                                         "result": {"private": "secret payload"}})
        evidence = workflow_evidence(self.root)
        self.assertEqual(evidence["Monitor OpenZo Website Updates"]["status"], "Source unavailable")
        self.assertEqual(evidence["Daily Codex Session Cleanup"]["status"], "Completed")
        self.assertEqual(evidence["workflow:instagram-media-research"]["status"], "Failed")
        self.assertIn("2026-12-07T10:00:00", evidence["workflow:instagram-media-research"]["lastAt"])
        for entry in evidence.values():
            self.assertLessEqual(set(entry), {"status", "lastAt", "source", "limitation"})
        self.assertNotIn("secret payload", json.dumps(evidence))

    def test_missing_and_invalid_reports_remain_unknown(self):
        self.write("Start/garden-of-zo/openzo/.state/last-check.json", {"checked_at": "invalid", "status": "ok"})
        evidence = workflow_evidence(self.root)
        for key in ["Monitor OpenZo Website Updates", "Daily Codex Session Cleanup",
                    "Hourly Bastion Doctor and Safe Cleric Auto-Heal"]:
            self.assertEqual(evidence[key]["status"], "History unavailable")
            self.assertIsNone(evidence[key]["lastAt"])
        self.assertEqual(evidence["workflow:instagram-media-research"]["status"], "No job reports")

    def test_symlinked_reports_and_preview_cleanups_are_rejected(self):
        external = self.write("external.json", {"checked_at": "2026-12-07T01:00:00Z", "status": "ok"})
        destination = self.root / "Start/garden-of-zo/openzo/.state/last-check.json"
        destination.parent.mkdir(parents=True)
        destination.symlink_to(external)
        self.write("Start/garden-of-zo/zo-usage/backend/data/codex-retention/2026-12-07.json",
                   {"time_sgt": "2026-12-07T04:00:00+08:00", "mode": "preview"})
        evidence = workflow_evidence(self.root)
        self.assertIsNone(evidence["Monitor OpenZo Website Updates"]["lastAt"])
        self.assertIsNone(evidence["Daily Codex Session Cleanup"]["lastAt"])

    def test_bastion_uses_a_read_only_timestamp_aggregate(self):
        path = self.root / "Start/pal/pal-agent-bastion/var/bastion.db"
        path.parent.mkdir(parents=True)
        with sqlite3.connect(path) as connection:
            connection.execute("CREATE TABLE heartbeats(checked_at TEXT, report_json TEXT)")
            connection.executemany("INSERT INTO heartbeats VALUES(?,?)",
                                   [("2026-12-06T01:00:00Z", "private payload"),
                                    ("2026-12-07T01:00:00Z", "private payload")])
        original = path.read_bytes()
        entry = workflow_evidence(self.root)["Hourly Bastion Doctor and Safe Cleric Auto-Heal"]
        self.assertEqual(entry["status"], "Health check recorded")
        self.assertTrue(entry["lastAt"].startswith("2026-12-07"))
        self.assertIn("does not establish", entry["limitation"])
        self.assertEqual(original, path.read_bytes())
        self.assertNotIn("private payload", json.dumps(entry))

    def test_guidance_review_uses_explicit_heading_without_exposing_log_body(self):
        folder = self.root / "Reports/workspace-history"
        folder.mkdir(parents=True)
        (folder / "2026-12-01.md").write_text(
            "## 09:05 SGT — Monthly Workspace Guidance Review — first scheduled run\n"
            "Private work log details must never be returned.\n")
        entry = workflow_evidence(self.root)["monthly agents.md workspace guidance review"]
        self.assertEqual(entry["status"], "Review recorded")
        self.assertEqual(entry["lastAt"], "2026-12-01T09:05:00+08:00")
        self.assertNotIn("Private work log", json.dumps(entry))

    def test_durik_reads_latest_review_date_without_returning_findings(self):
        folder = "Start/pal/pal-agent-durik/var/"
        self.write(folder + "reviews/first.json", {"generatedAt": "2026-10-15T01:00:00Z",
                                                 "findings": ["private review content"]})
        self.write(folder + "reviews/last.json", {"generatedAt": "2026-10-16T01:00:00Z",
                                                "summary": "private review content"})
        evidence = workflow_evidence(self.root)
        review = evidence["workflow:security-review"]
        self.assertEqual(review["status"], "Review recorded")
        self.assertTrue(review["lastAt"].startswith("2026-10-16"))
        self.assertNotIn("private review content", json.dumps(evidence))
        self.assertEqual(evidence["workflow:security-knowledge-learning"]["status"], "No learning records")

    def test_durik_learning_date_does_not_claim_activation(self):
        self.write("Start/pal/pal-agent-durik/var/knowledge-candidates/candidate.json",
                   {"createdAt": "2026-12-08T01:00:00Z", "status": "pending-founder-review",
                    "sanitisedLesson": "private lesson content"})
        entry = workflow_evidence(self.root)["workflow:security-knowledge-learning"]
        self.assertEqual(entry["status"], "Learning candidate recorded")
        self.assertNotIn("private lesson content", json.dumps(entry))

    def test_incomplete_jobs_do_not_claim_a_latest_success(self):
        jobs = "Start/pal/pal-workflow-socialmediawhisperer/.runtime/jobs/"
        self.write(jobs + "good.json", {"updated_at": "2026-12-06T10:00:00Z", "state": "succeeded"})
        self.write(jobs + "invalid.json", {"updated_at": "bad", "state": "succeeded"})
        self.assertEqual(workflow_evidence(self.root)["workflow:instagram-media-research"]["status"],
                         "History unavailable")


if __name__ == "__main__":
    unittest.main()
