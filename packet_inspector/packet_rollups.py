"""Small, transactionally maintained groups for the record list, trends and tray."""

# Keep the expressions identical for the one-time backfill, insert and delete.
# The summary index replaces an updated row with a delete followed by an insert.
_KEYS = ("thread", "kind", "status_key", "is_get")
_COUNTERS = ("requests", "active", "observed", "protected", "samples", "tokens")


def _contribution(prefix):
    meta = prefix + "meta"
    active = f"{prefix}state IN ('captured','streaming')"
    protected = f"""CASE WHEN json_type({meta},'$.usage_override_applied')='true'
        OR (json_type({meta},'$.overflow_compaction_calls')='integer' AND json_extract({meta},'$.overflow_compaction_calls')>0)
        OR json_type({meta},'$.overflow_cache_hit')='true'
        OR substr(json_extract({meta},'$.relay_error'),1,9)='overflow_'
        OR json_type({meta},'$.native_retry_advised')='true'
        OR (json_type({meta},'$.capacity_retry_count')='integer' AND json_extract({meta},'$.capacity_retry_count')>0)
        THEN 1 ELSE 0 END"""
    valid = " AND ".join(
        f"json_type({meta},'$.upstream_usage.{key}')='integer' AND json_extract({meta},'$.upstream_usage.{key}')>=0"
        for key in ("input_tokens", "output_tokens", "total_tokens"))
    compact = (f"{prefix}kind='compaction' AND {prefix}method='POST' AND {prefix}status=200 "
               f"AND {prefix}state IN ('streaming','complete') AND {valid}")
    return ("1", active, f"{prefix}capture_owner='existing_exit' AND {active}", protected,
            f"CASE WHEN {compact} THEN 1 ELSE 0 END",
            f"CASE WHEN {compact} THEN json_extract({meta},'$.upstream_usage.input_tokens') ELSE 0 END")


def installed(db):
    return db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='packet_rollups'").fetchone() is not None


def initialize(db):
    # Called under the index initialization transaction. Other connections,
    # including an older worker during handover, update the same counters.
    if installed(db):
        return
    db.execute("""CREATE TABLE packet_rollups (
        thread TEXT NOT NULL, kind TEXT NOT NULL, status_key TEXT NOT NULL, is_get INTEGER NOT NULL,
        requests INTEGER NOT NULL, active INTEGER NOT NULL, observed INTEGER NOT NULL,
        protected INTEGER NOT NULL, samples INTEGER NOT NULL, tokens INTEGER NOT NULL,
        PRIMARY KEY (thread,kind,status_key,is_get)) WITHOUT ROWID""")
    columns = ",".join(_KEYS + _COUNTERS)
    totals = ",".join(f"sum({expr})" for expr in _contribution(""))
    db.execute(f"""INSERT INTO packet_rollups ({columns})
        SELECT thread, kind, status_key, method='GET', {totals} FROM packet_summaries
        GROUP BY thread, kind, status_key, method='GET'""")
    increments = ",".join(f"{key}={key}+excluded.{key}" for key in _COUNTERS)
    db.execute(f"""CREATE TRIGGER packet_rollup_insert AFTER INSERT ON packet_summaries BEGIN
        INSERT INTO packet_rollups ({columns})
        VALUES (NEW.thread, NEW.kind, NEW.status_key, NEW.method='GET', {','.join(_contribution('NEW.'))})
        ON CONFLICT DO UPDATE SET {increments};
    END""")
    match = "thread=OLD.thread AND kind=OLD.kind AND status_key=OLD.status_key AND is_get=(OLD.method='GET')"
    decrements = ",".join(f"{key}={key}-({expr})" for key, expr in zip(_COUNTERS, _contribution("OLD.")))
    db.execute(f"""CREATE TRIGGER packet_rollup_delete AFTER DELETE ON packet_summaries BEGIN
        UPDATE packet_rollups SET {decrements} WHERE {match};
        DELETE FROM packet_rollups WHERE {match} AND requests=0;
    END""")


def statistics(db):
    # Each session has equal weight, including sessions with many compactions.
    row = db.execute("""WITH counters AS (
        SELECT nullif(trim(thread),'') AS session, sum(requests) AS n, sum(protected) AS protected,
               sum(samples) AS samples, sum(tokens) AS tokens
        FROM packet_rollups GROUP BY nullif(trim(thread),''))
        SELECT coalesce(sum(n),0) AS recorded_requests, coalesce(sum(protected),0) AS protected_requests,
               count(session) AS recorded_sessions,
               (SELECT min(created) FROM packet_summaries) AS first_recorded_at,
               (SELECT max(created) FROM packet_summaries) AS last_recorded_at,
               coalesce(sum(samples),0) AS compaction_samples,
               avg(CASE WHEN session IS NOT NULL AND samples>0 THEN 1.0*tokens/samples END)
                   AS average_compact_input_tokens
        FROM counters""").fetchone()
    return dict(row)


def visible_sessions(db, *, sidebar=False):
    # Look up only the latest retained row per session via packet_summary_thread.
    # A late write, deletion or reclassification can all change the latest row.
    order = "g.thread" if sidebar else "s.id DESC"
    return db.execute(f"""WITH groups AS (
        SELECT thread, sum(requests) AS n, sum(active)>0 AS in_flight
        FROM packet_rollups WHERE is_get=0 GROUP BY thread)
        SELECT g.thread, g.n, s.created, g.in_flight
        FROM groups g JOIN packet_summaries s ON s.rowid=(
            SELECT rowid FROM packet_summaries WHERE thread=g.thread AND method!='GET'
            ORDER BY created DESC,id DESC LIMIT 1)
        ORDER BY s.created DESC,{order}""").fetchall()


def filter_options(db):
    kinds, statuses = set(), set()
    for kind, status in db.execute("SELECT DISTINCT kind,status_key FROM packet_rollups WHERE is_get=0"):
        kinds.add(kind)
        statuses.add(status)
    return {"kinds": sorted(kinds), "statuses": sorted(statuses),
            "threads": [row[0] for row in visible_sessions(db)]}
