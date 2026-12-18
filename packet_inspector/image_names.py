"""Read the old image registry to identify files owned by the cache."""

from contextlib import closing
import re
import sqlite3


IMAGE_NAME_LENGTH = 4
SHORT_IMAGE_STEM = rf"(?:[0-9a-z]{{{IMAGE_NAME_LENGTH}}}|i-[0-9a-z]{{3}})"
SHORT_IMAGE_NAME = re.compile(rf"{SHORT_IMAGE_STEM}\.(?:png|jpe?g|webp|gif)", re.I)

MAX_IMAGE_PATH_BYTES = 128
MAX_IMAGE_DIRECTORY_BYTES = MAX_IMAGE_PATH_BYTES - 1 - IMAGE_NAME_LENGTH - len(".webp")
MAX_STORAGE_DIRECTORY_BYTES = MAX_IMAGE_DIRECTORY_BYTES - len("/images")


def check_image_path_length(path, limit):
    if len(str(path).encode("utf-8")) > limit:
        raise ValueError("数据目录路径过长，请缩短后重试。")


def registered_image_names(directory):
    registry = directory / ".image-names.sqlite"
    if not registry.is_file() or registry.is_symlink():
        return set()
    try:
        with closing(sqlite3.connect(registry.as_uri() + "?mode=ro", uri=True)) as db:
            rows = db.execute("SELECT name FROM image_names")
            return {stored for (stored,) in rows}
    except sqlite3.Error:
        return set()
