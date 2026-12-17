"""Byte thresholds for automatic transport compression and size protection."""

SMALL_BUDGET_BYTES = 100_000
DEFAULT_BUDGET_BYTES = 1_000_000
TOKEN_HEADROOM_BYTES = 50_000
MIN_BUDGET_BYTES = TOKEN_HEADROOM_BYTES + 1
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


def _prediction_reserve(budget_bytes):
    if budget_bytes >= DEFAULT_BUDGET_BYTES:
        return TOKEN_HEADROOM_BYTES
    return budget_bytes - _small_budget_threshold(budget_bytes, 80, 95)


def _extra_reserve(reserve, overflow_count):
    # Each unsynchronized overflow adds half the initial margin, up to double.
    return reserve * min(2, overflow_count) // 2


def auto_zstd_threshold(budget_bytes, overflow_count=0, *, image_request=False):
    if not image_request and budget_bytes <= HIGH_ONLY_MAX_BYTES:
        return 0
    start = (budget_bytes - budget_bytes // 10 if budget_bytes >= DEFAULT_BUDGET_BYTES
             else _small_budget_threshold(budget_bytes, 70, 90))
    if image_request or not overflow_count:
        return start
    return start - _extra_reserve(_prediction_reserve(budget_bytes), overflow_count)


def trigger_threshold(budget_bytes, overflow_count=0):
    reserve = _prediction_reserve(budget_bytes)
    return budget_bytes - reserve - _extra_reserve(reserve, overflow_count)
