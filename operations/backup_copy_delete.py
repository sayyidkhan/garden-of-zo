"""Delete one confirmed, inventoried backup copy; never a live database."""
import argparse
import fcntl
import hashlib
import json
import os
import tempfile
from pathlib import Path

import database_backups as backups


def allowed_location(source, path):
    if path == source or path.resolve() != path or not path.is_file():
        raise ValueError("This copy is missing or its location changed. Refresh Garden.")
    native = backups.native_backup_root(source)
    if native and path.parent.parent == native and path.name == source.name and backups.snapshot_time(path.parent.name):
        return "native"
    locations = [backups.garden_snapshot_location(source)]
    aliases = {
        Path('/home/workspace/Start/garden-of-zo/zo-order-tracker/zorder-data/zorder.sqlite'): Path('/home/workspace/Data/zorder/zorder.sqlite'),
        Path('/home/workspace/hackathon/itachiscrow/.zo-data/usage.sqlite'): Path('/home/workspace/Github/itachiscrow/.zo-data/usage.sqlite')
    }
    if source in aliases:
        locations.append(backups.garden_snapshot_location(aliases[source]))
    for root, key, filename in locations:
        if path.parent.parent.parent == root and path.parent.name == key and path.name == filename and backups.snapshot_time(path.parent.parent.name):
            return "garden"
    raise ValueError("This copy is protected or managed outside Garden's supported backup folders.")


def select_copy(inventory, database_id, copy_id):
    if inventory.get('stale') or not inventory.get('coverage', {}).get('databases', {}).get('complete'):
        raise ValueError('Refresh Garden before deleting a backup copy.')
    rows = [r for r in inventory['databases'] if r.get('id') == database_id and not r.get('backupOnly')]
    if len(rows) != 1:
        raise ValueError('Choose a confirmed source database from Garden.')
    row = rows[0]
    copies = [c for c in row.get('backupCopies', []) if c.get('id') == copy_id]
    if len(copies) != 1 or copy_id != 'database:' + copies[0].get('path', ''):
        raise ValueError('This copy is no longer recorded for the selected database. Refresh Garden.')
    source, path = Path(row['path']), Path(copies[0]['path'])
    if database_id != 'database:' + str(source) or not source.is_absolute() or not path.is_absolute():
        raise ValueError('Choose a database and backup copy from Garden.')
    kind = allowed_location(source, path)
    if any(r.get('path') == str(path) and not r.get('backupOnly') for r in inventory['databases']):
        raise ValueError('Live databases cannot be deleted here.')
    return row, copies[0], source, path, kind


def fingerprint(path, kind):
    before = path.stat()
    checksum = backups.digest(path)
    after = path.stat()
    identity = lambda stat: (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
    if identity(before) != identity(after) or path.resolve() != path:
        raise ValueError('This copy changed. Open the confirmation again.')
    manifest_hash = ''
    if kind == 'native':
        manifest = path.parent / 'checksums.json'
        if not manifest.exists():
            manifest = path.parent / 'SHA256SUMS'
        if manifest.resolve() != manifest or not manifest.is_file():
            raise ValueError('The checksum manifest needs review before this copy can be deleted.')
        manifest_hash = backups.digest(manifest)
    return hashlib.sha256(json.dumps([str(path), identity(after), checksum, manifest_hash]).encode()).hexdigest()


def operate(inventory, database_id, copy_id, expected=None):
    row, copy, source, path, kind = select_copy(inventory, database_id, copy_id)
    receipt = fingerprint(path, kind)
    if expected is None:
        return {'fingerprint': receipt, 'databaseId': database_id, 'copyId': copy_id,
                'sourceName': row['name'], 'path': str(path), 'bytes': path.stat().st_size,
                'modifiedAt': path.stat().st_mtime, 'remainingCopies': len(row['backupCopies']) - 1}
    if receipt != expected:
        raise ValueError('This copy changed since confirmation. Open it again.')
    entries = json.loads(backups.EVIDENCE.read_text()) if backups.EVIDENCE.exists() else {}
    if not isinstance(entries, dict):
        raise ValueError('Garden backup evidence needs review before deletion.')
    updated = {key: entry for key, entry in entries.items() if not isinstance(entry, dict) or entry.get('path') != str(path)}
    temporary = None
    manifest_change = None
    try:
        if updated != entries:
            with tempfile.NamedTemporaryFile(mode='w', dir=backups.EVIDENCE.parent, prefix='.copy-delete-', suffix='.local.json', delete=False) as stream:
                temporary = Path(stream.name)
                stream.write(json.dumps(updated, indent=2) + '\n')
        # Revalidate just before mutation, under the same lock as backup creation.
        allowed_location(source, path)
        if fingerprint(path, kind) != expected:
            raise ValueError('This copy changed since confirmation. Open it again.')
        if kind == 'native':
            manifest_change = backups.remove_manifest_entry(path)
        try:
            path.unlink()
        except Exception:
            if manifest_change:
                backups.atomic_manifest(*manifest_change)
            raise
        warning = None
        if temporary:
            try:
                temporary.replace(backups.EVIDENCE)
            except OSError:
                # Discovery independently verifies file presence. Stale metadata
                # cannot make the removed copy appear verified.
                warning = 'Copy deleted. Garden could not update its saved evidence; refresh inventory and check backup-folder permissions.'
        return {'deleted': True, 'databaseId': database_id, 'copyId': copy_id, **({'warning': warning} if warning else {})}
    finally:
        if temporary and temporary.exists():
            temporary.unlink()


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument('--inventory', required=True, type=Path)
    parser.add_argument('--database', required=True)
    parser.add_argument('--copy', required=True)
    parser.add_argument('--fingerprint')
    args = parser.parse_args()
    data = json.loads(args.inventory.read_text())
    try:
        if args.fingerprint:
            with backups.EVIDENCE.with_suffix('.lock').open('a') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                result = operate(data, args.database, args.copy, args.fingerprint)
        else:
            result = operate(data, args.database, args.copy)
        print(json.dumps(result))
    except json.JSONDecodeError:
        print(json.dumps({'error': 'Backup metadata could not be read. The copy was kept; check its checksum manifest and Garden backup evidence.'}))
        raise SystemExit(1)
    except ValueError as error:
        print(json.dumps({'error': str(error)}))
        raise SystemExit(1)
    except OSError:
        print(json.dumps({'error': 'Copy could not be deleted. Another backup may be running, or the backup folder is not writable. Refresh and try again.'}))
        raise SystemExit(1)


if __name__ == '__main__':
    main()
