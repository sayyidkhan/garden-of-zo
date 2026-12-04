import hashlib
import json
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import cloud_backups as cloud
import database_backups as local


class FakeDrive:
    def __init__(self):
        self.files = {}
        self.uploads = 0
        self.trashed = []
        self.fail_upload = False
        self.bad_checksum = False
        self.folders = {}
        self.share_destination = False

    def identity(self):
        pass

    def folder(self, parent, name):
        key = parent + "_" + name
        self.folders[key] = {"id": key, "name": name, "parents": [parent], "shared": self.share_destination,
                            "owners": [{"emailAddress": cloud.ACCOUNT}], "permissions": []}
        return key

    def search(self, query):
        parent = query.split("'")[1]
        return [meta.copy() for meta in self.files.values() if parent in meta["parents"] and not meta.get("trashed")]

    def get(self, key):
        return (self.files[key] if key in self.files else self.folders[key]).copy()

    def upload(self, path, folder, name, source_hash, sha):
        if self.fail_upload:
            raise OSError("network offline")
        self.uploads += 1
        key = "copy_" + str(self.uploads)
        self.files[key] = {"id": key, "name": name, "size": path.stat().st_size, "parents": [folder],
            "shared": False, "owners": [{"emailAddress": cloud.ACCOUNT}], "permissions": [],
            "sha256Checksum": "0" * 64 if self.bad_checksum else local.digest(path),
            "appProperties": {"garden_source": source_hash, "garden_sha256": sha}}
        return key

    def trash(self, key):
        self.trashed.append(key)
        self.files[key]["trashed"] = True


class CloudBackupTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(cloud, "ACCOUNT", "backup@example.test"))
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.patches = []
        for obj, name, value in [(cloud, "SETTINGS", self.root / "settings.json"), (cloud, "STATE", self.root / "cloud.json"), (cloud, "PENDING", self.root / "pending"),
                (local, "BACKUPS", self.root / "backups"), (local, "LEDGER", self.root / "ledger"),
                (local, "EVIDENCE", self.root / "evidence.json"), (local, "PREFERENCES", self.root / "preferences.json"),
                (local, "SCHEDULE", self.root / "schedule.json"), (local, "SOURCE_ROOTS", (self.root,))]:
            item = patch.object(obj, name, value)
            item.start()
            self.patches.append(item)
        self.source = self.root / "live.sqlite"
        with sqlite3.connect(self.source) as c:
            c.execute("create table data(value text)")
            c.execute("insert into data values('original')")
        self.row = {"id": "database:" + str(self.source), "path": str(self.source), "engine": "SQLite", "category": "application", "owner": "app:test"}
        self.inventory = {"coverage": {"databases": {"complete": True}}, "databases": [self.row]}
        self.settings = {"enabled": True, "account": cloud.ACCOUNT}
        self.state = {}
        self.drive = FakeDrive()
        self.new_copy("20261201T000000Z")
        local.SCHEDULE.write_text(json.dumps({"keepCopies": 1}))

    def tearDown(self):
        for item in reversed(self.patches):
            item.stop()
        self.tmp.cleanup()

    def new_copy(self, stamp, value=None):
        if value:
            with sqlite3.connect(self.source) as c:
                c.execute("insert into data values(?)", [value])
        target = local.BACKUPS / stamp / "source" / "live.sqlite"
        entry = local.backup_database(self.source, target)
        local.EVIDENCE.write_text(json.dumps({str(self.source): entry}))
        return entry

    def run_sync(self):
        return cloud.sync(self.inventory, self.drive, self.settings, self.state)

    def test_missing_private_account_fails_closed(self):
        with patch.object(cloud, "SETTINGS", self.root / "absent.json"), patch.object(cloud, "ACCOUNT", None):
            self.assertIsNone(cloud.configured_account())
            with self.assertRaises(ValueError):
                cloud.Drive(token="synthetic-token")
            with self.assertRaises(ValueError):
                self.run_sync()
        self.assertEqual(self.drive.uploads, 0)

    def test_new_copy_verified_and_source_unchanged(self):
        before = self.source.read_bytes()
        self.assertEqual(self.run_sync()["uploaded"], 1)
        self.assertEqual(self.source.read_bytes(), before)
        self.assertTrue(cloud.status(self.inventory, self.state, self.settings)["databases"][self.row["id"]]["matched"])
        self.assertEqual(cloud.STATE.stat().st_mode & 0o777, 0o600)

    def test_identical_copy_never_uploads_or_rotates(self):
        self.run_sync()
        files = json.dumps(self.drive.files)
        self.assertEqual(self.run_sync()["unchanged"], 1)
        self.assertEqual(self.drive.uploads, 1)
        self.assertEqual(json.dumps(self.drive.files), files)
        self.assertEqual(self.drive.trashed, [])

    def test_verified_replacement_then_limit_rotation(self):
        self.run_sync()
        self.new_copy("20261202T000000Z", "changed")
        self.assertEqual(self.run_sync()["uploaded"], 1)
        self.assertEqual(self.drive.trashed, ["copy_1"])
        self.assertEqual(len(self.state["sources"][str(self.source)]["copies"]), 1)

    def test_failed_upload_keeps_old_cloud_and_pending_local(self):
        self.run_sync()
        self.new_copy("20261202T000000Z", "changed")
        self.drive.fail_upload = True
        self.assertEqual(self.run_sync()["failed"], 1)
        self.assertEqual(self.drive.trashed, [])
        self.assertEqual(len(list(cloud.PENDING.rglob("*.sqlite"))), 1)
        self.drive.fail_upload = False
        self.assertEqual(self.run_sync()["uploaded"], 1)
        self.assertEqual(len(list(cloud.PENDING.rglob("*.sqlite"))), 0)

    def test_checksum_failure_cannot_rotate_or_claim_complete(self):
        self.run_sync()
        self.new_copy("20261202T000000Z", "changed")
        self.drive.bad_checksum = True
        self.assertEqual(self.run_sync()["failed"], 1)
        self.assertEqual(self.drive.trashed, [])
        self.assertFalse(cloud.status(self.inventory, self.state, self.settings)["databases"][self.row["id"]]["matched"])

    def test_changed_local_is_not_cloud_complete(self):
        self.run_sync()
        self.new_copy("20261202T000000Z", "changed")
        self.assertFalse(cloud.status(self.inventory, self.state, self.settings)["databases"][self.row["id"]]["matched"])

    def test_stale_cloud_verification_is_not_complete(self):
        self.run_sync()
        self.state["sources"][str(self.source)]["verifiedAt"] = time.time() - 27 * 3600
        self.assertFalse(cloud.status(self.inventory, self.state, self.settings)["databases"][self.row["id"]]["matched"])

    def test_excluded_and_unsupported_sources_are_skipped(self):
        self.row["backupExcluded"] = True
        self.assertEqual(self.run_sync()["uploaded"], 0)
        del self.row["backupExcluded"]
        self.row["category"] = "host runtime"
        self.assertEqual(self.run_sync()["uploaded"], 0)

    def test_persisted_exclusion_wins_over_stale_inventory(self):
        local.PREFERENCES.write_text(json.dumps({"excluded": [self.row["id"]], "included": []}))
        self.assertEqual(self.run_sync()["uploaded"], 0)

    def test_no_verified_evidence_never_uploads_live_database(self):
        local.EVIDENCE.write_text('{}')
        self.assertEqual(self.run_sync()["uploaded"], 0)

    def test_unknown_files_are_not_retention_candidates(self):
        self.run_sync()
        foreign = self.drive.files["copy_1"].copy()
        foreign.update(id="unrelated", appProperties={})
        self.drive.files["unrelated"] = foreign
        self.new_copy("20261202T000000Z", "changed")
        self.run_sync()
        self.assertNotIn("unrelated", self.drive.trashed)

    def test_wrong_account_or_incomplete_inventory_rejected(self):
        self.settings["account"] = "other@example.com"
        with self.assertRaises(ValueError): self.run_sync()
        self.settings["account"] = cloud.ACCOUNT
        self.inventory["coverage"]["databases"]["complete"] = False
        with self.assertRaises(ValueError): self.run_sync()
        self.assertEqual(self.drive.uploads, 0)

    def test_shared_destination_rejected(self):
        with self.assertRaises(ValueError):
            cloud.private_file({"id": "x", "shared": True, "parents": ["folder"], "owners": [{"emailAddress": cloud.ACCOUNT}]}, "folder")

    def test_approved_shared_destination_can_upload_and_verify_unchanged_copies(self):
        cloud.SETTINGS.write_text(json.dumps({"allowedSharingEmails": ["secondary@example.test"]}))
        get = self.drive.get
        def shared_get(key):
            return {**get(key), "shared": True, "permissions": [
                {"type": "user", "role": "owner", "emailAddress": cloud.ACCOUNT},
                {"type": "user", "role": "writer", "emailAddress": "secondary@example.test"}]}
        with patch.object(self.drive, "get", side_effect=shared_get):
            self.assertEqual(self.run_sync()["uploaded"], 1)
            self.assertEqual(self.run_sync()["unchanged"], 1)
        self.assertEqual(self.drive.uploads, 1)

    def test_only_explicitly_approved_users_can_share_an_owned_backup(self):
        cloud.SETTINGS.write_text(json.dumps({"allowedSharingEmails": ["secondary@example.test"]}))
        owner = {"type": "user", "role": "owner", "emailAddress": cloud.ACCOUNT}
        writer = {"type": "user", "role": "writer", "emailAddress": "secondary@example.test"}
        meta = {"id": "x", "shared": True, "parents": ["folder"],
                "owners": [{"emailAddress": cloud.ACCOUNT}], "permissions": [owner, writer]}
        cloud.private_file(meta, "folder")
        for permission in [{**writer, "emailAddress": "stranger@example.test"},
                           {"type": "anyone", "role": "reader"},
                           {"type": "domain", "role": "reader", "domain": "example.test"},
                           {**writer, "type": "group"}, {**writer, "role": "owner"}]:
            with self.subTest(permission=permission), self.assertRaises(ValueError):
                cloud.private_file({**meta, "permissions": [owner, permission]}, "folder")
        for changes in [{"permissions": []}, {"permissions": [owner]},
                        {"owners": [{"emailAddress": "other-owner@example.test"}]}, {"parents": ["other"]}]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                cloud.private_file({**meta, **changes}, "folder")
        for setting in ["secondary@example.test", [True], ["UPPER@example.test"], ["invalid"]]:
            cloud.SETTINGS.write_text(json.dumps({"allowedSharingEmails": setting}))
            with self.assertRaises(ValueError): cloud.private_file(meta, "folder")

    def test_response_parser_handles_literals_and_refuses_tool_errors(self):
        payload = {"result": {"content": [{"type": "text", "text": "exports={} os=[] ret={'ok': True, 'value': None} stash_id=None t={}"}]}}
        self.assertEqual(cloud.parse_response(payload), {"ok": True, "value": None})
        with self.assertRaises(ValueError): cloud.parse_response({"result": {"isError": True}})

    def test_keep_all_then_lower_limit_prunes_after_unchanged_verification(self):
        self.run_sync()
        local.SCHEDULE.write_text(json.dumps({"keepCopies": None}))
        self.new_copy("20261202T000000Z", "changed")
        self.run_sync()
        self.assertEqual(self.drive.trashed, [])
        local.SCHEDULE.write_text(json.dumps({"keepCopies": 1}))
        self.assertEqual(self.drive.trashed, [])
        uploads = self.drive.uploads
        self.assertEqual(self.run_sync()["unchanged"], 1)
        self.assertEqual(self.drive.uploads, uploads)
        self.assertEqual(self.drive.trashed, ["copy_1"])

    def test_slug_is_lowercase_and_collisions_are_disambiguated_by_source_hash(self):
        self.assertEqual(cloud.slug("My Project / State.DB"), "my_project_state_db")

    def test_unchanged_cloud_check_keeps_newest_three_without_uploading(self):
        local.SCHEDULE.write_text(json.dumps({"keepCopies": None}))
        self.run_sync()
        for day in range(2, 6):
            self.new_copy(f"2026120{day}T000000Z", str(day))
            self.run_sync()
        local.SCHEDULE.write_text(json.dumps({"keepCopies": 3}))
        self.assertEqual(self.run_sync()["unchanged"], 1)
        self.assertEqual(self.drive.uploads, 5)
        self.assertEqual(self.drive.trashed, ["copy_2", "copy_1"])
        self.assertEqual(len(self.state["sources"][str(self.source)]["copies"]), 3)

    def test_unchanged_check_retries_failed_cleanup_without_another_upload(self):
        local.SCHEDULE.write_text(json.dumps({"keepCopies": None}))
        self.run_sync()
        self.new_copy("20261202T000000Z", "changed")
        self.run_sync()
        local.SCHEDULE.write_text(json.dumps({"keepCopies": 1}))
        with patch.object(self.drive, "trash", side_effect=OSError("offline")):
            self.assertEqual(self.run_sync()["cleanupWarnings"], 1)
        self.assertEqual(self.drive.trashed, [])
        self.assertEqual(self.run_sync()["cleanupWarnings"], 0)
        self.assertEqual(self.drive.trashed, ["copy_1"])
        self.assertEqual(self.drive.uploads, 2)

    def test_unknown_upload_outcome_is_reconciled_without_duplicate(self):
        upload = self.drive.upload
        def lost_response(*args):
            upload(*args)
            raise OSError("response lost")
        self.drive.upload = lost_response
        self.assertEqual(self.run_sync()["failed"], 1)
        self.drive.upload = upload
        self.assertEqual(self.run_sync()["unchanged"], 1)
        self.assertEqual(self.drive.uploads, 1)

    def test_native_rolling_backup_keeps_one_cloud_copy(self):
        local.SCHEDULE.write_text(json.dumps({"keepCopies": 5}))
        self.run_sync()
        entry = self.new_copy("20261202T000000Z", "changed")
        rolling = self.root / "current-karma" / "karma.sqlite"
        rolling.parent.mkdir()
        rolling.write_bytes(Path(entry["path"]).read_bytes())
        fixed_entry = {**entry, "path": str(rolling), "size": rolling.stat().st_size}
        with patch.object(cloud, "local_entry", return_value=fixed_entry):
            self.run_sync()
        self.assertEqual(self.drive.trashed, ["copy_1"])

    def test_symlinked_pending_folder_refused(self):
        outside = self.root / "outside"
        outside.mkdir()
        cloud.PENDING.symlink_to(outside, target_is_directory=True)
        self.assertEqual(self.run_sync()["failed"], 1)
        self.assertFalse(list(outside.iterdir()))

    def test_retry_skips_confirmed_unchanged_copies_until_daily_recheck(self):
        self.run_sync()
        self.assertEqual(cloud.retry_inventory(self.inventory, self.state)["databases"], [])
        self.state["sources"][str(self.source)]["status"] = "failed"
        self.assertEqual(len(cloud.retry_inventory(self.inventory, self.state)["databases"]), 1)
        self.run_sync()
        self.new_copy("20261202T000000Z", "changed")
        self.assertEqual(len(cloud.retry_inventory(self.inventory, self.state)["databases"]), 1)

    def test_cloud_copy_remains_recorded_after_local_copy_is_missing(self):
        self.run_sync()
        local.EVIDENCE.write_text('{}')
        evidence = cloud.status(self.inventory, self.state, self.settings)["databases"][self.row["id"]]
        self.assertTrue(evidence["available"])
        self.assertFalse(evidence["matched"])

    def test_modified_remote_copy_is_replaced_before_rotation(self):
        self.run_sync()
        self.drive.files["copy_1"]["sha256Checksum"] = "0" * 64
        self.assertEqual(self.run_sync()["uploaded"], 1)
        self.assertEqual(self.drive.trashed, ["copy_1"])
        self.assertTrue(cloud.status(self.inventory, self.state, self.settings)["databases"][self.row["id"]]["matched"])

    def test_shared_destination_refused_before_uploading_bytes(self):
        self.drive.share_destination = True
        self.assertEqual(self.run_sync()["failed"], 1)
        self.assertEqual(self.drive.uploads, 0)


if __name__ == "__main__":
    unittest.main()
