"""Independent snapshots sharing immutable blocks of sanitized input within a thread."""
from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
import zlib

from zstandard import ZstdCompressor, ZstdDecompressor, ZstdError, frame_content_size

from .analyzer import encode


BLOCK_ITEMS = 16
FORMAT = b"CPB1"
# UUID hex, ordinal and integer block key. Like stored_bytes, this is logical
# storage, not SQLite page allocation, secondary indexes or the WAL.
LINK_BYTES = 32 + 8 + 8


def initialize(db):
    """Install accounting and lifetime rules in the store's schema transaction."""
    db.execute("""CREATE TABLE IF NOT EXISTS input_blocks (
        id INTEGER PRIMARY KEY, digest BLOB UNIQUE NOT NULL, body BLOB NOT NULL, labels BLOB NOT NULL)""")
    db.execute("""CREATE TABLE IF NOT EXISTS packet_blocks (
        packet TEXT NOT NULL REFERENCES packets(id), position INTEGER NOT NULL,
        block INTEGER NOT NULL REFERENCES input_blocks(id), PRIMARY KEY(packet,position)) WITHOUT ROWID""")
    db.execute("CREATE INDEX IF NOT EXISTS packet_blocks_by_block ON packet_blocks(block)")
    db.execute("""CREATE TABLE IF NOT EXISTS packet_storage (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), bytes INTEGER NOT NULL)""")
    # Triggers work for deletion by a draining worker too, even when its
    # connection did not enable SQLite foreign keys.
    db.execute("""CREATE TRIGGER IF NOT EXISTS drop_packet_blocks BEFORE DELETE ON packets BEGIN
        DELETE FROM packet_blocks WHERE packet=OLD.id;
    END""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS drop_unused_block AFTER DELETE ON packet_blocks BEGIN
        DELETE FROM input_blocks WHERE id=OLD.block AND NOT EXISTS
            (SELECT 1 FROM packet_blocks WHERE block=OLD.block);
    END""")
    costs = {"packet_summaries": "{row}stored_bytes",
             "packet_blocks": str(LINK_BYTES),
             "input_blocks": "length({row}digest)+length({row}body)+length({row}labels)"}
    for table, cost in costs.items():
        for event, sign, row in (("INSERT", "+", "NEW."), ("DELETE", "-", "OLD.")):
            db.execute(f"""CREATE TRIGGER IF NOT EXISTS storage_{table}_{event} AFTER {event} ON {table} BEGIN
                UPDATE packet_storage SET bytes=bytes{sign}({cost.format(row=row)}) WHERE singleton=1;
            END""")
    # The summary triggers replace a row by deleting and reinserting it.
    total = "+".join(f"(SELECT coalesce(sum({cost.format(row='')}),0) FROM {table})"
                     for table, cost in costs.items())
    db.execute(f"INSERT OR REPLACE INTO packet_storage VALUES(1,{total})")


def stored_bytes(db):
    return db.execute("SELECT bytes FROM packet_storage WHERE singleton=1").fetchone()[0]


@dataclass
class Snapshot:
    meta: str
    content: bytes | None
    blocks: list

    def link(self, db, packet_id):
        if not self.blocks:
            return
        # The write transaction owns both the packet and its ordered block list.
        # A digest lookup only covers this thread and the exact serialized data.
        compressor = ZstdCompressor(level=3)
        for position, (digest, body, labels) in enumerate(self.blocks):
            row = db.execute("SELECT id FROM input_blocks WHERE digest=?", (digest,)).fetchone()
            if row is None:
                block_id = db.execute("INSERT INTO input_blocks(digest,body,labels) VALUES(?,?,?)",
                                      (digest, compressor.compress(body), compressor.compress(labels))).lastrowid
            else:
                block_id = row[0]
            db.execute("INSERT INTO packet_blocks VALUES(?,?,?)", (packet_id, position, block_id))


def _split(content, labels):
    if not isinstance(content, dict) or not isinstance(content.get("body"), dict):
        return None
    items = content["body"].get("input")
    sizes = content.get("source_sizes")
    if (not isinstance(items, list) or not items or not isinstance(labels, list) or len(labels) != len(items)
            or not isinstance(sizes, dict) or "/input" not in sizes):
        return None
    outer = {}
    by_item = [{} for _ in items]
    for path, size in sizes.items():
        if not path.startswith("/input/"):
            outer[path] = size
            continue
        index = path.split("/", 3)[2]
        if not index.isdecimal() or len(index) > 10 or int(index) >= len(items):
            return None
        by_item[int(index)][path] = size
    envelope = {**content, "body": dict(content["body"], input=[]), "source_sizes": outer}
    return items, by_item, envelope


def prepare(meta, content):
    labels = meta.get("input_items")
    parts = _split(content, labels) if meta.get("thread_id") else None
    if not parts:
        blob = zlib.compress(encode(content), 3) if content is not None else None
        return Snapshot(json.dumps(meta, ensure_ascii=False), blob, [])

    items, sizes, envelope = parts
    scope = encode([meta.get(k) for k in ("source", "ssh_connection_key", "wsl_connection_key", "thread_id")])
    prefix = hashlib.sha256(FORMAT + scope + b"\0")
    compressor = ZstdCompressor(level=3)
    blocks = []
    for start in range(0, len(items), BLOCK_ITEMS):
        end = start + BLOCK_ITEMS
        data = encode([items[start:end], sizes[start:end]])
        details = encode(labels[start:end])
        digest = prefix.copy()
        digest.update(data)
        digest.update(b"\0")
        digest.update(details)
        blocks.append((digest.digest(), data, details))
    # A small marker preserves the field order of older exports and lets
    # metadata-only reads verify completeness without fetching the body.
    stripped = dict(meta, input_items={"block_items": len(items)})
    blob = FORMAT + len(items).to_bytes(4, "big") + compressor.compress(encode(envelope))
    return Snapshot(json.dumps(stripped, ensure_ascii=False), blob, blocks)


def _decode(decoder, data, limit=None):
    try:
        if limit is not None and not 0 <= frame_content_size(data) <= limit:
            raise ValueError("packet exceeds read limit")
        return decoder.decompress(data)
    except ZstdError as exc:
        raise ValueError("invalid packet block") from exc


def restore_labels(db, packet_id, meta, limit=None):
    """Load the item index without loading message bodies."""
    marker = meta.get("input_items")
    if not isinstance(marker, dict) or "block_items" not in marker:
        return
    rows = db.execute("""SELECT b.labels FROM packet_blocks r JOIN input_blocks b ON r.block=b.id
                         WHERE r.packet=? ORDER BY r.position""", (packet_id,))
    items = []
    decoder = ZstdDecompressor()
    for row in rows:
        data = _decode(decoder, row[0], limit)
        if limit is not None:
            limit -= len(data)
        items.extend(json.loads(data))
    if len(items) != marker["block_items"]:
        raise ValueError("incomplete packet item index")
    meta["input_items"] = items


def restore(db, packet_id, blob, limit=None):
    if not blob:
        return None
    if not blob.startswith(FORMAT):
        if limit is None:
            return json.loads(zlib.decompress(blob))
        inflater = zlib.decompressobj()
        raw = inflater.decompress(blob, limit + 1)
        if len(raw) > limit or not inflater.eof:
            raise ValueError("packet exceeds read limit")
        return json.loads(raw)

    decoder = ZstdDecompressor()
    raw = _decode(decoder, blob[8:], limit)
    if limit is not None:
        limit -= len(raw)
    view = json.loads(raw)
    items = view["body"]["input"]
    item_sizes = {}
    for row in db.execute("""SELECT b.body FROM packet_blocks r JOIN input_blocks b ON r.block=b.id
                             WHERE r.packet=? ORDER BY r.position""", (packet_id,)):
        data = _decode(decoder, row[0], limit)
        if limit is not None:
            limit -= len(data)
        values, sizes = json.loads(data)
        items.extend(values)
        for group in sizes:
            item_sizes.update(group)
    if len(items) != int.from_bytes(blob[4:8], "big"):
        raise ValueError("incomplete packet snapshot")
    # JsonBytes emits child pointers before their parent, including /input.
    restored = {}
    for path, size in view["source_sizes"].items():
        if path == "/input":
            restored.update(item_sizes)
        restored[path] = size
    view["source_sizes"] = restored
    return view
