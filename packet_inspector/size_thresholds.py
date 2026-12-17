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


def _extra_reserve(compression_margin, overflow_count):
    # Preserve the existing compression curve even as prediction moves later.
    return compression_margin * min(2, overflow_count) // 2


def auto_zstd_threshold(budget_bytes, overflow_count=0, *, image_request=False):
    if not image_request and budget_bytes <= HIGH_ONLY_MAX_BYTES:
        return 0
    start = (budget_bytes - budget_bytes // 10 if budget_bytes >= DEFAULT_BUDGET_BYTES
             else _small_budget_threshold(budget_bytes, 70, 90))
    if image_request or not overflow_count:
        return start
    return start - _extra_reserve(budget_bytes - compression_target(budget_bytes), overflow_count)


def _large_budget_reserve(budget_bytes, at_500_kb, at_1_mb):
    """Interpolate bytes of headroom from 500 KB to 1 MB, then hold constant."""
    span = DEFAULT_BUDGET_BYTES - PREDICTION_BREAKPOINT_BYTES
    offset = min(budget_bytes, DEFAULT_BUDGET_BYTES) - PREDICTION_BREAKPOINT_BYTES
    return at_500_kb + (at_1_mb - at_500_kb) * offset // span


def trigger_threshold(budget_bytes, overflow_count=0):
    """Final upload size that requests native compaction on an eligible turn."""
    if not overflow_count:
        if budget_bytes <= PREDICTION_BREAKPOINT_BYTES:
            return budget_bytes - min(budget_bytes // 10, 25_000)
        return budget_bytes - _large_budget_reserve(budget_bytes, 25_000, 20_000)
    if overflow_count == 1 and budget_bytes > PREDICTION_BREAKPOINT_BYTES:
        return budget_bytes - _large_budget_reserve(budget_bytes, 75_000, 50_000)
    # Smaller budgets after one overflow and all budgets after two keep
    # the existing thresholds tied to the compression margin.
    target = compression_target(budget_bytes)
    return target - _extra_reserve(budget_bytes - target, overflow_count)
