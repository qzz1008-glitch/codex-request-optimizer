"""Byte thresholds for automatic transport compression and size protection."""

SMALL_BUDGET_BYTES = 100_000
DEFAULT_BUDGET_BYTES = 1_000_000
MIN_BUDGET_BYTES = 50_001
PREDICTION_BREAKPOINT_BYTES = 500_000
# Ordinary Responses only. Image requests have their own automatic level.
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


def auto_zstd_threshold(budget_bytes, *, image_request=False):
    if not image_request and budget_bytes <= HIGH_ONLY_MAX_BYTES:
        return 0
    if budget_bytes >= DEFAULT_BUDGET_BYTES:
        return budget_bytes - budget_bytes // 10
    return _small_budget_threshold(budget_bytes, 70, 90)


def trigger_threshold(budget_bytes):
    """Prediction always uses the transport size before prefix substitution."""
    if budget_bytes <= PREDICTION_BREAKPOINT_BYTES:
        return budget_bytes - min(budget_bytes // 10, 25_000)
    span = DEFAULT_BUDGET_BYTES - PREDICTION_BREAKPOINT_BYTES
    reserve = 20_000 + 5_000 * max(0, DEFAULT_BUDGET_BYTES - budget_bytes) // span
    return budget_bytes - reserve
