"""Reserve short cache names without reassigning paths after image expiry."""

from contextlib import closing
import os
import re
import sqlite3


IMAGE_NAME_LENGTH = 4
SHORT_IMAGE_STEM = rf"(?:[0-9a-z]{{{IMAGE_NAME_LENGTH}}}|i-[0-9a-z]{{3}})"
SHORT_IMAGE_NAME = re.compile(rf"{SHORT_IMAGE_STEM}\.(?:png|jpe?g|webp|gif)", re.I)
IMAGE_NAME_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"
IMAGE_NAME_SLOTS = len(IMAGE_NAME_ALPHABET) ** IMAGE_NAME_LENGTH
WINDOWS_DEVICE_STEM = re.compile(r"(?:com|lpt)[0-9]")

# The complete source path is sent as a single Codex metadata value.
MAX_IMAGE_PATH_BYTES = 128
MAX_IMAGE_DIRECTORY_BYTES = MAX_IMAGE_PATH_BYTES - 1 - IMAGE_NAME_LENGTH - len(".webp")
MAX_STORAGE_DIRECTORY_BYTES = MAX_IMAGE_DIRECTORY_BYTES - len("/images")


def check_image_path_length(path, limit):
    if len(str(path).encode("utf-8")) > limit:
        raise ValueError("数据目录路径过长，请缩短后重试。")


def registered_image_names(directory, name=None):
    registry = directory / ".image-names.sqlite"
    if not registry.is_file() or registry.is_symlink():
        return set()
    try:
        with closing(sqlite3.connect(registry.as_uri() + "?mode=ro", uri=True)) as db:
            if name is not None:
                rows = db.execute("SELECT name FROM image_names WHERE name = ?", (name,))
            else:
                rows = db.execute("SELECT name FROM image_names")
            return {stored for (stored,) in rows}
    except sqlite3.Error:
        return set()


def image_cache_name(directory, digest, extension, *, reserve):
    registry = directory / ".image-names.sqlite"
    if not reserve and not registry.is_file():
        return None
    if registry.is_symlink():
        raise ValueError("The image name registry must be a local file.")
    with closing(sqlite3.connect(str(registry))) as db, db:
        db.execute("""CREATE TABLE IF NOT EXISTS image_names (
            identity TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE
        )""")
        if reserve:
            db.execute("BEGIN IMMEDIATE")
        identity = digest + extension
        row = db.execute("SELECT name FROM image_names WHERE identity = ?", (identity,)).fetchone()
        if row is not None:
            name = row[0]
            if not isinstance(name, str) or not SHORT_IMAGE_NAME.fullmatch(name) or not name.endswith(extension):
                raise ValueError("The registered image name is invalid.")
            return name
        if not reserve:
            return None
        start = int(digest[:8], 16) % IMAGE_NAME_SLOTS
        base = len(IMAGE_NAME_ALPHABET)
        places = [base ** power for power in range(IMAGE_NAME_LENGTH - 1, -1, -1)]
        for offset in range(IMAGE_NAME_SLOTS):
            slot = (start + offset) % IMAGE_NAME_SLOTS
            stem = "".join(IMAGE_NAME_ALPHABET[slot // place % base] for place in places)
            if WINDOWS_DEVICE_STEM.fullmatch(stem):
                continue
            name = stem + extension
            if not os.path.lexists(directory / name):
                inserted = db.execute("INSERT OR IGNORE INTO image_names VALUES (?, ?)", (identity, name))
                if inserted.rowcount == 1:
                    return name
        raise ValueError("The short image name space is full.")
