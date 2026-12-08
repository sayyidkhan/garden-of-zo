"""Read bounded run metadata without exposing job inputs, outputs or report payloads."""
import itertools
import json
import re
import sqlite3
import time
from datetime import datetime
from pathlib import Path

ROOT = Path("/home/workspace")


def timestamp(value):
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return parsed.isoformat() if parsed.tzinfo and parsed.timestamp() > 0 else None
    except ValueError:
        return None


def metadata(path):
    if path.resolve() != path or not path.is_file() or path.stat().st_size > 2_000_000:
        raise ValueError("Invalid run metadata")
    with path.open() as stream:
        text = stream.read(2_000_001)
    if len(text) > 2_000_000:
        raise ValueError("Run metadata is too large")
    value = json.loads(text)
    if not isinstance(value, dict):
        raise ValueError("Invalid run metadata")
    return value


def recorded(path, status, date, limitation):
    return {"status": status, "lastAt": date, "source": str(path), "limitation": limitation}


def instagram(root):
    folder = root / "Start/pal/pal-workflow-socialmediawhisperer/.runtime/jobs"
    paths = list(itertools.islice(folder.glob("*.json"), 501))
    if not paths:
        return {"status": "No job reports", "lastAt": None, "limitation": "No saved Instagram job reports were found."}
    if len(paths) > 500:
        raise ValueError("Job history exceeds the scan limit")
    states = {"succeeded": "Succeeded", "failed": "Failed", "interrupted": "Interrupted",
              "running": "Recorded as running", "queued": "Recorded as queued", "awaiting_input": "Awaiting input"}
    latest = None
    for path in paths:
        job = metadata(path)
        date = timestamp(job.get("updated_at"))
        if not date or job.get("state") not in states:
            raise ValueError("Incomplete job metadata")
        entry = recorded(path, states[job["state"]], date,
                         "Latest saved job update; includes manual runs. Live execution is not checked.")
        if latest is None or datetime.fromisoformat(date) > datetime.fromisoformat(latest["lastAt"]):
            latest = entry
    return latest


def cleanup(root):
    folder = root / "Start/garden-of-zo/zo-usage/backend/data/codex-retention"
    paths = list(itertools.islice(folder.glob("????-??-??.json"), 401))
    if not paths or len(paths) > 400:
        raise ValueError("Cleanup reports are unavailable")
    path = max(paths)
    report = metadata(path)
    date = timestamp(report.get("time_sgt"))
    if not date or report.get("mode") != "apply":
        raise ValueError("No completed cleanup report")
    return recorded(path, "Completed", date, "Latest completed cleanup report; includes manual runs.")


def openzo(root):
    path = root / "Start/garden-of-zo/openzo/.state/last-check.json"
    report = metadata(path)
    date = timestamp(report.get("checked_at"))
    if not date or report.get("status") not in ("ok", "unavailable"):
        raise ValueError("Invalid monitor report")
    return recorded(path, "Check completed" if report["status"] == "ok" else "Source unavailable", date,
                    "Latest saved website check; includes manual checks.")


def bastion(root):
    path = root / "Start/pal/pal-agent-bastion/var/bastion.db"
    if path.resolve() != path:
        raise ValueError("Invalid health-check store")
    deadline = time.monotonic() + 1
    connection = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=0.5)
    try:
        connection.execute("PRAGMA query_only=ON")
        connection.execute("PRAGMA trusted_schema=OFF")
        connection.set_progress_handler(lambda: int(time.monotonic() > deadline), 1000)
        date = timestamp(connection.execute("SELECT MAX(checked_at) FROM heartbeats").fetchone()[0])
        if not date:
            raise ValueError("No recorded health checks")
        return recorded(path, "Health check recorded", date,
                        "Latest Doctor heartbeat; this does not establish that the scheduled Doctor/Cleric task completed.")
    finally:
        connection.close()


def guidance_review(root):
    folder = root / "Reports/workspace-history"
    paths = list(itertools.islice(folder.glob("????-??-01.md"), 121))
    if len(paths) > 120:
        raise ValueError("Review history exceeds the scan limit")
    for path in sorted(paths, reverse=True):
        if path.resolve() != path or path.stat().st_size > 2_000_000:
            raise ValueError("Invalid review history")
        with path.open() as stream:
            text = stream.read(2_000_001)
        match = re.search(r"^## (\d{2}:\d{2}) SGT [—|–-] Monthly Workspace Guidance Review\b", text, re.M | re.I)
        if match:
            date = timestamp(path.stem + "T" + match[1] + ":00+08:00")
            if not date:
                raise ValueError("Invalid review date")
            return recorded(path, "Review recorded", date,
                            "Dated workspace review log entry; scheduler execution history is unavailable.")
    raise ValueError("No dated guidance review record")


def durik_reports(root, kind):
    date_field, recorded_status, empty_status = {
        "reviews": ("generatedAt", "Review recorded", "No saved reviews"),
        "knowledge-candidates": ("createdAt", "Learning candidate recorded", "No learning records"),
    }[kind]
    folder = root / "Start/pal/pal-agent-durik/var" / kind
    paths = list(itertools.islice(folder.glob("*.json"), 501))
    if not paths:
        return {"status": empty_status, "lastAt": None,
                "limitation": "No saved records were found in Durik's " + kind + " folder."}
    if len(paths) > 500:
        raise ValueError("Durik history exceeds the scan limit")
    latest = None
    for path in paths:
        report = metadata(path)
        date = timestamp(report.get(date_field))
        if not date:
            raise ValueError("Incomplete Durik report metadata")
        entry = recorded(path, recorded_status, date,
                         "Latest saved Durik record, including manual or test activity; no review or lesson content is exposed.")
        if latest is None or datetime.fromisoformat(date) > datetime.fromisoformat(latest["lastAt"]):
            latest = entry
    return latest


def workflow_evidence(root=ROOT):
    readers = {
        "workflow:instagram-media-research": instagram,
        "workflow:security-review": lambda root: durik_reports(root, "reviews"),
        "workflow:security-knowledge-learning": lambda root: durik_reports(root, "knowledge-candidates"),
        "monthly agents.md workspace guidance review": guidance_review,
        "Daily Codex Session Cleanup": cleanup,
        "Monitor OpenZo Website Updates": openzo,
        "Hourly Bastion Doctor and Safe Cleric Auto-Heal": bastion,
    }
    results = {}
    for key, reader in readers.items():
        try:
            results[key] = reader(root)
        except (OSError, ValueError, sqlite3.Error):
            results[key] = {"status": "History unavailable", "lastAt": None,
                            "limitation": "The run metadata is missing, unreadable or incomplete."}
    return results
