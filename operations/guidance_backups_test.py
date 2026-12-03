import json
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

import cloud_backups as cloud
import guidance_backups as backup
from cloud_backups_test import FakeDrive as DatabaseDrive


class FakeDrive(DatabaseDrive):
    def search(self, query):
        # Google's default search projection excludes custom appProperties.
        return [{key: item[key] for key in ('id', 'name', 'mimeType') if key in item}
                for item in super().search(query)]

    def call(self, action, props):
        assert action == 'upload-file'
        key = self.upload(Path(props['filePath']), props['parentId'], props['name'], backup.SOURCE,
                          props['metadata']['appProperties']['garden_sha256'])
        self.files[key]['mimeType'] = props['mimeType']
        return {'id': key}


class GuidanceBackupsTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(cloud, "ACCOUNT", "backup@example.test"))
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.store = self.root / 'backups'
        (self.root / 'agent-runtime').mkdir()
        (self.root / 'Reports/workspace-history').mkdir(parents=True)
        (self.root / 'AGENTS.md').write_text('Workspace instructions')
        (self.root / 'agent-runtime/README.md').write_text('Runtime index')
        (self.root / 'Reports/workspace-history/2026-12-03.md').write_text('Work log')
        self.drive = FakeDrive()
        self.now = 1796274000

    def tearDown(self):
        self.tmp.cleanup()

    def run_backup(self, offset=0, due=False):
        return backup.run(self.root, self.store, self.drive, self.now + offset, due)

    def state(self):
        return json.loads((self.store / 'state.json').read_text())

    def test_zip_restore_allowlist_permissions_and_cloud_checksum(self):
        (self.root / 'agent-runtime/secret.env').write_text('excluded')
        (self.root / 'Reports/workspace-history/unrelated.md').write_text('excluded')
        row = self.run_backup()
        self.assertEqual(row['status'], 'Saved to Drive')
        self.assertEqual(row['files'], 3)
        entry = self.state()['copies'][0]
        manifest = backup.verify(self.store / entry['name'], entry['contentHash'])
        self.assertEqual(set(manifest['files']), {'AGENTS.md', 'agent-runtime/README.md', 'Reports/workspace-history/2026-12-03.md'})
        self.assertEqual((self.store / entry['name']).stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.store.stat().st_mode & 0o777, 0o700)
        self.assertEqual(self.drive.files[row['cloudId']]['sha256Checksum'], entry['sha256'])

    def test_unchanged_check_keeps_saved_time_and_does_not_upload(self):
        first = self.run_backup()
        second = self.run_backup(100)
        self.assertEqual(second['lastResult'], 'Checked — no changes')
        self.assertEqual(first['savedAt'], second['savedAt'])
        self.assertGreater(second['checkedAt'], first['checkedAt'])
        self.assertEqual(self.drive.uploads, 1)
        self.assertEqual(len(list(self.store.glob('*.zip'))), 1)
        self.assertFalse(self.drive.trashed)

    def test_failed_upload_preserves_local_and_previous_cloud_then_retries(self):
        first = self.run_backup()
        original = self.state()['copies'][0]
        (self.root / 'AGENTS.md').write_text('Changed instructions')
        self.drive.fail_upload = True
        failed = self.run_backup(100)
        self.assertEqual(failed['status'], 'Needs attention')
        self.assertEqual(failed['copies'], 2)
        self.assertIsNone(failed['cloudId'])
        self.assertFalse(self.drive.trashed)
        backup.verify(self.store / original['name'])
        self.drive.fail_upload = False
        retried = self.run_backup(200)
        self.assertEqual(retried['status'], 'Saved to Drive')
        self.assertEqual(retried['copies'], 2)
        self.assertNotEqual(first['cloudId'], retried['cloudId'])

    def test_daily_slot_and_failed_check_retry(self):
        first = self.run_backup(due=True)
        (self.root / 'AGENTS.md').write_text('Changed after today’s check')
        skipped = self.run_backup(60, due=True)
        self.assertEqual(first['checkedAt'], skipped['checkedAt'])
        checked = self.run_backup(86400, due=True)
        self.assertEqual(checked['copies'], 2)
        self.drive.fail_upload = True
        (self.root / 'AGENTS.md').write_text('Another change')
        self.run_backup(172800, due=True)
        self.drive.fail_upload = False
        self.assertEqual(self.run_backup(172850, due=True)['status'], 'Needs attention')
        self.assertEqual(self.run_backup(173401, due=True)['status'], 'Saved to Drive')

    def test_retention_waits_for_verified_drive_replacement(self):
        with patch.object(backup, 'KEEP', 2):
            self.run_backup()
            for index in range(1, 3):
                (self.root / 'AGENTS.md').write_text(str(index))
                self.drive.fail_upload = index == 2
                result = self.run_backup(index * 100)
            self.assertEqual(result['copies'], 3)
            self.assertFalse(self.drive.trashed)
            self.drive.fail_upload = False
            result = self.run_backup(400)
            self.assertEqual(result['copies'], 2)
            self.assertEqual(self.drive.trashed, ['copy_1'])
            self.assertEqual(len(list(self.store.glob('*.zip'))), 2)

    def test_retention_foreign_cloud_record_is_preserved(self):
        with patch.object(backup, 'KEEP', 1):
            self.run_backup()
            self.drive.files['copy_1']['appProperties']['garden_source'] = 'different_backup'
            (self.root / 'AGENTS.md').write_text('New version')
            row = self.run_backup(100)
            self.assertIn('Removing older copies', row['error'])
            self.assertEqual(row['copies'], 2)
            self.assertFalse(self.drive.trashed)

    def test_bad_cloud_checksum_does_not_claim_saved_to_drive(self):
        self.drive.bad_checksum = True
        row = self.run_backup()
        self.assertEqual(row['status'], 'Needs attention')
        self.assertIsNone(row['cloudId'])
        self.assertEqual(row['copies'], 1)

    def test_missing_source_symlink_and_corrupt_archive_preserve_previous(self):
        self.run_backup()
        source = self.root / 'agent-runtime/README.md'
        source.unlink()
        source.symlink_to(self.root / 'AGENTS.md')
        row = self.run_backup(100)
        self.assertEqual(row['status'], 'Needs attention')
        self.assertEqual(self.drive.uploads, 1)
        source.unlink()
        source.write_text('Runtime index')
        path = self.store / self.state()['copies'][0]['name']
        path.write_bytes(b'corrupt archive')
        row = self.run_backup(200)
        self.assertEqual(row['status'], 'Needs attention')
        self.assertIsNone(row['savedAt'])
        self.assertIsNone(row['cloudId'])
        self.assertEqual(self.drive.uploads, 1)

    def test_stale_cloud_evidence_cannot_show_verified_drive_link(self):
        self.run_backup()
        row = backup.row(self.store, self.now + 27 * 3600)
        self.assertEqual(row['status'], 'Needs attention')
        self.assertIsNone(row['cloudId'])

    def test_untrusted_archive_names_and_traversal_are_rejected(self):
        with self.assertRaises(ValueError):
            backup.copy_path(self.store, {'name': '../outside.zip'})
        path = self.root / 'workspace-guidance-20261203T000000Z-abcdef012345.zip'
        with zipfile.ZipFile(path, 'w') as archive:
            files = {'agent-runtime/../../escape.md': backup.digest(b'bad')}
            archive.writestr('agent-runtime/../../escape.md', b'bad')
            archive.writestr('MANIFEST.json', json.dumps({'files': files, 'contentHash': backup.digest(json.dumps(files, sort_keys=True).encode())}))
        with self.assertRaises(ValueError):
            backup.verify(path)
        self.assertFalse((self.root / 'escape.md').exists())


if __name__ == '__main__':
    unittest.main()
