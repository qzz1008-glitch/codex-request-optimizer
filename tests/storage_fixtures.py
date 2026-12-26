"""Recreate copies written by older collectors, and exercise the real capacity policy."""


from packet_inspector.request_context import input_title_from_labels, is_conversation_generation


def legacy_summary(store, *packets):
    with store.connect() as db:
        if not packets:
            packets = [row[0] for row in db.execute("SELECT id FROM packets")]
        for packet in packets:
            meta = store.get(packet)[0]
            if meta.get("thread_id") and not meta.get("title") and is_conversation_generation(meta):
                title = input_title_from_labels(meta.get("input_items"))
                if title:
                    db.execute("UPDATE packets SET meta=json_set(meta,'$.title',?) WHERE id=?", (title, packet))
            db.execute("DELETE FROM packet_blocks WHERE packet=?", (packet,))
            db.execute("""UPDATE packets SET content=NULL, meta=json_set(
                json_remove(meta,'$.headers','$.input_items','$.response_detail'),
                '$.details_evicted',json('true')) WHERE id=?""", (packet,))


def evict_oldest(store):
    budget = store.max_bytes
    store.configure_limits(store.stats()["stored"] - 1)
    store.configure_limits(budget)
