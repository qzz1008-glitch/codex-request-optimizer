"""Classify requests and read matching upload history for size prediction."""
import json
import sqlite3

from .request_context import temporary_kind_from_metadata
from .request_types import image_request_kind


def is_main_request(meta):
    # A subagent has its own real session. App-generated auxiliary dispatches
    # must not look like a compacted main request just because they are small.
    return (not meta.get("is_compaction")
            and meta.get("request_kind") not in {"prewarm", "memory", "tool_search", "image_generation", "image_edit"}
            and image_request_kind(meta.get("path", "")) is None
            and temporary_kind_from_metadata(meta) in {None, "subagent"})


def recent_upload_steps(store, packet_id, budget_bytes):
    """Three actual wire-size deltas, newest first, within one uninterrupted history."""
    try:
        with store.connect() as c:
            anchor = c.execute("SELECT thread,created,meta FROM packet_summaries WHERE id=?",
                               (packet_id,)).fetchone()
            if not anchor or not anchor["thread"]:
                return ()
            current = json.loads(anchor["meta"])
            scope = current.get("relay_compression_scope")
            size = current.get("transport_wire_bytes")
            if not scope or type(size) is not int:
                return ()
            rows = c.execute("""SELECT kind,meta FROM packet_summaries
                WHERE thread=? AND created<? AND method='POST' AND kind IN ('generation','compaction')
                AND state='complete' AND status=200 AND json_extract(meta,'$.source')='live'
                AND json_extract(meta,'$.relay_compression_scope')=?
                ORDER BY created DESC,id DESC""", (anchor["thread"], anchor["created"], scope))
            steps = []
            for row in rows:
                if row["kind"] == "compaction":
                    break
                meta = json.loads(row["meta"])
                if (not is_main_request(meta)
                        or not meta.get("path", "").split("?", 1)[0].rstrip("/").endswith("/responses")):
                    continue
                previous = meta.get("transport_wire_bytes")
                if (type(previous) is not int or not 0 < previous <= size
                        or meta.get("transport_content_encoding") != current.get("transport_content_encoding")
                        or meta.get("transport_zstd_level") != current.get("transport_zstd_level")
                        or meta.get("overflow_budget_bytes", meta.get("relay_auto_zstd_budget_bytes", budget_bytes)) != budget_bytes
                        or meta.get("overflow_compaction_calls") or meta.get("overflow_cache_hit")):
                    break
                steps.append(size - previous)
                if len(steps) == 3:
                    return tuple(steps)
                size = previous
    except (sqlite3.Error, ValueError, TypeError):
        # Packet inspection is optional; a missing history must not interrupt the response.
        return ()
    return ()
