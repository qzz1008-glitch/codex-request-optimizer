"""Byte thresholds for automatic transport compression and size protection."""
from functools import lru_cache
from typing import NamedTuple

SMALL_BUDGET_BYTES = 100_000
DEFAULT_BUDGET_BYTES = 1_000_000
MIN_BUDGET_BYTES = 50_001
HIGH_ONLY_MAX_BYTES = 150_000
SKIP_FAST_MAX_BYTES = 500_000
EARLY_RESERVE = 40_000
LATE_RESERVE = 20_000


class SizeThresholds(NamedTuple):
    zstd_start: int
    retry_high_at: int | None  # None when automatic compression has no fast phase.
    image_target: int
    compact_image_limit: int
    compact_request_target: int
    overflow_target: int
    prediction_bounds: tuple[int, int]
    prediction_default: int
    prediction_target: int
    tool_reserve_limit: int

    def trigger(self, growth_bytes=None):
        if growth_bytes is None:
            return self.prediction_default
        lower, upper = self.prediction_bounds
        return min(upper, max(lower, self.prediction_target - growth_bytes))

    def tool_reserve(self, calls):
        return min(self.tool_reserve_limit, 800 * calls)


def _small_budget_threshold(budget_bytes, small_percent, default_percent):
    """Interpolate percentages, reserving at most the space used at 1 MB."""
    span = DEFAULT_BUDGET_BYTES - SMALL_BUDGET_BYTES
    offset = max(0, budget_bytes - SMALL_BUDGET_BYTES)
    # Floor the reserved bytes so a fractional threshold rounds up to a whole byte.
    remaining = (100 - small_percent) * span - (default_percent - small_percent) * offset
    headroom = budget_bytes * remaining // (100 * span)
    max_headroom = DEFAULT_BUDGET_BYTES * (100 - default_percent) // 100
    return budget_bytes - min(headroom, max_headroom)


@lru_cache(maxsize=8)
def thresholds_for(budget_bytes):
    """Share immutable byte limits across requests with the same configured budget."""
    if budget_bytes >= DEFAULT_BUDGET_BYTES:
        start = budget_bytes - budget_bytes // 10
        image = budget_bytes - 50_000
        overflow = budget_bytes * 95 // 100
    else:
        start = 0 if budget_bytes <= HIGH_ONLY_MAX_BYTES else _small_budget_threshold(budget_bytes, 70, 90)
        image = _small_budget_threshold(budget_bytes, 80, 95)
        overflow = _small_budget_threshold(budget_bytes, 90, 95)

    # Use the midpoint of the reserves before applying the small-budget cap.
    def line(reserve):
        return budget_bytes - min(budget_bytes // 10, reserve)

    return SizeThresholds(
        zstd_start=start,
        retry_high_at=budget_bytes - 50_000 if budget_bytes > SKIP_FAST_MAX_BYTES else None,
        image_target=image,
        compact_image_limit=budget_bytes // 2,
        compact_request_target=budget_bytes * 85 // 100,
        overflow_target=overflow,
        prediction_bounds=(line(EARLY_RESERVE), line(LATE_RESERVE)),
        prediction_default=line((EARLY_RESERVE + LATE_RESERVE) // 2),
        prediction_target=budget_bytes - min(budget_bytes // 100, 10_000),
        tool_reserve_limit=budget_bytes // 20,
    )
