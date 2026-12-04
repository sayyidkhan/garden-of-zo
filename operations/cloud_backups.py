"""Secondary Drive copies of verified local snapshots. Never opens a live database."""
import argparse
import ast
import fcntl
import hashlib
import json
import os
import re
import shutil
import tempfile
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

import database_backups as local

SETTINGS = Path(__file__).with_name("backup-cloud-settings.local.json")
STATE = Path(__file__).with_name("backup-cloud.local.json")
PENDING = Path("/home/workspace/Data/garden_cloud_backups/pending")
MIME = "application/vnd.google-apps.folder"


class CopyMismatch(ValueError):
    pass


def read_json(path, default):
    try:
        if path.is_symlink() or path.stat().st_size > 8_000_000:
            raise ValueError("Invalid private metadata")
        return json.loads(path.read_text())
    except FileNotFoundError:
        return default


def configured_account():
    try:
        value = read_json(SETTINGS, {}).get("account")
        return value if isinstance(value, str) and re.fullmatch(r"[^\s@]+@[^\s@]+", value) and value == value.lower() else None
    except (OSError, ValueError, AttributeError):
        return None


ACCOUNT = configured_account()


def save_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix=".cloud-", suffix=".local.json", dir=path.parent)
    try:
        with os.fdopen(fd, "w") as stream:
            json.dump(value, stream)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def parse_response(payload):
    if payload.get("error") or payload.get("result", {}).get("isError"):
        raise ValueError("Drive operation failed")
    content = payload.get("result", {}).get("content", [])
    text = "\n".join(item.get("text", "") for item in content if item.get("type") == "text")
    # Zo's application actions return Python literals, not executable code.
    match = re.search(r"(?:^| )ret=(.*?) stash_id=", text, re.S)
    if match:
        value = ast.literal_eval(match.group(1))
    else:
        value = json.loads(text)
    if not isinstance(value, dict) or value.get("error"):
        raise ValueError("Invalid Drive response")
    return value


class Drive:
    def __init__(self, token=None):
        if not ACCOUNT:
            raise ValueError("Garden's Drive backup account is not configured")
        self.folders = {}
        self.token = token or os.environ.get("ZO_CLIENT_IDENTITY_TOKEN")
        if not self.token:
            raise ValueError("Garden's Drive connection is unavailable")

    def call(self, action, props):
        data = json.dumps({"jsonrpc": "2.0", "id": "garden-cloud", "method": "tools/call",
                           "params": {"name": "use_app_google_drive", "arguments": {
                               "tool_name": "google_drive-" + action, "configured_props": props, "email": ACCOUNT}}}).encode()
        request = urllib.request.Request("https://api.zo.computer/mcp", data=data, headers={
            "Authorization": self.token if self.token.lower().startswith("bearer ") else "Bearer " + self.token,
            "Content-Type": "application/json", "Accept": "application/json, text/event-stream"})
        # Never follow a redirect carrying the host credential.
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *args, **kwargs):
                return None
        with urllib.request.build_opener(NoRedirect).open(request, timeout=240) as response:
            raw = response.read(2_000_001).decode()
            if len(raw) > 2_000_000:
                raise ValueError("Drive response too large")
            if "text/event-stream" in response.headers.get("Content-Type", ""):
                payloads = [json.loads(line[6:]) for line in raw.splitlines() if line.startswith("data: ")]
                payload = next(item for item in payloads if item.get("id") == "garden-cloud")
            else:
                payload = json.loads(raw)
        return parse_response(payload)

    def identity(self):
        if self.call("get-user-details", {}).get("user", {}).get("emailAddress", "").lower() != ACCOUNT:
            raise ValueError("Wrong Drive account")

    def get(self, file_id):
        return self.call("get-file", {"fileId": file_id, "fields":
            "id,name,mimeType,size,parents,trashed,owners(emailAddress),permissions(type,role,emailAddress),sha256Checksum,md5Checksum,appProperties,shared"})

    def search(self, query):
        files, page = [], None
        for _ in range(100):
            props = {"query": query, "maxResults": 100, "includeItemsFromAllDrives": False}
            if page:
                props["pageToken"] = page
            result = self.call("search-files", props)
            if result.get("incompleteSearch") or not isinstance(result.get("files"), list):
                raise ValueError("Incomplete Drive inventory")
            files.extend(result["files"])
            if result.get("isComplete") is True:
                return files
            next_page = result.get("nextPageToken")
            if not next_page or next_page == page:
                raise ValueError("Incomplete Drive inventory")
            page = next_page
        raise ValueError("Too many Drive copies")

    def folder(self, parent, name):
        if (parent, name) in self.folders:
            return self.folders[parent, name]
        cache_key = (parent, name)
        if parent == "root":
            parent = self.get("root")["id"]
        if not re.fullmatch(r"[a-z0-9_]+", name) or not re.fullmatch(r"[a-zA-Z0-9_-]+", parent):
            raise ValueError("Invalid backup folder")
        matches = self.search(f"name = '{name}' and mimeType = '{MIME}' and '{parent}' in parents and trashed = false")
        if len(matches) > 1:
            raise ValueError("Ambiguous backup folder")
        item = matches[0] if matches else self.call("create-folder", {"name": name, "parentId": parent, "createIfUnique": True})
        file_id = item.get("id")
        meta = self.get(file_id)
        private_file(meta, parent)
        if meta.get("mimeType") != MIME:
            raise ValueError("Invalid backup folder")
        self.folders[cache_key] = file_id
        return file_id

    def upload(self, path, folder, name, source_hash, sha):
        with tempfile.TemporaryDirectory(prefix="garden_cloud_") as tmp:
            target = Path(tmp) / name
            shutil.copyfile(path, target)
            target.chmod(0o600)
            result = self.call("upload-file", {"parentId": folder, "filePath": str(target), "name": name,
                "mimeType": "application/vnd.sqlite3", "uploadType": "resumable",
                "metadata": {"appProperties": {"garden_source": source_hash, "garden_sha256": sha}}})
        return result["id"]

    def trash(self, file_id):
        self.call("trash-file", {"fileId": file_id})


def private_file(meta, parent):
    allowed = read_json(SETTINGS, {}).get("allowedSharingEmails", [])
    if (not isinstance(allowed, list) or len(allowed) > 10 or
            any(not isinstance(email, str) or not re.fullmatch(r"[^\s@]+@[^\s@]+", email) or email != email.lower() for email in allowed)):
        raise ValueError("Invalid approved backup sharing settings")
    allowed = set(allowed)
    owners = meta.get("owners", [])
    permissions = meta.get("permissions", [])
    def approved(permission):
        if not isinstance(permission, dict) or permission.get("type") != "user":
            return False
        email = permission.get("emailAddress", "").lower()
        role = permission.get("role")
        return (role == "owner" and email == ACCOUNT) or (role in ("reader", "commenter", "writer") and email in allowed)
    shared = meta.get("shared")
    if (not ACCOUNT or not meta.get("id") or meta.get("trashed") or type(shared) is not bool or
            parent not in meta.get("parents", []) or
            not owners or any(item.get("emailAddress", "").lower() != ACCOUNT for item in owners) or
            not isinstance(permissions, list) or any(not approved(item) for item in permissions) or
            (shared and not any(item.get("role") != "owner" for item in permissions))):
        raise ValueError("Backup destination must be owned by the expected account and limited to approved users")


def slug(value):
    return re.sub(r"[^a-z0-9]+", "_", str(value).lower()).strip("_")[:64] or "database"


def md5_file(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "md5").hexdigest()


def eligible(row):
    return (row.get("id") == "database:" + str(row.get("path")) and not row.get("backupOnly") and
            not row.get("backupExcluded") and row.get("engine") == "SQLite" and
            row.get("category") in ("application", "agent runtime"))


def local_entry(row, entries):
    source = Path(row["path"])
    if source.resolve() != source or not any(source.is_relative_to(root) for root in local.SOURCE_ROOTS):
        return None
    # Native sources always use their current canonical checksum manifests.
    entry = local.native_backup(source) if local.native_backup_root(source) else local.verified_evidence(source, entries)
    if not entry:
        return None
    path = Path(entry["path"])
    if path == source or path.resolve() != path or not path.is_file():
        return None
    return {**entry, "sha256": local.digest(path), "size": path.stat().st_size}


def verify_copy(drive, file_id, folder, source_hash, sha, size, md5):
    meta = drive.get(file_id)
    private_file(meta, folder)
    props = meta.get("appProperties", {})
    if props.get("garden_source") != source_hash or props.get("garden_sha256") != sha or int(meta.get("size", -1)) != size:
        raise CopyMismatch("Drive copy metadata does not match")
    if meta.get("sha256Checksum"):
        if meta["sha256Checksum"] != sha:
            raise CopyMismatch("Drive copy checksum does not match")
    elif not md5 or meta.get("md5Checksum") != md5:
        raise CopyMismatch("Drive copy checksum is unavailable or does not match")
    return meta


def stage(entry, source_hash):
    folder = PENDING / source_hash
    if PENDING.resolve() != PENDING or folder.resolve() != folder:
        raise ValueError("Symlinked pending backup folder")
    folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    PENDING.chmod(0o700)
    folder.chmod(0o700)
    path = folder / (entry["sha256"] + ".sqlite")
    if not path.exists():
        fd, tmp = tempfile.mkstemp(dir=folder)
        try:
            with os.fdopen(fd, "wb") as output, Path(entry["path"]).open("rb") as input_file:
                shutil.copyfileobj(input_file, output)
            if local.digest(Path(tmp)) != entry["sha256"]:
                raise ValueError("Local snapshot changed during staging")
            os.replace(tmp, path)
        finally:
            Path(tmp).unlink(missing_ok=True)
    if path.resolve() != path or local.digest(path) != entry["sha256"]:
        raise ValueError("Invalid pending copy")
    return path


def sync(inventory, drive, settings, state):
    if not settings.get("enabled"):
        return {"uploaded": 0, "unchanged": 0, "failed": 0, "disabled": True}
    if not ACCOUNT or settings.get("account") != ACCOUNT or inventory.get("stale") or not inventory.get("coverage", {}).get("databases", {}).get("complete") or inventory.get("coverage", {}).get("backupOwnersComplete") is False:
        raise ValueError("Cloud backup configuration or inventory is unavailable")
    drive.identity()
    root = drive.folder("root", "garden_of_zo")
    base = drive.folder(root, "database_backups")
    entries = read_json(local.EVIDENCE, {})
    excluded = local.excluded_databases()
    limit = local.read_copy_limit()
    report = {"uploaded": 0, "unchanged": 0, "failed": 0, "cleanupWarnings": 0}
    state.setdefault("sources", {})
    state.update(account=ACCOUNT, folderId=base)
    for row in inventory["databases"]:
        if not eligible(row) or row["id"] in excluded:
            continue
        source = row["path"]
        record = state["sources"].setdefault(source, {})
        phase = "local_verification"
        try:
            entry = local_entry(row, entries)
            if not entry:
                continue
            source_hash = hashlib.sha256(source.encode()).hexdigest()
            phase = "destination"
            project = slug(str(row.get("owner") or "system").split(":")[-1])
            project_folder = drive.folder(base, project)
            folder = drive.folder(project_folder, slug(Path(source).name) + "_" + source_hash[:8])
            sha = entry["sha256"]
            # Reconcile the complete managed folder, including a prior upload whose response was lost.
            files = drive.search(f"'{folder}' in parents and trashed = false")
            managed = []
            current = None
            staged = None
            md5 = None
            for item in sorted(files, key=lambda item: item.get("name", ""), reverse=True):
                meta = drive.get(item["id"])
                props = meta.get("appProperties", {})
                if props.get("garden_source") != source_hash:
                    continue
                private_file(meta, folder)
                managed.append(meta)
                if current is None and props.get("garden_sha256") == sha:
                    if not meta.get("sha256Checksum") and staged is None:
                        staged = stage(entry, source_hash)
                    md5 = md5_file(staged) if staged else None
                    try:
                        current = verify_copy(drive, meta["id"], folder, source_hash, sha, entry["size"], md5)
                    except CopyMismatch:
                        continue  # A changed remote file is replaced only after a new upload is verified.
            newly_uploaded = current is None
            if newly_uploaded:
                phase = "staging"
                staged = staged or stage(entry, source_hash)
                name = datetime.fromtimestamp(entry["lastAt"], timezone.utc).strftime("%Y_%m_%d_%H%M%S_%f_utc.sqlite")
                phase = "upload"
                private_file(drive.get(folder), project_folder)
                file_id = drive.upload(staged, folder, name, source_hash, sha)
                md5 = md5_file(staged)
                phase = "remote_verification"
                current = verify_copy(drive, file_id, folder, source_hash, sha, entry["size"], md5)
                report["uploaded"] += 1
            else:
                report["unchanged"] += 1
            record.update(sha256=sha, fileId=current["id"], folderId=folder, lastAt=entry["lastAt"],
                          verifiedAt=time.time(), status="verified", error=None, failureStage=None, failureType=None)
            record["copies"] = [{"id": item["id"], "name": item.get("name", ""), "bytes": int(item.get("size", 0))}
                                for item in managed if item["id"] != current["id"]]
            record["copies"].append({"id": current["id"], "name": current.get("name", ""), "bytes": entry["size"]})
            save_json(STATE, state)  # Durable evidence before retention or clearing pending files.
            # Match native rolling copy rules even if the shared limit is higher.
            effective_limit = 1 if Path(entry["path"]).parent.name in ("current-karma", "current-projects") else limit
            if effective_limit is not None:
                older = sorted([item for item in managed if item["id"] != current["id"]], key=lambda item: item.get("name", ""), reverse=True)
                for item in older[effective_limit - 1:]:
                    try:
                        verify_copy(drive, current["id"], folder, source_hash, sha, entry["size"], md5)
                        old = drive.get(item["id"])
                        private_file(old, folder)
                        if old.get("appProperties", {}).get("garden_source") != source_hash:
                            raise ValueError("Unmanaged copy")
                        drive.trash(item["id"])
                        record["copies"] = [copy for copy in record["copies"] if copy["id"] != item["id"]]
                        save_json(STATE, state)
                    except Exception:
                        report["cleanupWarnings"] += 1
            # Only release this staged copy after its cloud replacement is verified.
            pending_folder = PENDING / source_hash
            if pending_folder.exists() and pending_folder.resolve() == pending_folder:
                for pending in pending_folder.glob("*.sqlite"):
                    if re.fullmatch(r"[a-f0-9]{64}\.sqlite", pending.name) and pending.resolve() == pending:
                        pending.unlink(missing_ok=True)
        except Exception as error:
            record.update(status="failed", error="Drive copy could not be verified. Garden will retry; local copies were kept.",
                          failureStage=phase, failureType=type(error).__name__)
            report["failed"] += 1
        save_json(STATE, state)
    state["lastRun"] = {**report, "at": time.time()}
    save_json(STATE, state)
    return report


def status(inventory, state, settings):
    entries = read_json(local.EVIDENCE, {})
    output = {}
    for row in inventory.get("databases", []):
        record = state.get("sources", {}).get(row.get("path"), {})
        entry = local_entry(row, entries) if eligible({**row, "backupExcluded": False}) else None
        available = bool(record.get("copies") and record.get("status") == "verified" and time.time() - record.get("verifiedAt", 0) < 26 * 3600)
        matched = bool(entry and record.get("sha256") == entry["sha256"] and available)
        output[row["id"]] = {"matched": matched, "available": available, "status": "verified" if matched else record.get("status", "pending"),
                             "verifiedAt": record.get("verifiedAt"), "copies": record.get("copies", []), "error": record.get("error")}
    return {"enabled": bool(settings.get("enabled")), "account": ACCOUNT, "folderId": state.get("folderId"),
            "lastRun": state.get("lastRun"), "databases": output}


def retry_inventory(inventory, state):
    entries = read_json(local.EVIDENCE, {})
    rows = []
    for row in inventory.get("databases", []):
        if not eligible(row):
            continue
        entry = local_entry(row, entries)
        record = state.get("sources", {}).get(row["path"], {})
        if entry and (record.get("sha256") != entry["sha256"] or record.get("status") != "verified" or
                      time.time() - record.get("verifiedAt", 0) >= 24 * 3600):
            rows.append(row)
    return {**inventory, "databases": rows}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--inventory", type=Path, required=True)
    parser.add_argument("--status", action="store_true")
    parser.add_argument("--retry", action="store_true")
    args = parser.parse_args()
    inventory = read_json(args.inventory, {})
    settings = read_json(SETTINGS, {})
    if args.status:
        print(json.dumps(status(inventory, read_json(STATE, {}), settings)))
        return
    with STATE.with_suffix(".lock").open("a") as lock:
        os.chmod(lock.name, 0o600)
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        # Coordinate with local snapshot/deletion helpers and freeze rolling snapshots during staging.
        with local.EVIDENCE.with_suffix(".lock").open("a") as local_lock:
            fcntl.flock(local_lock, fcntl.LOCK_EX)
            state = read_json(STATE, {})
            if args.retry:
                inventory = retry_inventory(inventory, state)
            if not inventory.get("databases"):
                print(json.dumps({"uploaded": 0, "unchanged": 0, "failed": 0}))
                return
            print(json.dumps(sync(inventory, Drive(), settings, state)))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # Clear stale success claims when the whole connection fails, without exposing upstream errors.
        try:
            if "--status" not in os.sys.argv:
                input_path = Path(os.sys.argv[os.sys.argv.index("--inventory") + 1])
                inventory = read_json(input_path, {})
                with STATE.with_suffix(".lock").open("a") as lock:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    state = read_json(STATE, {})
                    for row in inventory.get("databases", []):
                        if eligible(row):
                            state.setdefault("sources", {}).setdefault(row["path"], {}).update(status="failed", error="Drive connection unavailable. Garden will retry.")
                    save_json(STATE, state)
        except Exception:
            pass
        print(json.dumps({"error": "Google Drive backup is unavailable. Local backups remain available; Garden will retry."}))
        raise SystemExit(1)
