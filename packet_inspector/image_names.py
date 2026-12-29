"""Small, standard-library-only image cache operations shared with Linux."""

from contextlib import closing
import hashlib
import os
from pathlib import Path
import re
import sqlite3
import stat
import time
import uuid


IMAGE_NAME_LENGTH = 4
SHORT_IMAGE_STEM = rf"(?:[0-9a-z]{{{IMAGE_NAME_LENGTH}}}|i-[0-9a-z]{{3}})"
SHORT_IMAGE_NAME = re.compile(rf"{SHORT_IMAGE_STEM}\.(?:png|jpe?g|webp|gif)", re.I)

MAX_IMAGE_PATH_BYTES = 128
MAX_IMAGE_DIRECTORY_BYTES = MAX_IMAGE_PATH_BYTES - 1 - IMAGE_NAME_LENGTH - len(".webp")
MAX_STORAGE_DIRECTORY_BYTES = MAX_IMAGE_DIRECTORY_BYTES - len("/images")


def check_image_path_length(path, limit):
    if len(str(path).encode("utf-8")) > limit:
        raise ValueError("数据目录路径过长，请缩短后重试。")


def compact_image_stem(data):
    return "i-" + hashlib.sha256(data).hexdigest()[:30]


def compact_image_name(data, suffix):
    if suffix not in ("png", "jpg", "webp", "gif") or not 0 < len(data) <= 50 * 1024 * 1024:
        raise ValueError("旧图格式或大小不受支持。")
    return compact_image_stem(data) + "." + suffix


def _check_directory(directory):
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or getattr(directory, "is_junction", lambda: False)():
        raise ValueError("图片缓存目录不能是链接。")
    if os.name == "posix" and (info.st_uid != os.getuid() or info.st_mode & 0o077):
        raise ValueError("图片目录需由当前账号所有，且仅该账号可访问。")


def _file_signature(path, size):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_size != size or info.st_nlink != 1:
        raise ValueError("旧图缓存文件无效。")
    if os.name == "posix" and (info.st_uid != os.getuid() or info.st_mode & 0o077):
        raise ValueError("旧图缓存文件权限异常。")
    return (info.st_dev, info.st_ino, info.st_mtime_ns, info.st_ctime_ns, info.st_size), info.st_mtime


def verified_image_file(directory, name, size, verified):
    """Fast path only while the file is unchanged and does not need a retention touch."""
    path = directory / name
    if path not in verified:
        return False
    try:
        _check_directory(directory)
        signature, modified = _file_signature(path, size)
    except FileNotFoundError:
        return False
    return verified[path] == signature and time.time() - modified < 3600


def retain_image_file(directory, name, data, verified=None):
    """Publish an immutable file only after the complete write. Never overwrite a user file."""
    if compact_image_name(data, name.rsplit(".", 1)[-1]) != name:
        raise ValueError("旧图校验未通过。")
    directory = Path(directory)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    _check_directory(directory)
    path = directory / name
    created = False
    if not path.exists():
        temporary = directory / (uuid.uuid4().hex + ".new")
        flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_BINARY", 0)
        fd = os.open(temporary, flags, 0o600)
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(data)
            try:
                os.link(temporary, path)
                created = True
            except FileExistsError:
                pass
        finally:
            temporary.unlink(missing_ok=True)
    signature, modified = _file_signature(path, len(data))
    if not created and (verified is None or verified.get(path) != signature) and path.read_bytes() != data:
        raise ValueError("旧图缓存内容已变化。")
    if time.time() - modified >= 3600:
        if os.utime in os.supports_follow_symlinks:
            os.utime(path, None, follow_symlinks=False)
        else:
            os.utime(path, None)
    elif verified is not None:
        if len(verified) >= 512:
            verified.clear()
        verified[path] = signature
    return str(path)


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
