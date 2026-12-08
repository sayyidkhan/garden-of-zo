import argparse
import importlib.util
import io
import json
import sqlite3
import subprocess
import time
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("retention_backups", Path(__file__).resolve().parents[2] / "operations/database_backups.py")
b = importlib.util.module_from_spec(spec)
spec.loader.exec_module(b)


class RetentionTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        for name, value in {"BACKUPS": self.root / "copies", "LEDGER": self.root / "ledger",
                            "HERMES": self.root / "hermes", "ORIN": self.root / "orin",
                            "SCHEDULE": self.root / "schedule.json", "EVIDENCE": self.root / "evidence.json",
                            "PREFERENCES": self.root / "preferences.json", "SOURCE_ROOTS": (self.root,)}.items():
            self.enterContext(patch.object(b, name, value))
        self.source = self.root / "live.sqlite"
        with sqlite3.connect(self.source) as db:
            db.execute("CREATE TABLE example (id INTEGER)")
            db.execute("INSERT INTO example VALUES (1)")

    def copy(self, stamp, source=None):
        source = source or self.source
        root, key, name = b.garden_snapshot_location(source)
        return b.backup_database(source, root / stamp / key / name)

    def test_limit_keeps_newest_three_without_touching_other_sources_or_archives(self):
        old = [self.copy(f"2026010{n}T000000Z") for n in range(1, 5)]
        new = self.copy("20260105T000000.000001Z")
        other = self.root / "other.sqlite"
        other.write_bytes(self.source.read_bytes())
        sibling = self.copy("20260101T000000Z", other)
        protected = b.BACKUPS / "migration" / "live.sqlite"
        protected.parent.mkdir(); protected.write_bytes(b"protected")
        link = b.BACKUPS / "20260101T000001Z" / b.garden_snapshot_location(self.source)[1] / self.source.name
        link.parent.mkdir(parents=True); link.symlink_to(self.source)
        self.assertEqual(b.prune_copies(self.source, new, 3), 2)
        self.assertEqual([Path(x["path"]).exists() for x in old], [False, False, True, True])
        self.assertTrue(Path(new["path"]).exists())
        self.assertTrue(Path(sibling["path"]).exists())
        self.assertTrue(protected.exists())
        self.assertTrue(link.is_symlink())
        self.assertTrue(self.source.exists())

    def test_limit_one_and_tampered_replacement_preserve_previous_copy(self):
        old = self.copy("20260101T000000Z")
        new = self.copy("20260102T000000Z")
        Path(new["path"]).write_bytes(b"tampered")
        with self.assertRaises(ValueError): b.prune_copies(self.source, new, 1)
        self.assertTrue(Path(old["path"]).exists())
        Path(new["path"]).unlink()
        new = self.copy("20260102T000000Z")
        self.assertEqual(b.prune_copies(self.source, new, 1), 1)
        self.assertTrue(Path(new["path"]).exists())

    def test_default_unlimited_and_invalid_limit_are_safe(self):
        self.assertIsNone(b.read_copy_limit())
        old = self.copy("20260101T000000Z")
        new = self.copy("20260102T000000Z")
        self.assertEqual(b.prune_copies(self.source, new, None), 0)
        for limit in [0, -1, True, 1.5, 1001, "3"]:
            b.SCHEDULE.write_text(json.dumps({"keepCopies": limit}))
            with self.assertRaises(ValueError): b.read_copy_limit()
        self.assertTrue(Path(old["path"]).exists())

    def test_native_limit_only_removes_matching_database_not_shared_backup_or_migration(self):
        source = b.HERMES / "profiles/runa/state.db"
        root = b.HERMES / "backups/runa"
        paths = []
        for n in range(1, 5):
            folder = root / f"2026010{n}T000000Z"
            folder.mkdir(parents=True)
            path = folder / "state.db"; path.write_bytes(self.source.read_bytes()); paths.append(path)
            (folder / "projects.db").write_bytes(b"other database")
            (folder / "SHA256SUMS").write_text(b.digest(path) + "  state.db\n" + b.digest(folder / "projects.db") + "  projects.db\n")
        entry = {"path": str(paths[-1]), "sha256": b.digest(paths[-1])}
        self.assertEqual(b.prune_copies(source, entry, 2), 2)
        self.assertEqual([p.exists() for p in paths], [False, False, True, True])
        self.assertEqual(len(list(root.glob("*/projects.db"))), 4)
        self.assertEqual(len(list(root.glob("*/SHA256SUMS"))), 4)
        for folder in root.iterdir():
            for line in (folder / "SHA256SUMS").read_text().splitlines():
                checksum, filename = line.split()
                self.assertEqual(b.digest(folder / filename), checksum)
        rolling = b.HERMES / "backups/orin/current-projects/projects.db"
        rolling.parent.mkdir(parents=True); rolling.write_bytes(b"rolling")
        self.assertEqual(b.prune_copies(b.HERMES / "profiles/orin/projects.db", {"path": str(rolling), "sha256": b.digest(rolling)}, 1), 0)
        self.assertTrue(rolling.exists())

    def run_backup(self, scheduled=False, dry=False):
        inventory = self.root / "inventory.json"
        inventory.write_text(json.dumps({"coverage": {"databases": {"complete": True}}, "databases": [
            {"path": str(self.source), "engine": "SQLite", "category": "application"}]}))
        with patch("sys.stdout", new_callable=io.StringIO) as output:
            b.run(argparse.Namespace(inventory=inventory, dry_run=dry, scheduled=scheduled, refresh_existing=True))
            return json.loads(output.getvalue())

    def test_successful_checks_slide_without_duplicate_copies_but_dry_and_failures_do_not(self):
        self.run_backup(); self.run_backup()
        entries = list(b.BACKUPS.glob("*/*/live.sqlite"))
        self.assertEqual(len(entries), 2)
        b.SCHEDULE.write_text(json.dumps({"keepCopies": 1}))
        self.run_backup(dry=True)
        self.assertTrue(all(p.exists() for p in entries))
        with patch.object(b, "backup_database", side_effect=ValueError("failed verification")):
            with self.assertRaises(SystemExit): self.run_backup()
        self.assertTrue(all(p.exists() for p in entries))
        prior = json.loads(b.EVIDENCE.read_text())[str(self.source)]
        result = self.run_backup(scheduled=True)
        self.assertEqual(result["prunedCopies"], 1)
        self.assertEqual(result["verifiedDatabases"], 0)
        kept = json.loads(b.EVIDENCE.read_text())[str(self.source)]
        self.assertEqual(kept["path"], prior["path"])
        self.assertEqual(kept["lastAt"], prior["lastAt"])
        self.assertEqual(len(list(b.BACKUPS.glob("*/*/live.sqlite"))), 1)
        with sqlite3.connect(self.source) as db: db.execute("INSERT INTO example VALUES (2)")
        result = self.run_backup(scheduled=True)
        self.assertEqual(result["prunedCopies"], 1)
        latest = json.loads(b.EVIDENCE.read_text())[str(self.source)]
        self.assertTrue(Path(latest["path"]).exists())
        self.assertEqual(b.digest(Path(latest["path"])), latest["sha256"])

    def test_native_unlink_failure_restores_previous_manifest(self):
        source = b.HERMES / "profiles/runa/state.db"
        root = b.HERMES / "backups/runa"
        for stamp in ["20260101T000000Z", "20260102T000000Z"]:
            folder = root / stamp; folder.mkdir(parents=True)
            path = folder / "state.db"; path.write_bytes(self.source.read_bytes())
            (folder / "checksums.json").write_text(json.dumps({"state.db": b.digest(path)}))
        old = root / "20260101T000000Z/state.db"
        manifest = old.parent / "checksums.json"
        original = manifest.read_text()
        newest = root / "20260102T000000Z/state.db"
        unlink = Path.unlink
        def deny(path, *args, **kwargs):
            if path == old: raise PermissionError()
            return unlink(path, *args, **kwargs)
        with patch.object(Path, "unlink", deny), self.assertRaises(PermissionError):
            b.prune_copies(source, {"path": str(newest), "sha256": b.digest(newest)}, 1)
        self.assertTrue(old.exists())
        self.assertEqual(manifest.read_text(), original)

    def test_unchanged_check_keeps_newest_three_and_respects_exclusion(self):
        for _ in range(5): self.run_backup()
        paths = sorted(b.BACKUPS.glob("*/*/live.sqlite"))
        b.SCHEDULE.write_text(json.dumps({"keepCopies": 3}))
        b.PREFERENCES.write_text(json.dumps({"excluded": ["database:" + str(self.source)]}))
        self.run_backup(scheduled=True)
        self.assertTrue(all(p.exists() for p in paths))
        b.PREFERENCES.write_text(json.dumps({"excluded": []}))
        result = self.run_backup(scheduled=True)
        self.assertEqual(result["prunedCopies"], 2)
        self.assertEqual(sorted(b.BACKUPS.glob("*/*/live.sqlite")), paths[-3:])

    def test_native_cli_checks_new_evidence_before_pruning(self):
        source = b.HERMES / "profiles/runa/state.db"
        root = b.HERMES / "backups/runa"
        paths = []
        for n in range(1, 5):
            folder = root / f"2026010{n}T000000Z"; folder.mkdir(parents=True)
            path = folder / "state.db"; path.write_bytes(self.source.read_bytes()); paths.append(path)
            (folder / "SHA256SUMS").write_text(b.digest(path) + "  state.db\n")
        b.SCHEDULE.write_text(json.dumps({"keepCopies": 3}))
        argv = ["backup", "--retain-native", str(source), "--since", str(time.time() + 10)]
        with patch("sys.argv", argv), self.assertRaises(ValueError): b.main()
        self.assertTrue(all(p.exists() for p in paths))
        argv[-1] = str(paths[-1].stat().st_mtime)
        with patch("sys.argv", argv), patch("sys.stdout", new_callable=io.StringIO) as output:
            b.main()
            self.assertEqual(json.loads(output.getvalue())["prunedCopies"], 1)
        self.assertFalse(paths[0].exists())
        self.assertTrue(paths[-1].exists())

    def test_runa_selectors_can_save_back_to_back_without_overwriting(self):
        profile = self.root / "runa-profile"; profile.mkdir()
        for name in ["state.db", "projects.db"]: (profile / name).write_bytes(self.source.read_bytes())
        root = self.root / "runa-copies"
        script = Path(__file__).resolve().parents[4] / "pal/pal-agent-runa/scripts/backup_databases.sh"
        env = {"PATH": "/usr/local/bin:/usr/bin:/bin", "RUNA_PROFILE_DIR": str(profile),
               "RUNA_BACKUP_DIR": str(root), "RUNA_BACKUP_RETENTION_DAYS": "0"}
        for name in ["state.db", "projects.db"]:
            subprocess.run(["bash", str(script), "--database", name], env=env, check=True, stdout=subprocess.DEVNULL)
        folders = list(root.iterdir())
        self.assertEqual(len(folders), 2)
        self.assertTrue(all(b.snapshot_time(p.name) for p in folders))
        self.assertEqual(len(list(root.glob("*/state.db"))), 1)
        self.assertEqual(len(list(root.glob("*/projects.db"))), 1)

    def test_cleanup_failure_reports_warning_without_hiding_successful_backup(self):
        b.SCHEDULE.write_text(json.dumps({"keepCopies": 1}))
        with patch.object(b, "prune_copies", side_effect=PermissionError()): result = self.run_backup()
        self.assertEqual(result["verifiedDatabases"], 1)
        self.assertEqual(result["failures"], [])
        self.assertEqual(len(result["retentionWarnings"]), 1)
        self.assertTrue(Path(json.loads(b.EVIDENCE.read_text())[str(self.source)]["path"]).exists())


if __name__ == "__main__": unittest.main()
