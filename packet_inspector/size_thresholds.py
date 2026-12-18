"""Byte thresholds for automatic transport compression and size protection."""

SMALL_BUDGET_BYTES = 100_000
DEFAULT_BUDGET_BYTES = 1_000_000
MIN_BUDGET_BYTES = 50_001
HIGH_ONLY_MAX_BYTES = 150_000
SKIP_FAST_MAX_BYTES = 500_000


def _small_budget_threshold(budget_bytes, small_percent, default_percent):
    """Interpolate percentages, reserving at most the space used at 1 MB."""
    span = DEFAULT_BUDGET_BYTES - SMALL_BUDGET_BYTES
    offset = max(0, budget_bytes - SMALL_BUDGET_BYTES)
    # Floor the reserved bytes so a fractional threshold rounds up to a whole byte.
    remaining = (100 - small_percent) * span - (default_percent - small_percent) * offset
    headroom = budget_bytes * remaining // (100 * span)
    max_headroom = DEFAULT_BUDGET_BYTES * (100 - default_percent) // 100
    return budget_bytes - min(headroom, max_headroom)


def compression_target(budget_bytes):
    """Keep the original fast-to-high zstd threshold and reference image target."""
    if budget_bytes >= DEFAULT_BUDGET_BYTES:
        return budget_bytes - 50_000
    return _small_budget_threshold(budget_bytes, 80, 95)


def overflow_target(budget_bytes):
    """Plan the smallest safe prefix with 10% to 5% headroom for the next turn."""
    if budget_bytes >= DEFAULT_BUDGET_BYTES:
        return budget_bytes * 95 // 100
    return _small_budget_threshold(budget_bytes, 90, 95)


def auto_zstd_threshold(budget_bytes):
    if budget_bytes <= HIGH_ONLY_MAX_BYTES:
        return 0
    if budget_bytes >= DEFAULT_BUDGET_BYTES:
        return budget_bytes - budget_bytes // 10
    return _small_budget_threshold(budget_bytes, 70, 90)


def prediction_bounds(budget_bytes):
    """Earliest and latest next-packet sizes eligible for a signal."""
    headroom = budget_bytes // 10
    return budget_bytes - min(headroom, 40_000), budget_bytes - min(headroom, 20_000)


def prediction_target(budget_bytes):
    """Allow 1% for two-turn forecast error, capped at 10 decimal KB."""
    return budget_bytes - min(budget_bytes // 100, 10_000)


def trigger_threshold(budget_bytes, growth_bytes=None):
    """Apply the safety margin only to a two-turn estimate, then clamp once."""
    if growth_bytes is None:
        return budget_bytes - min(budget_bytes // 10, 30_000)
    lower, upper = prediction_bounds(budget_bytes)
    return min(upper, max(lower, prediction_target(budget_bytes) - growth_bytes))


def tool_return_reserve(budget_bytes, calls):
    """Typical incremental tool output; unusually large results share the safety margin."""
    return min(budget_bytes // 20, 800 * calls)
