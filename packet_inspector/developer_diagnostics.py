"""Local development tools. Excluded from distributed application archives."""
from contextlib import closing
import hashlib
import json
from pathlib import Path
import sqlite3
import time
import traceback

from . import VERSION
from .network_diagnostics import MAX_BYTES, MAX_RECORDS, RETENTION_SECONDS, safe_text
from .process_identity import process_identity
from .startup_diagnostics import startup_records


def exception_frames(exc):
    return [{"file": Path(frame.filename).name, "line": frame.lineno, "function": frame.name}
            for frame in traceback.extract_tb(exc.__traceback__)[-8:]]


def enrich_failure(record, body):
    record["process"] = process_identity()
    record["flow"]["prepared_body_sha256"] = hashlib.sha256(body).hexdigest()


def network_report(journal):
    records = []
    try:
        if journal.path.exists():
            with journal.lock, closing(sqlite3.connect(journal.path, timeout=.2)) as db:
                records = [json.loads(row[0]) for row in db.execute(
                    "SELECT document FROM diagnostics WHERE created >= ? ORDER BY created DESC,id DESC LIMIT ?",
                    (time.time() - RETENTION_SECONDS, MAX_RECORDS))]
    except Exception:
        journal.errors += 1
    return {"version": 1, "application_version": VERSION, "records": records,
            "startup": startup_records(journal.path.parent), "write_errors": journal.errors,
            "last_write_error": journal.last_error,
            "retention_days": 14, "max_records": MAX_RECORDS, "max_bytes": MAX_BYTES}


def connection_report(server):
    secrets = (server.settings.get("relay_token", ""), server.worker_token)

    def clean(value, depth=0):
        if depth > 12:
            return "[limit]"
        if isinstance(value, str):
            return safe_text(value, secrets, limit=24000)
        if isinstance(value, dict):
            return {str(key): clean(item, depth + 1) for key, item in list(value.items())[:64]}
        if isinstance(value, list):
            return [clean(item, depth + 1) for item in value[:500]]
        return value

    return clean({"version": 1, "application_version": VERSION, "created": time.time(),
                  "log_directory": str(server.log_dir),
                  "connection_snapshot": str(server.data_dir / "connection-resume.json"),
                  "connection": server.connection_resume.status(), "provider_error": server.provider_sync_error,
                  "provider_warnings": server.provider_sync_result.get("warnings", []),
                  "network": network_report(server.network_diagnostics)})


def serve(server, path, one, respond):
    if path in ("/api/network-diagnostics", "/api/connection-diagnostics"):
        connection = path == "/api/connection-diagnostics"
        name = "connection" if connection else "network"
        headers = ({"Content-Disposition": f'attachment; filename="codex-{name}-diagnostics.json"'}
                   if one("download") == "1" else None)
        report = connection_report(server) if connection else network_report(server.network_diagnostics)
        respond(200, report, headers)
    elif path == "/api/retry-diagnostics":
        respond(200, {"records": server.retry_journal.list(
            session_id=one("session_id"), packet_id=one("packet_id"), limit=int(one("limit", "50")),
            before=float(one("before")) if one("before") else None)})
    elif path.startswith("/api/retry-diagnostics/"):
        record = server.retry_journal.get(path.rsplit("/", 1)[1])
        headers = ({"Content-Disposition": 'attachment; filename="codex-retry-' + record["id"] + '.json"'}
                   if one("download") == "1" else None)
        respond(200, record, headers)
    else:
        respond(404, {"error": "not_found"})
