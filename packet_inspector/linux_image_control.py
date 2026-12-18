"""Standard-library operations executed as the connected Linux account."""

import base64
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import time

if __package__:
    from .image_names import SHORT_IMAGE_NAME, SHORT_IMAGE_STEM, registered_image_names, retain_image_file


LINUX_IMAGE_DATA_DIR = "~/.cache/codex-request-optimizer"
LINUX_IMAGE_PATTERN = rf"(?:{SHORT_IMAGE_STEM}|i-[a-f0-9]{{30}})\.(?:png|jpg|webp|gif)"
LINUX_IMAGE_NAME = re.compile(LINUX_IMAGE_PATTERN)
LINUX_IMAGE_TTL = 7 * 24 * 3600
LINUX_IMAGE_MAX = 50 * 1024 * 1024
LINUX_IMAGE_PREVIEW_REPLY_MAX = (LINUX_IMAGE_MAX + 2) // 3 * 4 + 65536
LINUX_TOOL_OWNER = "codex-packet-inspector/linux-image-tool"


def linux_prune_history(value):
    root = Path(value or LINUX_IMAGE_DATA_DIR).expanduser()
    if not root.is_absolute():
        raise ValueError("数据目录须为 Linux 绝对路径或以 ~/ 开头。")
    directory = root / "images"
    if not directory.exists():
        return str(directory)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("图片目录需由当前 Linux 账号所有，且仅该账号可访问。")
    now = time.time()
    registered = registered_image_names(directory)
    for path in directory.iterdir():
        if not LINUX_IMAGE_NAME.fullmatch(path.name):
            continue
        if SHORT_IMAGE_NAME.fullmatch(path.name) and path.name not in registered:
            continue
        try:
            info = path.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():
                continue
            if max(info.st_atime, info.st_mtime) < now - LINUX_IMAGE_TTL:
                path.unlink()
        except FileNotFoundError:
            continue
    return str(directory)


def linux_tool_files(home):
    folder = home / "tools" / "codex-inspector-image-tool"
    script, manifest = folder / "server.py", folder / "linux-installation.json"
    if any(path.is_symlink() for path in (folder.parent, folder, script, manifest)):
        raise ValueError("Linux 图片工具目录或文件不能是链接。")
    if not manifest.exists() and script.exists():
        raise ValueError("Linux 图片工具文件已存在，未覆盖。")
    previous = script.read_bytes() if script.exists() else None
    if manifest.exists():
        state = json.loads(manifest.read_text(encoding="utf-8"))
        if state.get("owner") != LINUX_TOOL_OWNER or (previous is not None and
                state.get("sha256") != hashlib.sha256(previous).hexdigest()):
            raise ValueError("Linux 图片工具已被修改，已保留现有文件。")
    return script, manifest, previous


def linux_read_image(value):
    if (not isinstance(value, str) or not value.startswith("/") or value.startswith("//")
            or len(value) > 4096 or "\\" in value or ".." in value.split("/")
            or any(ord(char) < 32 for char in value)
            or not re.search(r"\.(?:png|jpe?g|webp|gif|bmp|avif)$", value, re.I)):
        raise ValueError("请选择有效的远端图片路径。")
    try:
        with os.fdopen(os.open(value, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as source:
            info = os.fstat(source.fileno())
            if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= LINUX_IMAGE_MAX:
                raise ValueError("图片为空或超过预览限制。")
            data = source.read(LINUX_IMAGE_MAX + 1)
    except OSError:
        raise ValueError("远端图片不可访问或已清理。") from None
    if not 0 < len(data) <= LINUX_IMAGE_MAX:
        raise ValueError("图片为空或超过预览限制。")
    return {"data": base64.b64encode(data).decode("ascii")}


def linux_image_control(home, options):
    action = options["action"].removeprefix("tunnel_")
    if action == "image_preview":
        return linux_read_image(options.get("path"))
    if action == "image_retain":
        directory = Path(options["directory"])
        files = options["files"]
        if (not directory.is_absolute() or directory.name != "images" or ".." in directory.parts
                or not isinstance(files, dict) or not files):
            raise ValueError("旧图缓存目录或内容无效。")
        for name, value in files.items():
            if not isinstance(value, str) or len(value) > (LINUX_IMAGE_MAX + 2) // 3 * 4:
                raise ValueError("旧图过大。")
            retain_image_file(directory, name, base64.b64decode(value, validate=True))
        return {"retained": list(files)}
    if action == "image_uninstall":
        tool, manifest, _ = linux_tool_files(home)
        tool.unlink(missing_ok=True)
        manifest.unlink(missing_ok=True)
        return {}
    if action == "image_probe":
        return {"directory": linux_prune_history(options.get("data_dir"))}
    raise ValueError("无效的 Linux 图片操作。")
