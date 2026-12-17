"""Byte thresholds for automatic transport compression and size protection."""

SMALL_BUDGET_BYTES = 100_000
DEFAULT_BUDGET_BYTES = 1_000_000
TOKEN_HEADROOM_BYTES = 50_000
MIN_BUDGET_BYTES = TOKEN_HEADROOM_BYTES + 1


def _small_budget_threshold(budget_bytes, small_percent, default_percent):
    """Interpolate percentages, reserving at most the space used at 1 MB."""
    span = DEFAULT_BUDGET_BYTES - SMALL_BUDGET_BYTES
    offset = max(0, budget_bytes - SMALL_BUDGET_BYTES)
    # Floor the reserved bytes so a fractional threshold rounds up to a whole byte.
    remaining = (100 - small_percent) * span - (default_percent - small_percent) * offset
    headroom = budget_bytes * remaining // (100 * span)
    max_headroom = DEFAULT_BUDGET_BYTES * (100 - default_percent) // 100
    return budget_bytes - min(headroom, max_headroom)


def auto_zstd_threshold(budget_bytes):
    if budget_bytes >= DEFAULT_BUDGET_BYTES:
        return budget_bytes - budget_bytes // 10
    return _small_budget_threshold(budget_bytes, 70, 90)


def trigger_threshold(budget_bytes):
    if budget_bytes >= DEFAULT_BUDGET_BYTES:
        return budget_bytes - TOKEN_HEADROOM_BYTES
    return _small_budget_threshold(budget_bytes, 80, 95)
