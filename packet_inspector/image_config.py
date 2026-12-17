"""One-way retirement of image settings owned by earlier optimizer versions."""
from contextlib import contextmanager
import hashlib
import json
from pathlib import Path
import time

import tomlkit

from .locking import file_lock

TOOL_SERVER = "isolated_vision"
VISION_PROFILE = "isolated-vision"
LEGACY_IMAGE_WORKER_HEADER = "X-Codex-Isolated-Vision"
LEGACY_FILES = {"server.ps1", "compress_image.ps1", "image_session.ps1", "installation.json"}


def tool_directory(config):
    return config.parent / "tools" / "codex-inspector-image-tool"


def _restore(table, key, present, value):
    if present:
        table[key] = value
    else:
        table.pop(key, None)


def _retire(document, state):
    disabled = state.get("mode") == "disabled"
    original = state.get("disabled_original", {}) if disabled else {}
    records = {(v["table"], v["name"]): v for v in state.get("originals", [])}
    created = set(state.get("created_tables", []))
    if original.get("features_created"):
        created.add("features")
    for table, prefix in (("features", "native_feature"), ("tools", "native")):
        if document.get(table, {}).get("view_image") is not False:
            continue
        entry = records.get((table, "view_image"))
        if disabled and prefix + "_present" in original:
            _restore(document[table], "view_image", original[prefix + "_present"], original.get(prefix))
        elif not disabled and entry:
            _restore(document[table], "view_image", entry["present"], entry.get("value"))

    current = document.get("mcp_servers", {}).get(TOOL_SERVER)
    owned = state.get("managed_mcp")
    if disabled and original.get("mcp_present") and current and current.get("enabled") is False:
        _restore(current, "enabled", original["mcp_enabled_present"], original.get("mcp_enabled"))
    elif not disabled and owned and current == owned and not state.get("existing_tool_preserved"):
        old = records.get(("mcp_servers", TOOL_SERVER), {})
        _restore(document["mcp_servers"], TOOL_SERVER, old.get("present", False), old.get("value"))
    for name in created & {"tools", "features", "mcp_servers"}:
        if name in document and not document[name] and not document[name].as_string().strip():
            document.pop(name)


def _replace(path, raw):
    staging = path.with_suffix(path.suffix + ".retiring")
    try:
        staging.write_bytes(raw)
        staging.replace(path)
    finally:
        staging.unlink(missing_ok=True)


def _needs_retirement(state):
    return not state.get("retired_at_ns") and (
        state.get("enabled") or state.get("mode") in {"optimized", "disabled"})


def retirement_pending(directory):
    """Read the upgrader's atomic checkpoint without taking its handover lock."""
    try:
        return _needs_retirement(json.loads((directory / "image-tool.json").read_bytes()))
    except FileNotFoundError:
        return False
    except (OSError, ValueError, TypeError, AttributeError):
        return True


@contextmanager
def retire_image_tool(link, directory):
    """Journal the migration alongside an upgrade. Never provision or probe a tool."""
    path = directory / "image-tool.json"
    if not path.is_file():
        yield False
        return
    with file_lock(directory / "image-tool.lock"):
        checkpoint = path.read_bytes()
        state = json.loads(checkpoint)
        if not _needs_retirement(state):
            yield False
            return
        if state.get("config") != str(link.config.resolve()):
            raise ValueError("旧版图片工具属于其他配置，已保留。")
        raw = link.config.read_bytes()
        original = raw.decode("utf-8-sig")
        doc = tomlkit.parse(original)
        _retire(doc, state)
        changed = tomlkit.dumps(doc) != original
        written = None
        retired = json.dumps({"retired_at_ns": time.time_ns(), "config": state["config"],
                              "owned_profile": bool(state.get("profile_created") and not state.get("managed_profile")),
                              "owned_tool": bool(state.get("managed_mcp") and not state.get("existing_tool_preserved"))}).encode()
        try:
            if changed:
                if link.config.read_bytes() != raw:
                    raise ValueError("图片配置已变化，已保留当前修改。")
                text = tomlkit.dumps(doc)
                link._write(text)
                written = text.encode()
            _replace(path, retired)
            yield changed
        except BaseException:
            if written is not None and link.config.read_bytes() == written:
                _replace(link.config, raw)
            if path.exists() and path.read_bytes() == retired:
                _replace(path, checkpoint)
            raise


def cleanup_retired_tool(config, directory):
    """An already running old stdio process may still need its files until restart."""
    path = directory / "image-tool.json"
    if not path.is_file():
        return
    from .desktop_restart import desktop_started_at_ns
    with file_lock(directory / "image-tool.lock", blocking=False):
        state = json.loads(path.read_bytes())
        if not state.get("retired_at_ns") or state.get("config") != str(config.resolve()):
            return
        if (desktop_started_at_ns() or 0) <= state["retired_at_ns"]:
            return
        doc = tomlkit.parse(config.read_text(encoding="utf-8-sig"))
        if TOOL_SERVER in doc.get("mcp_servers", {}) or doc.get("profile") == VISION_PROFILE:
            return
        folder = tool_directory(config)
        manifest = folder / "installation.json"
        if state.get("owned_tool") and manifest.is_file():
            if any(p.is_symlink() or getattr(p, "is_junction", lambda: False)()
                   for p in (folder.parent, folder, manifest)):
                return
            meta = json.loads(manifest.read_bytes())
            files = meta.get("files", {})
            if (meta.get("owner") != "codex-packet-inspector/isolated-image-tool"
                    or not files or not set(files) <= LEGACY_FILES - {manifest.name}):
                return
            for name, digest in files.items():
                asset = folder / name
                if asset.is_symlink() or (asset.exists() and hashlib.sha256(asset.read_bytes()).hexdigest() != digest):
                    return
            for name in files:
                (folder / name).unlink(missing_ok=True)
            manifest.unlink()
        profile = config.with_name(VISION_PROFILE + ".config.toml")
        if (state.get("owned_profile") and not profile.is_symlink() and profile.is_file()
                and not profile.read_bytes().strip()):
            profile.unlink()
        path.unlink()
