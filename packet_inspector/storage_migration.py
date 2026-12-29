"""Move the default legacy stores before a cold relay opens them."""
from contextlib import closing, suppress
import json
import os
from pathlib import Path
import sqlite3

from .build_info import development_build
from .locking import file_lock
from .managed_runtime import retry_windows_replace
from .router import atomic_json, process_alive
from .storage_paths import check_directory, grouped_paths, resolve_directory


_STORES = {
    "packets.sqlite": "cache",
    "image-previews.sqlite": "cache",
    "overflow-context.sqlite": "cache",
    "remote-connections.json": "cache",
    "network-diagnostics.sqlite": "logs",
    "retry-diagnostics.sqlite": "logs",
}
_SIDECARS = ("-wal", "-shm", "-journal")


def _cold_start(root, worker_id):
    # A candidate can open the same stores as the active worker. Only the
    # installed worker on a fresh entry launch (or a direct relay) can migrate.
    runtimes = [root / "runtime.json"]
    router = root / "router-state.json"
    if worker_id or router.exists():
        state = json.loads(router.read_text(encoding="utf8"))
        if not worker_id or state.get("active") != worker_id or state.get("draining"):
            return False
        runtimes.append(root / "router-workers" / (worker_id + ".runtime.json"))
    return not any(path.exists() and process_alive(json.loads(path.read_text(encoding="utf8")).get("pid"))
                   for path in runtimes)


def _new_paths(root, saved):
    paths = grouped_paths(root)
    # Independent directory settings can coexist with default paths. Keep
    # their representation until all three paths belong to the same layout.
    defaults = {key: paths[key] for key in ("log_dir", "cache_dir")
                if resolve_directory(root, saved.get(key, "")) == root}
    if len(defaults) == 2 and saved.get("image_save_dir", "") in ("", paths["image_save_dir"]):
        return paths
    return defaults


def _checkpoint(path):
    # Let SQLite recover a hot journal and fold committed WAL pages into the
    # database. Never separate a database from a live or unresolved sidecar.
    with closing(sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=0)) as db:
        db.execute("PRAGMA locking_mode=EXCLUSIVE")
        db.execute("BEGIN EXCLUSIVE")
        db.commit()
        if db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0]:
            raise sqlite3.OperationalError("database is busy")


def _prepare(root, paths):
    for key in ("log_dir", "cache_dir", "image_save_dir"):
        if key in paths:
            target = Path(paths[key])
            if target.resolve() != target:
                raise OSError("storage directory redirects outside the default layout")
            check_directory(target)
    files = []
    for name, folder in _STORES.items():
        if name == "retry-diagnostics.sqlite" and not development_build():
            # Preserve old developer logs in place. Recovery must still recognize earlier journals.
            continue
        if ("log_dir" if folder == "logs" else "cache_dir") not in paths:
            continue
        source, target = root / name, root / folder / name
        suffixes = _SIDECARS if name.endswith(".sqlite") else ()
        for suffix in ("", *suffixes):
            destination = target.with_name(name + suffix)
            if destination.exists() or destination.is_symlink():
                raise FileExistsError(destination)
            if source.with_name(name + suffix).is_symlink():
                raise OSError("linked legacy store")
        if source.exists():
            if not source.is_file():
                raise OSError("invalid legacy store")
            if suffixes:
                _checkpoint(source)
            files.append(name)
        if any(source.with_name(name + suffix).exists() for suffix in suffixes):
            raise OSError("legacy database still has sidecars")
    return files


def _move_file(source, target):
    # A destination may appear after preflight. Windows rename refuses to
    # replace it. On POSIX use a no-clobber hard link on the same filesystem.
    if os.name == "nt":
        retry_windows_replace(source.rename, target)
    else:
        os.link(source, target)
        source.unlink()


def _recover(root, journal, saved):
    # The atomic settings replacement is the commit point. The journal
    # contains only allowlisted names, never paths supplied by a caller.
    files = json.loads(journal.read_text(encoding="utf8"))
    if not isinstance(files, list) or any(not isinstance(name, str) or name not in _STORES for name in files):
        raise ValueError("invalid storage migration journal")
    for name in reversed(files):
        folder = _STORES[name]
        key = "log_dir" if folder == "logs" else "cache_dir"
        if saved.get(key) == str(root / folder):
            continue
        source, target = root / name, root / folder / name
        if source.exists():
            # Interrupted between link and unlink, in either direction.
            if os.name != "nt" and target.resolve() == target and target.exists() and source.samefile(target):
                target.unlink()
            continue
        if target.resolve() != target or not target.is_file():
            raise OSError("cannot restore legacy store " + name)
        _move_file(target, source)
    with suppress(OSError):
        journal.unlink()


def _migrate(root, saved, settings, journal):
    paths = _new_paths(root, saved)
    if not paths:
        return
    files = _prepare(root, paths)
    atomic_json(journal, files)
    for name in files:
        _move_file(root / name, root / _STORES[name] / name)
    atomic_json(settings, {**saved, **paths})
    with suppress(OSError):
        journal.unlink()
    # These directories contain transient locks and rotating startup reports.
    # Existing reports in a destination must never be replaced.
    for key, name in (("log_dir", "startup"), ("cache_dir", "overflow-locks")):
        source = root / name
        if key in paths and source.is_dir() and source.resolve() == source:
            target = Path(paths[key]) / name
            if not target.exists():
                with suppress(OSError):
                    source.rename(target)


def migrate_legacy_storage(data_dir, worker_id, *, startup=None):
    root = Path(data_dir).resolve()
    settings, journal = root / "settings.json", root / "storage-migration.json"
    if not settings.is_file():
        return
    saved = json.loads(settings.read_text(encoding="utf8"))
    if isinstance(saved.get("storage_dir"), str) and not journal.exists():
        return
    # Serialize concurrent launches, but never wait on the upgrader: it
    # holds upgrade.lock while it waits for its standby worker to be ready.
    try:
        with file_lock(root / "storage-migration.lock"):
            saved = json.loads(settings.read_text(encoding="utf8"))
            if not _cold_start(root, worker_id):
                return
            with file_lock(root / "upgrade.lock", blocking=False):
                if journal.exists():
                    _recover(root, journal, saved)
                if isinstance(saved.get("storage_dir"), str) or journal.exists():
                    return
                try:
                    _migrate(root, saved, settings, journal)
                except (OSError, ValueError, sqlite3.Error) as exc:
                    if journal.exists():
                        _recover(root, journal, json.loads(settings.read_text(encoding="utf8")))
                    if startup is not None:
                        startup.record["storage_migration"] = {"state": "deferred", "reason": type(exc).__name__}
    except (OSError, ValueError):
        if journal.exists():
            # Never open a new, empty database over a partially rolled back move.
            raise
