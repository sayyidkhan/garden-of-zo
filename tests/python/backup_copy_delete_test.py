import io
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import backup_copy_delete as deletion


class CopyDeletionTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        b = deletion.backups
        for name, value in {'BACKUPS': self.root / 'copies', 'LEDGER': self.root / 'ledger',
                            'EVIDENCE': self.root / 'evidence.json', 'HERMES': self.root / 'hermes',
                            'ORIN': self.root / 'orin'}.items():
            self.enterContext(patch.object(b, name, value))
        self.source = self.root / 'live.sqlite'
        with sqlite3.connect(self.source) as db: db.execute('CREATE TABLE records (id INTEGER)')
        self.id = 'database:' + str(self.source)
        self.copies = []
        root, key, filename = b.garden_snapshot_location(self.source)
        for n in [1, 2]:
            entry = b.backup_database(self.source, root / f'2026010{n}T000000Z' / key / filename)
            self.copies.append({'id': 'database:' + entry['path'], 'path': entry['path'], 'bytes': Path(entry['path']).stat().st_size, 'modifiedAt': entry['lastAt']})
        self.row = {'id': self.id, 'name': self.source.name, 'path': str(self.source), 'backupCopies': self.copies}
        self.inventory = {'coverage': {'databases': {'complete': True}}, 'databases': [self.row]}
        self.entries = {str(self.source): entry, 'other-source': {'path': '/unrelated/copy'}}
        b.EVIDENCE.write_text(json.dumps(self.entries))

    def delete(self, copy):
        receipt = deletion.operate(self.inventory, self.id, copy['id'])
        return deletion.operate(self.inventory, self.id, copy['id'], receipt['fingerprint'])

    def test_preview_is_read_only_and_old_copy_deletion_preserves_live_and_latest(self):
        live = self.source.read_bytes()
        evidence = deletion.backups.EVIDENCE.read_bytes()
        preview = deletion.operate(self.inventory, self.id, self.copies[0]['id'])
        self.assertEqual(preview['remainingCopies'], 1)
        self.assertTrue(Path(self.copies[0]['path']).exists())
        self.assertEqual(deletion.backups.EVIDENCE.read_bytes(), evidence)
        self.assertTrue(self.delete(self.copies[0])['deleted'])
        self.assertFalse(Path(self.copies[0]['path']).exists())
        self.assertTrue(Path(self.copies[1]['path']).exists())
        self.assertEqual(self.source.read_bytes(), live)
        self.assertEqual(deletion.backups.EVIDENCE.read_bytes(), evidence)

    def test_deleting_latest_clears_only_its_evidence_and_last_copy_is_explicit(self):
        self.delete(self.copies[1])
        saved = json.loads(deletion.backups.EVIDENCE.read_text())
        self.assertNotIn(str(self.source), saved)
        self.assertIn('other-source', saved)
        self.row['backupCopies'] = [self.copies[0]]
        receipt = deletion.operate(self.inventory, self.id, self.copies[0]['id'])
        self.assertEqual(receipt['remainingCopies'], 0)
        deletion.operate(self.inventory, self.id, self.copies[0]['id'], receipt['fingerprint'])
        self.assertTrue(self.source.is_file())
        self.assertFalse(Path(self.copies[0]['path']).exists())

    def test_changed_copy_or_incomplete_inventory_refuses_deletion(self):
        copy = self.copies[0]
        receipt = deletion.operate(self.inventory, self.id, copy['id'])
        Path(copy['path']).write_bytes(b'changed copy')
        with self.assertRaises(ValueError): deletion.operate(self.inventory, self.id, copy['id'], receipt['fingerprint'])
        self.assertTrue(Path(copy['path']).exists())
        for bad in [{**self.inventory, 'stale': True}, {**self.inventory, 'coverage': {'databases': {'complete': False}}}]:
            with self.assertRaises(ValueError): deletion.operate(bad, self.id, copy['id'])
        with self.assertRaises(ValueError): deletion.operate(self.inventory, self.id, 'database:/arbitrary/file')

    def test_symlinks_live_paths_protected_folders_and_unconfirmed_sources_are_refused(self):
        path = Path(self.copies[0]['path'])
        path.unlink(); path.symlink_to(self.source)
        with self.assertRaises(ValueError): deletion.operate(self.inventory, self.id, self.copies[0]['id'])
        self.row['backupOnly'] = True
        with self.assertRaises(ValueError): deletion.operate(self.inventory, self.id, self.copies[1]['id'])
        del self.row['backupOnly']
        self.inventory['databases'].append({'id': 'other-live', 'path': self.copies[1]['path']})
        with self.assertRaises(ValueError): deletion.operate(self.inventory, self.id, self.copies[1]['id'])
        for folder in ['migration', 'current-projects', 'unknown']:
            protected = self.root / folder / 'live.sqlite'; protected.parent.mkdir(exist_ok=True); protected.write_bytes(b'protected')
            with self.assertRaises(ValueError): deletion.allowed_location(self.source, protected)
            self.assertTrue(protected.exists())

    def native(self):
        source = deletion.backups.HERMES / 'profiles/runa/state.db'
        folder = deletion.backups.HERMES / 'backups/runa/20260101T000000Z'
        folder.mkdir(parents=True)
        path = folder / 'state.db'; path.write_bytes(self.source.read_bytes())
        other = folder / 'projects.db'; other.write_bytes(b'other db')
        manifest = folder / 'SHA256SUMS'
        manifest.write_text(deletion.backups.digest(path) + '  state.db\n' + deletion.backups.digest(other) + '  projects.db\n')
        copy = {'id': 'database:' + str(path), 'path': str(path)}
        row = {'id': 'database:' + str(source), 'name': 'state.db', 'path': str(source), 'backupCopies': [copy]}
        return {'coverage': self.inventory['coverage'], 'databases': [row]}, row, copy, path, manifest, other

    def test_native_shared_checksums_keep_other_database_valid(self):
        data, row, copy, path, manifest, other = self.native()
        preview = deletion.operate(data, row['id'], copy['id'])
        deletion.operate(data, row['id'], copy['id'], preview['fingerprint'])
        self.assertFalse(path.exists())
        self.assertTrue(other.exists())
        self.assertEqual(manifest.read_text(), deletion.backups.digest(other) + '  projects.db\n')

    def test_failed_native_unlink_preserves_copy_and_restores_manifest(self):
        data, row, copy, path, manifest, other = self.native()
        preview = deletion.operate(data, row['id'], copy['id'])
        original = manifest.read_text()
        unlink = Path.unlink
        def deny(target, *args, **kwargs):
            if target == path: raise PermissionError()
            return unlink(target, *args, **kwargs)
        with patch.object(Path, 'unlink', deny), self.assertRaises(PermissionError):
            deletion.operate(data, row['id'], copy['id'], preview['fingerprint'])
        self.assertTrue(path.exists())
        self.assertEqual(manifest.read_text(), original)
        self.assertTrue(other.exists())


if __name__ == '__main__': unittest.main()
