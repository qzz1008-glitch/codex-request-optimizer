"""SSH attachment storage, previews and ownership-aware tool retirement."""
from __future__ import annotations

import base64
from dataclasses import dataclass, field
from pathlib import PurePosixPath
import threading
import time

import tomlkit

from .http_io import SETTINGS_BYTES
from .image_config import TOOL_SERVER
from .image_names import MAX_STORAGE_DIRECTORY_BYTES, check_image_path_length
from .linux_image_control import LINUX_IMAGE_DATA_DIR, LINUX_IMAGE_MAX
from .providers import _get, _put

UPLOAD_BATCH_BYTES = 8 * 1024 * 1024
MCP_TOOL = ["mcp_servers", TOOL_SERVER]


def linux_data_directories(values, *, previous=None):
    """Normalize saved data directories. New overrides require absolute paths."""
    if not isinstance(values, dict) or len(values) > 80:
        raise ValueError("Linux 数据目录设置无效。")
    previous = previous or {}
    result = {}
    for key, value in values.items():
        if not isinstance(key, str) or not 0 < len(key) <= 256 or not isinstance(value, str) or len(value) > 1024:
            raise ValueError("Linux 数据目录设置无效。")
        path = value.strip()
        if not path:
            continue
        unchanged = path == previous.get(key, "").strip()
        saved_home_path = path.startswith("~/") and unchanged
        if (not path.startswith("/") and not saved_home_path) or "\\" in path or any(ord(char) < 32 for char in path):
            raise ValueError("数据目录须为 Linux 绝对路径。")
        if not unchanged:
            check_image_path_length(path, MAX_STORAGE_DIRECTORY_BYTES)
        if path != LINUX_IMAGE_DATA_DIR:
            result[key] = path
    return result


@dataclass(frozen=True)
class LinuxImageTarget:
    directory: str
    send: object
    confirmed: dict = field(default_factory=dict, compare=False)
    lock: object = field(default_factory=threading.Lock, compare=False)

    def retain(self, files):
        # The native Linux process must be able to open the file before the
        # request leaves this host. Batch new files over the existing SSH channel.
        with self.lock:
            now = time.monotonic()
            for name, stamp in list(self.confirmed.items()):
                if now - stamp >= 3600:
                    del self.confirmed[name]
            uploads, size = {}, 0
            for name, data in files.items():
                if name in self.confirmed:
                    continue
                if uploads and size + len(data) > UPLOAD_BATCH_BYTES:
                    self._upload(uploads, now)
                    uploads, size = {}, 0
                uploads[name] = base64.b64encode(data).decode("ascii")
                size += len(data)
            if uploads:
                self._upload(uploads, now)

    def _upload(self, uploads, now):
        result = self.send("image_retain", directory=self.directory, files=uploads)
        if not isinstance(result, dict) or result.get("retained") != list(uploads):
            raise ValueError("未确认远端旧图缓存。")
        self.confirmed.update(dict.fromkeys(uploads, now))

    def preview(self, path):
        data = self.send("image_preview", path=path).get("data")
        if not isinstance(data, str) or not 0 < len(data) <= (LINUX_IMAGE_MAX + 2) // 3 * 4:
            raise ValueError("无法读取远端图片。")
        return base64.b64decode(data, validate=True)


def probe_image_directory(send, data_dir):
    value = send("image_probe", data_dir=data_dir).get("directory", "")
    if not isinstance(value, str) or any(ord(char) < 32 for char in value):
        raise ValueError("Linux 未确认图片目录。")
    path = PurePosixPath(value)
    if not path.is_absolute() or path.name != "images":
        raise ValueError("Linux 未确认图片目录。")
    return str(path)


def retire_linux_image_fields(raw, previous):
    """Revert only owned values still identical to an earlier managed install."""
    document = tomlkit.parse((raw or b"").decode("utf-8-sig"))
    original = document.unwrap()
    for field in previous:
        keys = field["keys"]
        if not (keys in (MCP_TOOL, [*MCP_TOOL, "enabled"], ["features", "view_image"]) or
                (len(keys) == 4 and keys[0] == "profiles" and keys[2:] == ["features", "view_image"])):
            continue
        present, value = _get(document, keys)
        if present and value == field["applied"]:
            _put(document, field["keys"], field["before"], field["present"])
            for keys in reversed(field.get("added_tables", [])):
                _, table = _get(document, keys)
                if isinstance(table, dict) and not table and not table.as_string().strip():
                    _put(document, keys, None, False)

    uninstall = not _get(document, MCP_TOOL)[0] and any(field["keys"] == MCP_TOOL for field in previous)
    if document.unwrap() == original:
        return None, uninstall
    bom = b"\xef\xbb\xbf" if (raw or b"").startswith(b"\xef\xbb\xbf") else b""
    return bom + tomlkit.dumps(document).encode("utf-8"), uninstall
