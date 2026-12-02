"""Read a recorded image for an in-app preview without creating a local copy."""
from io import BytesIO
import os
from pathlib import Path
import stat

from .image_isolation import MAX_IMAGE_BYTES
from .image_upload import MAX_PIXELS
from .request_context import local_image_path

PREVIEW_TYPES = {
    "PNG": "image/png", "JPEG": "image/jpeg", "WEBP": "image/webp",
    "GIF": "image/gif", "BMP": "image/bmp", "AVIF": "image/avif",
}


def recorded_image_path(meta, value):
    wanted = local_image_path(value)
    if not wanted or any(ord(char) < 32 for char in wanted):
        return None
    paths = meta.get("image_paths")
    rewrites = meta.get("image_path_rewrites")
    rewrites = rewrites if isinstance(rewrites, dict) else {}
    if not isinstance(paths, list):
        return None
    for path in paths:
        source = local_image_path(path)
        if source and local_image_path(rewrites.get(source, source)) == wanted:
            return wanted
    return None


def read_local_image(value):
    path = Path(value)
    if not path.is_absolute() or value.replace("/", "\\").startswith(("\\\\.\\", "\\\\?\\")):
        raise ValueError("请选择有效的本地图片路径。")
    if not path.is_file():
        raise ValueError("图片不存在或已清理。")
    with path.open("rb") as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= MAX_IMAGE_BYTES:
            raise ValueError("图片为空或超过预览限制。")
        return source.read(MAX_IMAGE_BYTES + 1)


def image_content_type(data):
    from PIL import Image

    if not 0 < len(data) <= MAX_IMAGE_BYTES:
        raise ValueError("图片为空或超过预览限制。")
    try:
        with Image.open(BytesIO(data), formats=list(PREVIEW_TYPES)) as image:
            kind = PREVIEW_TYPES.get(image.format)
            if kind and image.width * image.height <= MAX_PIXELS:
                return kind
    except (OSError, Image.DecompressionBombError):
        pass
    raise ValueError("无法预览此图片格式或尺寸。")
