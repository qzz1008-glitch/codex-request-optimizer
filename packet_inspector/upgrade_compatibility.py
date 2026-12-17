"""Explicit, reversible configuration work for an application upgrade.

Keep migrations here rather than in standby worker construction. Each migration
owns its files and rolls back only its own writes, preserving concurrent edits.
The caller keeps this transaction open until the service handover is verified.
"""
from contextlib import contextmanager, ExitStack
import json

from .config_link import ConfigLink
from .image_config import retire_image_tool
from .restart_notice import RestartNotices


@contextmanager
def configuration_upgrade(data_dir, config):
    settings_path = data_dir / "settings.json"
    settings = json.loads(settings_path.read_text(encoding="utf8")) if settings_path.exists() else {}
    if not isinstance(settings, dict):
        raise ValueError("升级配置无效，已保留当前服务。")
    result = {"image_tools": {"state": "skipped"}}
    changed = False
    with ExitStack() as pending:
        if (data_dir / "image-tool.json").is_file():
            link = ConfigLink(config, data_dir / "codex-link.json")
            try:
                changed = pending.enter_context(retire_image_tool(link, data_dir))
                result["image_tools"] = {"state": "complete", "changed": changed}
            except (ValueError, TypeError, AttributeError, KeyError, OSError) as exc:
                result["image_tools"] = {"state": "deferred", "error": type(exc).__name__}
        yield result
    if changed:
        RestartNotices(data_dir, config).mark("image_analysis_mode")
