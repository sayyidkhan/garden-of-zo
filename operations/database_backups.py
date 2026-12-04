import argparse
import fcntl
import hashlib
import json
import os
import re
import sqlite3
import tempfile
import time
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

EVIDENCE = Path(__file__).with_name("backups.local.json")
PREFERENCES = Path(__file__).with_name("backup-preferences.local.json")
SCHEDULE = Path(__file__).with_name("backup-schedule.local.json")
BACKUPS = Path("/home/workspace/Data/database-backups")
LEDGER = Path("/home/workspace/Start/pal/pal-projects/stakefolio/stakefolio-ledger")
HERMES = Path("/root/.hermes")
ORIN = Path("/home/workspace/Start/pal/pal-agent-orin")
SOURCE_ROOTS = (Path("/home/workspace"), HERMES)
VERIFICATION = "SHA-256 checked; isolated SQLite restore integrity and table counts checked; database only, not attachments or credentials"
NATIVE_VERIFICATION = "SHA-256 checked against app backup manifest; restore not tested by Garden; database only, not attachments or credentials"


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def read_copy_limit():
    if not SCHEDULE.exists():
        return None
    text = SCHEDULE.read_text()
    if len(text) > 262144:
        raise ValueError("Invalid backup limit")
    value = json.loads(text).get("keepCopies")
    if value is not None and (type(value) is not int or not 1 <= value <= 1000):
        raise ValueError("Invalid backup limit")
    return value


def snapshot_time(name):
    if not re.fullmatch(r"20\d{6}T\d{6}(?:\.\d{6})?Z", name):
        return None
    try:
        return datetime.strptime(name, "%Y%m%dT%H%M%S.%fZ" if "." in name else "%Y%m%dT%H%M%SZ")
    except ValueError:
        return None


def remove_manifest_entry(path):
    """Keep shared native manifests accurate for the databases still saved."""
    manifest = path.parent / "checksums.json"
    if manifest.exists():
        if manifest.resolve() != manifest:
            raise ValueError("Symlinked checksum manifest")
        original = manifest.read_text()
        metadata = json.loads(original)
        if not isinstance(metadata, dict) or not isinstance(metadata.get(path.name), str) or not re.fullmatch(r"[a-fA-F0-9]{64}", metadata[path.name]):
            raise ValueError("Unconfirmed native backup")
        del metadata[path.name]
        content = json.dumps(metadata, indent=2) + "\n"
    else:
        manifest = path.parent / "SHA256SUMS"
        if manifest.resolve() != manifest:
            raise ValueError("Symlinked checksum manifest")
        original = manifest.read_text()
        lines = original.splitlines()
        matches = [line for line in lines if len(parts := line.split()) == 2 and parts[1].lstrip("*") == path.name]
        if len(matches) != 1 or not re.fullmatch(r"[a-fA-F0-9]{64}", matches[0].split()[0]):
            raise ValueError("Unconfirmed native backup")
        content = "\n".join(line for line in lines if line != matches[0]) + "\n"
    atomic_manifest(manifest, content)
    return manifest, original


def atomic_manifest(manifest, content):
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", dir=manifest.parent, prefix=".retention-", delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(content)
        temporary.replace(manifest)
    finally:
        if temporary and temporary.exists():
            temporary.unlink()


def prune_copies(source, entry, limit):
    """Keep this source's verified copy and its newest dated predecessors."""
    if limit is None:
        return 0
    if type(limit) is not int or not 1 <= limit <= 1000:
        raise ValueError("Invalid backup limit")
    newest = Path(entry["path"])
    if newest.resolve() != newest or not newest.is_file() or digest(newest) != entry["sha256"]:
        raise ValueError("New backup is not verified")
    native_root = native_backup_root(source)
    if native_root:
        # These canonical procedures already maintain one rolling copy. Their
        # migration/rollback material and historical archives stay untouched.
        if newest.parent.name in ("current-karma", "current-projects"):
            expected = native_root / ("current-karma" if source.name == "karma.sqlite" else "current-projects") / source.name
            if newest != expected:
                raise ValueError("Unexpected rolling backup")
            return 0
        if newest.parent.parent != native_root or newest.name != source.name:
            raise ValueError("Unexpected native backup")
        locations = [(native_root, None, source.name)]
        stamp = newest.parent.name
    else:
        root, key, filename = garden_snapshot_location(source)
        if newest.parent.parent.parent != root or newest.parent.name != key or newest.name != filename:
            raise ValueError("Unexpected Garden backup")
        locations = [(root, key, filename)]
        former_sources = {
            Path("/home/workspace/Start/garden-of-zo/zo-order-tracker/zorder-data/zorder.sqlite"): Path("/home/workspace/Data/zorder/zorder.sqlite"),
            Path("/home/workspace/hackathon/itachiscrow/.zo-data/usage.sqlite"): Path("/home/workspace/Github/itachiscrow/.zo-data/usage.sqlite")
        }
        if source in former_sources:
            locations.append(garden_snapshot_location(former_sources[source]))
        stamp = newest.parent.parent.name
    saved_at = snapshot_time(stamp)
    if saved_at is None:
        raise ValueError("Unexpected backup date")
    candidates = []
    for root, key, filename in locations:
        folders = list(root.iterdir()) if root.exists() else []
        if len(folders) > 10000:
            raise ValueError("Too many backup folders to prune safely")
        for folder in folders:
            date = snapshot_time(folder.name)
            if date is None or date > saved_at:
                continue
            path = folder / key / filename if key else folder / filename
            if path == newest or path.resolve() != path or not path.is_file():
                continue
            if key is None and not ((folder / "checksums.json").is_file() or (folder / "SHA256SUMS").is_file()):
                continue
            candidates.append((date, str(path), path))
    candidates.sort(reverse=True)
    removed = 0
    for _, _, path in candidates[limit - 1:]:
        # Recheck the replacement before each deletion. A failed or changed
        # replacement must never cost an older recovery copy.
        if newest.resolve() != newest or digest(newest) != entry["sha256"]:
            raise ValueError("Replacement backup changed; cleanup stopped")
        if path.resolve() != path:
            continue
        manifest_change = remove_manifest_entry(path) if native_root else None
        try:
            path.unlink()
        except Exception:
            if manifest_change:
                atomic_manifest(*manifest_change)
            raise
        removed += 1
        if not native_root:
            try:
                path.parent.rmdir()
                path.parent.parent.rmdir()
            except OSError:
                pass
    return removed


def garden_snapshot_location(source):
    root = LEDGER / "backups/garden-databases" if source.is_relative_to(LEDGER) else BACKUPS
    key = hashlib.sha256(str(source).encode()).hexdigest()[:16]
    return root, key, source.name


def readonly(path):
    return sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=5)


def counts(connection):
    names = [r[0] for r in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")]
    return {name: connection.execute('SELECT COUNT(*) FROM "' + name.replace('"', '""') + '"').fetchone()[0]
            for name in names}


def backup_database(source, destination, prior=None):
    if source.is_symlink() or not source.is_file():
        raise ValueError("Source must be an existing regular database")
    if destination.exists():
        raise ValueError("Refusing to overwrite a snapshot")
    destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    deadline = time.monotonic() + 60
    def progress(*args):
        if time.monotonic() > deadline:
            raise TimeoutError("Database backup timed out")
    with tempfile.TemporaryDirectory(prefix="verify-", dir=destination.parent) as temporary:
        staged = Path(temporary) / "snapshot.pending"
        with closing(readonly(source)) as src, closing(sqlite3.connect(staged)) as dst:
            src.backup(dst, pages=256, progress=progress)
            if dst.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                raise ValueError("Snapshot integrity check failed")
            expected = counts(dst)
        checksum = digest(staged)
        if prior and checksum == prior["sha256"]:
            return {**prior, "checkedAt": time.time()}
        staged.chmod(0o600)
        restored = Path(temporary) / "restore.pending"
        with closing(readonly(staged)) as src, closing(sqlite3.connect(restored)) as dst:
            src.backup(dst, pages=256, progress=progress)
            if dst.execute("PRAGMA integrity_check").fetchall() != [("ok",)] or counts(dst) != expected:
                raise ValueError("Restore verification failed")
        os.link(staged, destination)
    return {"path": str(destination), "lastAt": time.time(), "sha256": checksum,
            "verification": VERIFICATION}


def native_backup_root(source):
    for profile in ("orin", "runa"):
        sources = [HERMES / "profiles" / profile / name for name in ("state.db", "projects.db")]
        if profile == "orin":
            sources.append(ORIN / "workspace/karma.sqlite")
        if source in sources:
            return HERMES / "backups" / profile
    return None


def native_backup(source):
    root = native_backup_root(source)
    if root is None or not root.is_dir():
        return None
    folders = sorted(root.glob("20*T*Z"), reverse=True)
    if source == ORIN / "workspace/karma.sqlite":
        folders = [root / "current-karma"]
    elif source == HERMES / "profiles/orin/projects.db":
        folders = [root / "current-projects", *folders]
    for folder in folders:
        path = folder / source.name
        try:
            if path.is_symlink() or not path.resolve().is_relative_to(root.resolve()):
                continue
            manifest = folder / "checksums.json"
            checked = None
            if manifest.is_file():
                metadata = json.loads(manifest.read_text())
                expected = metadata[source.name]
                checked = metadata.get("checkedAt")
            else:
                lines = (folder / "SHA256SUMS").read_text().splitlines()
                matches = [parts[0] for line in lines if len(parts := line.split()) == 2
                           and parts[1].lstrip("*") == source.name]
                if len(matches) != 1:
                    continue
                expected = matches[0]
            if digest(path) != expected:
                continue
            evidence = {"path": str(path), "lastAt": path.stat().st_mtime, "sha256": expected,
                        "verification": NATIVE_VERIFICATION}
            if folder.name in ("current-karma", "current-projects") and type(checked) in (int, float) and evidence["lastAt"] <= checked <= time.time() + 60:
                evidence["checkedAt"] = checked
            return evidence
        except (OSError, KeyError, TypeError, ValueError):
            continue
    return None


def verified_evidence(source, entries):
    entry = entries.get(str(source))
    if not isinstance(entry, dict):
        return None
    try:
        path = Path(entry["path"])
        verification = entry.get("verification")
        if verification == NATIVE_VERIFICATION:
            native_root = native_backup_root(source)
            if native_root is None or path.name != source.name:
                return None
            approved = (native_root.resolve(),)
        elif verification == VERIFICATION:
            approved = (BACKUPS.resolve(), (LEDGER / "backups").resolve())
        else:
            return None
        if path.is_symlink() or not any(path.resolve().is_relative_to(root) for root in approved):
            return None
        age = time.time() - entry["lastAt"]
        if age < -60 or digest(path) != entry["sha256"]:
            return None
        evidence = {"status": "snapshot found", "lastAt": entry["lastAt"],
                    "path": str(path), "verification": verification}
        checked = entry.get("checkedAt")
        if verification == VERIFICATION and isinstance(checked, (float, int)) and entry["lastAt"] <= checked <= time.time() + 60:
            evidence["checkedAt"] = checked
        return evidence
    except (OSError, KeyError, TypeError, ValueError):
        return None


def main():
    parser = argparse.ArgumentParser(description="Verify database backups and enforce the configured sliding copy limit after successful checks.")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--inventory", type=Path, help="Private Garden inventory JSON")
    mode.add_argument("--retain-native", type=Path, help="Apply the limit after a fixed native backup procedure succeeds")
    parser.add_argument("--since", type=float, default=0)
    parser.add_argument("--dry-run", action="store_true", help="Report decisions without creating backups or changing evidence")
    parser.add_argument("--refresh-existing", action="store_true", help="Explicitly create fresh Garden snapshots; verified app-managed backups are still reused")
    parser.add_argument("--scheduled", action="store_true", help="Check all selected sources and reuse restore-tested snapshots with matching content")
    args = parser.parse_args()
    os.umask(0o077)
    if args.retain_native:
        if native_backup_root(args.retain_native) is None or args.since <= 0:
            raise ValueError("Unsupported native backup")
        entry = native_backup(args.retain_native)
        if not entry or max(entry["lastAt"], entry.get("checkedAt", 0)) < args.since - 1 or entry["lastAt"] > time.time() + 60:
            raise ValueError("No newly verified native backup")
        print(json.dumps({"prunedCopies": prune_copies(args.retain_native, entry, read_copy_limit())}))
        return
    if args.dry_run:
        run(args)
    else:
        with EVIDENCE.with_suffix(".lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            run(args)


def excluded_databases():
    if not PREFERENCES.exists():
        return set()
    text = PREFERENCES.read_text()
    if len(text) > 262144:
        raise ValueError("Invalid backup preferences")
    data = json.loads(text)
    if not isinstance(data, dict):
        raise ValueError("Invalid backup preferences")
    def valid_ids(ids):
        return isinstance(ids, list) and len(ids) <= 2000 and all(
            isinstance(key, str) and key.startswith("database:") and len(key) <= 4096 for key in ids)
    excluded, included = data.get("excluded"), data.get("included", [])
    if not valid_ids(excluded) or not valid_ids(included) or set(excluded).intersection(included):
        raise ValueError("Invalid backup preferences")
    return set(excluded)


def run(args):
    snapshot = json.loads(args.inventory.read_text())
    if not snapshot.get("coverage", {}).get("databases", {}).get("complete") or snapshot.get("stale"):
        raise ValueError("A complete fresh inventory is required")
    if snapshot.get("coverage", {}).get("backupOwnersComplete") is False:
        raise ValueError("Backup owner reports are unavailable")
    exclusions = excluded_databases()
    copy_limit = read_copy_limit()
    entries = json.loads(EVIDENCE.read_text()) if EVIDENCE.exists() else {}
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S.%fZ")
    scheduled = getattr(args, "scheduled", False)
    failures = []
    skipped = []
    planned = []
    completed = 0
    verified_copies = []
    for row in snapshot["databases"]:
        if row.get("backupExcluded") or row.get("id", "database:" + row["path"]) in exclusions:
            skipped.append({"source": row["path"], "reason": "excluded by owner"})
            continue
        if row["category"] not in ("application", "agent runtime") or row["engine"] != "SQLite":
            continue
        source = Path(row["path"])
        if "pnpm-store" in source.parts:
            continue
        if not any(source.is_relative_to(root) for root in SOURCE_ROOTS):
            raise ValueError("Source is outside approved inventory roots")
        native = native_backup(source)
        existing = verified_evidence(source, entries)
        if native:
            if not existing:
                entries[str(source)] = native
            skipped.append({"source": str(source), "reason": "app-managed backup", "path": native["path"]})
            continue
        if native_backup_root(source) is not None:
            failures.append({"source": str(source), "error": "App manages this database backup; use its backup procedure and check verification"})
            continue
        if row.get("nativeBackupOwner"):
            skipped.append({"source": str(source), "reason": "app-managed backup"})
            continue
        if existing and (not (args.refresh_existing or scheduled) or existing["verification"] == NATIVE_VERIFICATION):
            skipped.append({"source": str(source), "reason": "verified existing backup", "path": existing["path"]})
            continue
        if not (args.refresh_existing or scheduled) and (row.get("backupCopies") or row.get("backup", {}).get("path")):
            failures.append({"source": str(source), "error": "Existing backup needs verification; no extra copy created"})
            continue
        root, key, filename = garden_snapshot_location(source)
        destination = root / stamp / key / filename
        if args.dry_run:
            planned.append(str(source))
            continue
        try:
            prior = entries[str(source)] if scheduled and existing else None
            entry = backup_database(source, destination, prior) if prior else backup_database(source, destination)
            if scheduled:
                entry.setdefault("checkedAt", entry["lastAt"])
            entries[str(source)] = entry
            if prior and entry["path"] == prior["path"]:
                destination.parent.rmdir()
                verified_copies.append((source, entry))
                skipped.append({"source": str(source), "reason": "verified unchanged backup"})
                continue
            completed += 1
            verified_copies.append((source, entry))
        except Exception as error:
            failures.append({"source": str(source), "error": type(error).__name__})
    if not args.dry_run:
        if scheduled:
            for root in (BACKUPS, LEDGER / "backups/garden-databases"):
                try:
                    (root / stamp).rmdir()
                except OSError:
                    pass
        temporary = EVIDENCE.with_suffix(".tmp")
        temporary.write_text(json.dumps(entries, indent=2) + "\n")
        temporary.chmod(0o600)
        temporary.replace(EVIDENCE)
    result = {"verifiedDatabases": completed, "skipped": skipped, "planned": planned,
              "failures": failures, "dryRun": args.dry_run, "offHost": False}
    if copy_limit is not None and not args.dry_run:
        result.update(prunedCopies=0, retentionWarnings=[])
        for source, entry in verified_copies:
            try:
                result["prunedCopies"] += prune_copies(source, entry, copy_limit)
            except Exception:
                result["retentionWarnings"].append({"source": str(source), "error": "Backup verified, but older copies could not be removed. Check the backup folder permissions and verification evidence."})
    print(json.dumps(result))
    if failures:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
