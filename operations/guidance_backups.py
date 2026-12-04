"""Private, allowlisted workspace-guidance ZIP backups."""
import argparse
import fcntl
import hashlib
import json
import os
import re
import shutil
import stat
import tempfile
import time
import zipfile
from datetime import datetime, timezone
from pathlib import Path

from cloud_backups import Drive, md5_file, private_file, read_json, save_json

ROOT = Path('/home/workspace')
STORE = ROOT / 'Data/workspace_guidance_backups'
SOURCE = 'workspace_guidance_v1'
ZIP_NAME = re.compile(r'workspace-guidance-\d{8}T\d{6}Z-[a-f0-9]{12}\.zip')
KEEP = 30


def sources(root):
    found = [root / 'AGENTS.md']
    for rel in ['agent-runtime', 'Reports/workspace-history']:
        base = root / rel
        if base.is_symlink() or not base.is_dir():
            raise ValueError('Guidance source is unavailable')
        for folder, dirs, files in os.walk(base, followlinks=False):
            if Path(folder).is_symlink():
                raise ValueError('Symlinked guidance is not supported')
            for name in dirs:
                if (Path(folder) / name).is_symlink():
                    raise ValueError('Symlinked guidance is not supported')
            dirs[:] = [d for d in dirs if not d.startswith('.')]
            for name in files:
                p = Path(folder) / name
                if p.is_symlink():
                    raise ValueError('Symlinked guidance is not supported')
                if name.endswith('.md') and not name.startswith('.'):
                    if rel.endswith('workspace-history') and not re.fullmatch(r'(README|\d{4}-\d{2}-\d{2})\.md', name):
                        continue
                    found.append(p)
    if len(found) > 2000:
        raise ValueError('Guidance exceeds backup limits')
    result = {}
    total = 0
    for p in sorted(found):
        for parent in p.relative_to(root).parents:
            if (root / parent).is_symlink():
                raise ValueError('Symlinked guidance is not supported')
        if root.resolve() not in p.resolve().parents or p.is_symlink():
            raise ValueError('Guidance source is outside the workspace')
        fd = os.open(p, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd, 'rb') as stream:
            before = os.fstat(stream.fileno())
            if not stat.S_ISREG(before.st_mode) or before.st_size > 2_000_000:
                raise ValueError('Guidance exceeds backup limits')
            data = stream.read(2_000_001)
            after = os.fstat(stream.fileno())
        if (before.st_ino, before.st_mtime_ns, before.st_size) != (after.st_ino, after.st_mtime_ns, after.st_size):
            raise ValueError('Guidance changed during backup; retry')
        data.decode('utf-8')
        total += len(data)
        if total > 20_000_000:
            raise ValueError('Guidance exceeds backup limits')
        result[p.relative_to(root).as_posix()] = data
    return result


def digest(data):
    return hashlib.sha256(data).hexdigest()


def copy_path(store, entry):
    name = entry.get('name', '')
    if not isinstance(name, str) or not ZIP_NAME.fullmatch(name):
        raise ValueError('Invalid guidance archive record')
    return store / name


def verify(path, expected=None):
    if path.is_symlink() or not ZIP_NAME.fullmatch(path.name) or path.stat().st_size > 25_000_000:
        raise ValueError('Invalid guidance archive')
    with zipfile.ZipFile(path) as archive, tempfile.TemporaryDirectory(prefix='guidance-restore-') as tmp:
        names = archive.namelist()
        if len(names) > 2001 or len(names) != len(set(names)) or sum(i.file_size for i in archive.infolist()) > 25_000_000:
            raise ValueError('Invalid guidance archive')
        manifest = json.loads(archive.read('MANIFEST.json'))
        files = manifest['files']
        if set(names) != set(files) | {'MANIFEST.json'} or archive.testzip():
            raise ValueError('Invalid guidance archive')
        for name, sha in files.items():
            parts = Path(name).parts
            if '..' in parts or Path(name).is_absolute() or not (name == 'AGENTS.md' or name.startswith(('agent-runtime/', 'Reports/workspace-history/'))) or not name.endswith('.md'):
                raise ValueError('Invalid archive entry')
            data = archive.read(name)
            target = Path(tmp) / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            if digest(target.read_bytes()) != sha:
                raise ValueError('Guidance restore verification failed')
        content = digest(json.dumps(files, sort_keys=True).encode())
        if content != manifest['contentHash'] or (expected and content != expected):
            raise ValueError('Guidance archive checksum mismatch')
    return manifest


def archive_copy(root, store, state, now):
    data = sources(root)
    files = {name: digest(value) for name, value in data.items()}
    content = digest(json.dumps(files, sort_keys=True).encode())
    previous = state.get('copies', [])
    latest = previous[0] if previous else None
    if latest and latest.get('contentHash') == content:
        path = copy_path(store, latest)
        verify(path, content)
        if digest(path.read_bytes()) != latest['sha256']:
            raise ValueError('Guidance archive checksum mismatch')
        return latest, False
    name = 'workspace-guidance-' + datetime.fromtimestamp(now, timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '-' + content[:12] + '.zip'
    fd, temp = tempfile.mkstemp(prefix='.guidance-', dir=store)
    os.close(fd)
    try:
        with zipfile.ZipFile(temp, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
            for key, value in data.items():
                archive.writestr(key, value)
            archive.writestr('MANIFEST.json', json.dumps({'files': files, 'contentHash': content}, sort_keys=True))
        if sources(root) != data:
            raise ValueError('Guidance changed during backup; retry')
        path = store / name
        if path.exists():
            raise ValueError('Archive name is already in use')
        os.replace(temp, path)
        path.chmod(0o600)
        try:
            verify(path, content)
        except Exception:
            path.unlink()
            raise
        entry = {'name': name, 'savedAt': now, 'contentHash': content, 'sha256': digest(path.read_bytes()), 'bytes': path.stat().st_size, 'files': len(data)}
        state['copies'] = [entry] + previous
        return entry, True
    finally:
        Path(temp).unlink(missing_ok=True)


def sync_drive(store, entry, state, drive, now):
    drive.identity()
    base = drive.folder('root', 'garden_of_zo')
    category = drive.folder(base, 'file_backups')
    folder = drive.folder(category, 'workspace_guidance')
    state['folderId'] = folder
    remote = drive.search(f"'{folder}' in parents and trashed = false and appProperties has {{ key='garden_source' and value='{SOURCE}' }} and appProperties has {{ key='garden_sha256' and value='{entry['sha256']}' }}")
    # Search results may contain only id/name/mimeType. Read complete metadata
    # before matching; otherwise an unchanged ZIP could be uploaded again.
    complete = [drive.get(item['id']) for item in remote]
    matches = [f for f in complete if f.get('appProperties', {}).get('garden_source') == SOURCE and f.get('appProperties', {}).get('garden_sha256') == entry['sha256']]
    if len(matches) > 1:
        raise ValueError('Ambiguous guidance backup')
    if matches:
        file_id = matches[0]['id']
    else:
        with tempfile.TemporaryDirectory(prefix='garden_guidance_') as tmp:
            target = Path(tmp) / entry['name']
            shutil.copyfile(copy_path(store, entry), target)
            target.chmod(0o600)
            item = drive.call('upload-file', {'parentId': folder, 'filePath': str(target), 'name': entry['name'], 'mimeType': 'application/zip', 'uploadType': 'resumable', 'metadata': {'appProperties': {'garden_source': SOURCE, 'garden_sha256': entry['sha256']}}})
            file_id = item['id']
    meta = drive.get(file_id)
    private_file(meta, folder)
    props = meta.get('appProperties', {})
    if meta.get('mimeType') != 'application/zip' or int(meta.get('size', -1)) != entry['bytes'] or props.get('garden_source') != SOURCE or props.get('garden_sha256') != entry['sha256']:
        raise ValueError('Drive archive metadata mismatch')
    if meta.get('sha256Checksum'):
        good = meta['sha256Checksum'] == entry['sha256']
    else:
        good = meta.get('md5Checksum') == md5_file(copy_path(store, entry))
    if not good:
        raise ValueError('Drive archive checksum mismatch')
    entry.update(cloudId=file_id, cloudVerifiedAt=now)
    state['cloudCheckedAt'] = now


def backup_record(store, entry, now):
    files = []
    local_ok = False
    try:
        path = copy_path(store, entry)
        manifest = verify(path, entry['contentHash'])
        local_ok = digest(path.read_bytes()) == entry['sha256']
        if local_ok:
            with zipfile.ZipFile(path) as archive:
                files = [{'path': name, 'bytes': archive.getinfo(name).file_size}
                         for name in sorted(manifest['files'])]
    except Exception:
        local_ok = False
        files = []
    checked = entry.get('cloudVerifiedAt')
    checked = checked if type(checked) in (int, float) and 0 < checked <= now + 60 else None
    cloud_ok = local_ok and entry.get('cloudId') and checked and now - checked < 26 * 3600
    return {'name': entry.get('name'), 'savedAt': entry.get('savedAt'), 'bytes': entry.get('bytes', 0),
            'files': entry.get('files', 0), 'items': files,
            'localStatus': 'Verified' if local_ok else 'Not verified',
            'cloudStatus': 'Verified' if cloud_ok else 'Previously verified' if local_ok and entry.get('cloudId') and checked else 'Not recently checked' if entry.get('cloudId') else 'No copy recorded',
            'cloudVerifiedAt': checked,
            'cloudId': entry.get('cloudId') if cloud_ok else None}


def row(store=STORE, now=None):
    now = now or time.time()
    value = read_json(store / 'state.json', {})
    copies = value.get('copies', [])
    latest = copies[0] if copies else {}
    checked = value.get('checkedAt')
    local_ok = False
    manifest = {}
    try:
        if latest:
            path = copy_path(store, latest)
            manifest = verify(path, latest['contentHash'])
            local_ok = digest(path.read_bytes()) == latest['sha256']
    except Exception:
        pass
    cloud_ok = local_ok and latest.get('cloudId') and now - latest.get('cloudVerifiedAt', 0) < 26 * 3600
    status = 'Saved to Drive' if cloud_ok else 'Saved locally' if local_ok else 'No verified backup'
    if value.get('error') or (checked and now - checked > 26 * 3600):
        status = 'Needs attention'
    return {'id': 'file-backup:workspace-guidance', 'name': 'Workspace guidance backup', 'status': status,
            'checkedAt': checked, 'savedAt': latest.get('savedAt') if local_ok else None,
            'copies': len(copies), 'keepCopies': KEEP, 'files': latest.get('files', 0), 'bytes': latest.get('bytes', 0),
            'archiveName': latest.get('name') if local_ok else None,
            'fileNames': sorted(manifest.get('files', {})) if local_ok else [],
            'records': [backup_record(store, entry, now) for entry in copies[:1000]],
            'cloudVerifiedAt': latest.get('cloudVerifiedAt') if cloud_ok else None,
            'schedule': 'Daily at 04:45 SGT · save only changes',
            'includes': ['AGENTS.md', 'agent-runtime/*.md', 'Reports/workspace-history/*.md'],
            'lastResult': value.get('lastResult', 'Not checked yet'), 'error': value.get('error'),
            'cloudId': latest.get('cloudId') if cloud_ok else None, 'folderId': value.get('folderId'),
            'cloudCopies': sum(bool(c.get('cloudId')) for c in copies)}


def run(root=ROOT, store=STORE, drive=None, now=None, due=False):
    now = now or time.time()
    store.mkdir(parents=True, exist_ok=True, mode=0o700)
    if store.is_symlink():
        raise ValueError('Invalid guidance storage')
    store.chmod(0o700)
    with (store / 'worker.lock').open('a') as lock:
        os.chmod(lock.name, 0o600)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return row(store, now)
        state = read_json(store / 'state.json', {})
        singapore = now + 8 * 3600
        slot = int((singapore - (4 * 3600 + 45 * 60)) // 86400)
        if due and state.get('slot') == slot and not (state.get('error') and now - state.get('attemptAt', 0) >= 600):
            return row(store, now)
        state['attemptAt'] = now
        state['slot'] = slot
        try:
            entry, changed = archive_copy(root, store, state, now)
            state.update(checkedAt=now, lastResult='New ZIP saved' if changed else 'Checked — no changes')
            # Persist retry evidence before network work, including a worker timeout/restart.
            state['error'] = 'Google Drive verification is pending. Your verified local ZIP is kept.'
            save_json(store / 'state.json', state)
            try:
                sync_drive(store, entry, state, drive or Drive(), now)
                state.pop('error', None)
                save_json(store / 'state.json', state)
            except Exception:
                state['error'] = 'Google Drive copy needs a retry. Your verified local ZIP is kept.'
            if not state.get('error'):
                try:
                    for old in list(state.get('copies', [])[KEEP:]):
                        path = copy_path(store, old)
                        if path.exists():
                            verify(path, old['contentHash'])
                            if digest(path.read_bytes()) != old['sha256']:
                                raise ValueError('Retention checksum mismatch')
                        if old.get('cloudId'):
                            meta = (drive or Drive()).get(old['cloudId'])
                            private_file(meta, state['folderId'])
                            props = meta.get('appProperties', {})
                            if props.get('garden_source') != SOURCE or props.get('garden_sha256') != old['sha256']:
                                raise ValueError('Unconfirmed retention record')
                            (drive or Drive()).trash(old['cloudId'])
                        path.unlink(missing_ok=True)
                        state['copies'].remove(old)
                        save_json(store / 'state.json', state)
                except Exception:
                    state['error'] = 'Latest ZIP is saved. Removing older copies needs a retry.'
        except Exception:
            state['error'] = 'Workspace guidance backup needs attention. Existing copies were kept; check the source files and retry.'
        save_json(store / 'state.json', state)
        return row(store, now)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--status', action='store_true')
    parser.add_argument('--due', action='store_true')
    args = parser.parse_args()
    try:
        print(json.dumps(row() if args.status else run(due=args.due)))
    except Exception:
        print(json.dumps({'error': 'Workspace guidance backup is unavailable. Existing copies were kept.'}))
