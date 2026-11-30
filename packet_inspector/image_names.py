"""Reserve short cache names without reassigning paths after image expiry."""

from contextlib import closing
import os
import re
import sqlite3


SHORT_IMAGE_STEM = r"i-[0-9a-z]{3}"
SHORT_IMAGE_NAME = re.compile(rf"{SHORT_IMAGE_STEM}\.(?:png|jpe?g|webp|gif)", re.I)
IMAGE_NAME_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"
IMAGE_NAME_SLOTS = len(IMAGE_NAME_ALPHABET) ** 3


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
        for offset in range(IMAGE_NAME_SLOTS):
            slot = (start + offset) % IMAGE_NAME_SLOTS
            suffix = "".join(IMAGE_NAME_ALPHABET[slot // place % base] for place in (base ** 2, base, 1))
            name = "i-" + suffix + extension
            if not os.path.lexists(directory / name):
                inserted = db.execute("INSERT OR IGNORE INTO image_names VALUES (?, ?)", (identity, name))
                if inserted.rowcount == 1:
                    return name
        raise ValueError("The short image name space is full.")
