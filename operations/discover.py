import configparser
import glob
import json
import os
import re
import socket
import sqlite3
import subprocess
import time
import xmlrpc.client
from pathlib import Path
from urllib.parse import quote

from workflow_evidence import workflow_evidence
from database_backups import EVIDENCE, ORIN, garden_snapshot_location, native_backup, native_backup_root, verified_evidence

ROOT = Path("/home/workspace")
SUPERVISOR = Path("/etc/zo/supervisord-user.conf")
SKIP = {"Trash", ".Trash", ".git", "node_modules", ".venv", "venv", "__pycache__", ".cache", "cache", "caches", ".npm", ".bun"}
SCAN_ROOTS = [ROOT, Path("/root/.openclaw"), Path("/root/.hermes"), Path("/root/.codex"), Path("/home/.z")]
MOVED_GARDEN_SOURCES = {
    ROOT / "Start/garden-of-zo/zo-order-tracker/zorder-data/zorder.sqlite": ROOT / "Data/zorder/zorder.sqlite",
    ROOT / "hackathon/itachiscrow/.zo-data/usage.sqlite": ROOT / "Github/itachiscrow/.zo-data/usage.sqlite",
}
issues = []


def read_json(path, default):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return default


def service_repository(workdir):
    if not workdir:
        return None
    try:
        directory = Path(workdir).resolve()
        if not directory.is_relative_to(ROOT) or directory == ROOT:
            return None
        def git(*args):
            return subprocess.run(
                ["git", "-C", str(directory), *args],
                capture_output=True, text=True, timeout=2,
                env={"PATH": os.defpath, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null"},
                check=True,
            ).stdout.strip()
        project = Path(git("rev-parse", "--show-toplevel")).resolve()
        if project == ROOT or not project.is_relative_to(ROOT):
            return None
        remote = git("config", "--local", "--get", "remote.origin.url")
        match = re.fullmatch(r"(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)([\w.-]+)/([\w.-]+?)(?:\.git)?/?", remote)
        if not match:
            return None
        name = match[1] + "/" + match[2]
        return {"name": name, "url": "https://github.com/" + name}
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def service_code_changes(workdir):
    result = {"codeLocalAt": None, "codeGitAt": None}
    if not workdir:
        return result
    try:
        directory = Path(workdir).resolve()
        if directory == ROOT or not directory.is_relative_to(ROOT):
            return result
        def git(*args):
            return subprocess.run(
                ["git", "-C", str(directory), *args], capture_output=True,
                timeout=2, check=True,
                env={"PATH": os.defpath, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null"},
            ).stdout
        project = Path(os.fsdecode(git("rev-parse", "--show-toplevel")).strip()).resolve()
        if project == ROOT or not project.is_relative_to(ROOT):
            return result
        directory = project
        try:
            stamp = git("log", "-1", "--format=%ct").strip()
            if stamp.isdigit() and int(stamp) > 0:
                result["codeGitAt"] = int(stamp)
        except subprocess.SubprocessError:
            pass
        names = git("ls-files", "-z", "--cached", "--others", "--exclude-standard").split(b"\0")
        if len(names) > 50000:
            return result
        excluded = SKIP | {"_scratch", "_tmp", "_debug", "dist", "build", "outputs", "logs", "backups", ".next", ".wrangler", ".data", ".zo-data", "data", "var", ".pytest_cache", ".mypy_cache", ".ruff_cache"}
        latest = None
        deadline = time.monotonic() + 1
        for raw in names:
            if time.monotonic() > deadline:
                return result
            if not raw:
                continue
            relative = Path(os.fsdecode(raw))
            if relative.is_absolute() or ".." in relative.parts or set(relative.parts) & excluded:
                continue
            path = project / relative
            if path.is_symlink() or not path.resolve().is_relative_to(project):
                continue
            if path.suffix.lower() in {".db", ".sqlite", ".sqlite3", ".duckdb", ".db-wal", ".db-shm", ".sqlite-wal", ".sqlite-shm", ".log", ".zip", ".pyc"} or ".local." in path.name or path.name.startswith(".env"):
                continue
            try:
                if path.is_file():
                    stamp = path.stat().st_mtime
                    latest = max(latest or 0, stamp)
            except FileNotFoundError:
                continue
        result["codeLocalAt"] = latest
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    return result


def service_inventory():
    config = configparser.ConfigParser(interpolation=None)
    if not config.read(SUPERVISOR):
        raise RuntimeError("Supervisor configuration unavailable")
    live = {}
    try:
        address = config["inet_http_server"]["port"]
        username = config["inet_http_server"].get("username", "")
        password = config["inet_http_server"].get("password", "")
        auth = f"{quote(username, safe='')}:{quote(password, safe='')}@" if username else ""
        socket.setdefaulttimeout(4)
        proxy = xmlrpc.client.ServerProxy(f"http://{auth}{address}/RPC2")
        live = {row["name"]: row for row in proxy.supervisor.getAllProcessInfo()}
    except Exception:
        issues.append("Supervisor process status unavailable; service state is unknown.")
    metadata = {s["name"]: s for s in read_json("/__substrate/runtime_config.json", {}).get("services", [])}
    services = []
    code_changes = {}
    for section in config.sections():
        if not section.startswith("program:"):
            continue
        name = section.removeprefix("program:")
        if name.startswith("frpc-"):
            continue
        setting = config[section]
        state = live.get(name, {})
        meta = metadata.get(name, {})
        ports = set()
        for key, value in meta.get("env_vars", {}).items():
            if (key == "PORT" or key.endswith("_PORT")) and str(value).isdigit():
                ports.add(int(value))
        command = setting.get("command", "")
        for value in re.findall(r"(?:--port[= ]|--http=127\.0\.0\.1:|http\.server\s+)(\d+)", command):
            ports.add(int(value))
        if meta.get("port"):
            ports.add(int(meta["port"]))
        workdir = setting.get("directory", meta.get("workdir", ""))
        if workdir not in code_changes:
            code_changes[workdir] = service_code_changes(workdir)
        services.append({
            "id": "service:" + name, "name": name,
            "workdir": setting.get("directory", meta.get("workdir", "")),
            "repository": service_repository(setting.get("directory", meta.get("workdir", ""))),
            "status": state.get("statename", "UNKNOWN").lower(),
            "pid": state.get("pid") or None,
            "startedAt": state.get("start") or None,
            **code_changes[workdir],
            "enabled": setting.getboolean("autostart", fallback=True),
            "ports": sorted(p for p in ports if p > 0),
            "source": str(SUPERVISOR),
        })
    return services


def database_inventory(services):
    databases = []
    seen = set()
    deadline = time.monotonic() + 18
    errors = []
    complete = True
    def onerror(error):
        errors.append(str(error.filename))
    for root in SCAN_ROOTS:
        if not root.exists():
            continue
        for directory, dirs, files in os.walk(root, followlinks=False, onerror=onerror):
            dirs[:] = [d for d in dirs if d not in SKIP and not os.path.islink(os.path.join(directory, d))]
            if time.monotonic() > deadline:
                complete = False
                break
            for name in files:
                if not name.endswith((".db", ".sqlite", ".sqlite3", ".duckdb")):
                    continue
                path = Path(directory) / name
                if path.parts[-6:] == (".wrangler", "state", "v3", "d1", "miniflare-D1DatabaseObject", "metadata.sqlite"):
                    continue
                try:
                    if path.is_symlink():
                        continue
                    real = str(path.resolve())
                    if real in seen:
                        continue
                    seen.add(real)
                    with path.open("rb") as file:
                        magic = file.read(16)
                    engine = "SQLite" if magic == b"SQLite format 3\x00" else "DuckDB" if magic[8:12] == b"DUCK" else None
                    if not engine:
                        continue
                    stat = path.stat()
                    parts = set(path.parts)
                    category = "application"
                    if any("backup" in p or "archive" in p for p in parts):
                        category = "backup"
                    elif parts & {"_tmp", "_scratch", "_debug", "tests", "test", ".wrangler", "worktree", "pnpm-store"}:
                        category = "development"
                    elif real.startswith("/root/.codex/") or real.startswith("/home/.z/"):
                        category = "host runtime"
                    elif real.startswith(("/root/.openclaw/", "/root/.hermes/")):
                        category = "agent runtime"
                    owners = [s for s in services if s["workdir"]
                              and os.path.realpath(s["workdir"]) not in {"/", "/root", "/home", str(ROOT)}
                              and real.startswith(os.path.realpath(s["workdir"]).rstrip("/") + "/")]
                    owner = max(owners, key=lambda s: len(s["workdir"])) if owners else None
                    ledger_owner = next((s for s in owners if s["name"] == "stakefolio-ledger-data"
                                         and real.startswith(os.path.realpath(s["workdir"]).rstrip("/") + "/stakefolio-ledger/")), None)
                    if ledger_owner:
                        owner = ledger_owner
                    wal = Path(str(path) + "-wal")
                    wal_bytes = wal.stat().st_size if wal.exists() else 0
                    databases.append({
                        "id": "database:" + real, "name": name, "path": real,
                        "engine": engine, "category": category, "bytes": stat.st_size,
                        "walBytes": wal_bytes, "modifiedAt": stat.st_mtime,
                        "owner": owner["id"] if owner else None,
                        "ownershipEvidence": "service working directory" if owner else "unmapped",
                        "backup": {"status": "unknown", "lastAt": None},
                    })
                except OSError:
                    errors.append(str(path))
        if not complete:
            break
    if not complete:
        issues.append("Database scan reached its time limit; inventory is partial.")
    if errors:
        issues.append(f"Database scan could not read {len(errors)} paths.")
    evidence = read_json(EVIDENCE, {})
    if not isinstance(evidence, dict):
        evidence = {}
    backup_sources = {}
    garden_sources = {}
    for db in databases:
        if db["category"] == "backup":
            continue
        if db["path"] in ["/root/.hermes/profiles/runa/state.db", "/root/.hermes/profiles/runa/projects.db"]:
            candidates = sorted(glob.glob("/root/.hermes/backups/runa/20??????T??????Z/" + db["name"]))
            if candidates:
                latest = Path(candidates[-1])
                manifest = latest.parent / "SHA256SUMS"
                if manifest.exists() and db["name"] in manifest.read_text():
                    db["backup"] = {"status": "snapshot found", "lastAt": latest.stat().st_mtime,
                                    "path": str(latest), "verification": "checksum manifest present; restore not tested by oversight"}
        source = Path(db["path"])
        garden_sources.setdefault(garden_snapshot_location(source), []).append((source, source))
        former_source = MOVED_GARDEN_SOURCES.get(source)
        if former_source is not None:
            garden_sources.setdefault(garden_snapshot_location(former_source), []).append((source, former_source))
        native_root = native_backup_root(source)
        if native_root is not None:
            db["nativeBackupOwner"] = native_root.name.capitalize()
            native = native_backup(source)
            verified = {"status": "snapshot found", **native} if native else None
        else:
            verified = verified_evidence(source, evidence)
        if verified:
            db["backup"] = verified
            backup_sources[verified["path"]] = db["path"]
    for db in databases:
        if db["category"] != "backup":
            continue
        if db["path"] in backup_sources:
            db["backupSource"] = backup_sources[db["path"]]
            continue
        path = Path(db["path"])
        if re.fullmatch(r"20\d{6}T\d{6}(?:\.\d{6})?Z", path.parent.parent.name):
            candidates = garden_sources.get((path.parent.parent.parent, path.parent.name, path.name), [])
            if len(candidates) == 1:
                source, original = candidates[0]
                db["backupSource"] = str(source)
                matched = "source path" if source == original else "former source path"
                db["backupSourceAssociation"] = f"Garden snapshot folder matches {matched}; copy not reverified"
    return databases, {"roots": [str(p) for p in SCAN_ROOTS], "complete": complete and not errors,
                       "excludedDirectories": sorted(SKIP), "unreadablePaths": len(errors)}


def youtube_evidence():
    path = ROOT / "Start/pal/pal-workflow-youtuberesearch/outputs/youtube-research.sqlite"
    try:
        connection = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=1)
        try:
            row = connection.execute("SELECT MAX(created_at), COUNT(*) FROM summaries").fetchone()
            return {"lastAt": row[0], "records": row[1], "status": "saved output" if row[0] else "no saved outputs",
                    "source": str(path), "limitation": "Saved successes only; failed or deleted runs are not recorded here."}
        finally:
            connection.close()
    except (OSError, sqlite3.Error):
        return {"status": "unknown", "lastAt": None}


def main():
    services = service_inventory()
    databases, coverage = database_inventory(services)
    print(json.dumps({"services": services, "databases": databases, "coverage": coverage,
                      "issues": issues, "youtubeEvidence": youtube_evidence(), "workflowEvidence": workflow_evidence()}))


if __name__ == "__main__":
    main()
