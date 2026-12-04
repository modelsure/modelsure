"""Small, honest statistics for paired comparisons. Pure functions, no I/O.

Scoring (the contract in types.ts): each case scores ``+1`` when the new model was judged better,
``-1`` when judged worse or when it failed a check the current model passed, and ``0`` when the
answers agree or the judge called a tie. The quality difference is ``100 × mean score`` points.

Choices, and why:

* **Paired bootstrap.** Both models answer the same cases, so resampling cases (not models)
  keeps the pairing and makes no assumption about the score distribution.
* **One pseudo-case each way.** Before resampling we add one ``+1`` and one ``-1``. Without it,
  50 cases that all agree give an interval of exactly ``[0, 0]`` and a confident "switch" from
  very little evidence. The pair is centred, so it does not move the estimate, only widens the
  interval when data is thin, much like adding pseudo-counts to a proportion.
* **Non-inferiority.** We ask "is the new model no more than ``margin`` points worse?", not "is it
  identical?". ``switch`` needs the whole interval above ``-margin``; ``dont_switch`` needs the
  whole interval below it; anything else is ``not_enough_evidence``.
* **Looking early costs confidence.** Early stopping checks at a stricter level (99%) so that
  peeking every 25 cases does not inflate the error rate much beyond the nominal 5%.
"""

from __future__ import annotations

import math
import random
from collections.abc import Sequence
from dataclasses import dataclass

from modelsure.eval.types import Verdict

EARLY_STOP_LEVEL = 0.99


@dataclass(frozen=True)
class Interval:
    mean_pts: float
    low_pts: float
    high_pts: float
    level: float
    p_noninferior: float


def bootstrap_interval(
    scores: Sequence[int],
    *,
    margin_pts: float,
    level: float = 0.95,
    samples: int = 2000,
    seed: int = 0,
) -> Interval:
    """Percentile bootstrap interval for ``100 × mean(scores)``, with the pseudo-case pair.

    ``p_noninferior`` is the one-sided bootstrap p-value for "worse by at least ``margin``":
    the share of resampled means at or below ``-margin``, with the usual ``+1`` correction.
    """
    n = len(scores)
    mean_pts = 100.0 * sum(scores) / n if n else 0.0
    padded = [*scores, 1, -1]
    size = len(padded)
    rng = random.Random(seed)
    means = sorted(100.0 * sum(rng.choices(padded, k=size)) / size for _ in range(samples))
    alpha = 1.0 - level
    low = means[max(0, math.floor(alpha / 2 * samples))]
    high = means[min(samples - 1, math.ceil((1 - alpha / 2) * samples) - 1)]
    at_or_below = sum(1 for m in means if m <= -margin_pts)
    return Interval(
        mean_pts=mean_pts,
        low_pts=low,
        high_pts=high,
        level=level,
        p_noninferior=(at_or_below + 1) / (samples + 1),
    )


def verdict_for(low_pts: float, high_pts: float, margin_pts: float) -> Verdict:
    """The rule from types.ts: ``ci_low ≥ -margin`` → switch, ``ci_high < -margin`` → don't."""
    if low_pts >= -margin_pts:
        return "switch"
    if high_pts < -margin_pts:
        return "dont_switch"
    return "not_enough_evidence"


def early_verdict(
    scores: Sequence[int], *, margin_pts: float, min_cases: int, samples: int = 1000, seed: int = 0
) -> Verdict | None:
    """A verdict clear enough at the stricter early-stop level, else ``None`` to keep going."""
    if len(scores) < max(min_cases, 50):
        return None
    interval = bootstrap_interval(
        scores, margin_pts=margin_pts, level=EARLY_STOP_LEVEL, samples=samples, seed=seed
    )
    verdict = verdict_for(interval.low_pts, interval.high_pts, margin_pts)
    return None if verdict == "not_enough_evidence" else verdict


def benjamini_hochberg(p_values: Sequence[float], q: float) -> list[bool]:
    """Which hypotheses BH rejects at false discovery rate ``q``, in input order."""
    m = len(p_values)
    order = sorted(range(m), key=lambda i: p_values[i])
    cutoff = 0
    for rank, index in enumerate(order, start=1):
        if p_values[index] <= rank * q / m:
            cutoff = rank
    rejected = [False] * m
    for rank, index in enumerate(order, start=1):
        rejected[index] = rank <= cutoff
    return rejected


def fdr_level(p_values: Sequence[float], q: float) -> tuple[float, int]:
    """The FCR-adjusted interval level ``1 − max(R, 1)·q/M`` and ``R``, as types.ts describes.

    Recompute each cell's interval at this level (its scores are in ``Run.outcomes``) to get
    intervals that stay honest across every cell of a comparison table.
    """
    m = len(p_values)
    if m == 0:
        return 1.0 - q, 0
    rejected = sum(benjamini_hochberg(p_values, q))
    return 1.0 - max(rejected, 1) * q / m, rejected


def percentile(values: Sequence[float], pct: float) -> float | None:
    """Nearest-rank percentile: always one of the observed values, never interpolated."""
    if not values:
        return None
    ordered = sorted(values)
    rank = max(1, math.ceil(pct / 100 * len(ordered)))
    return ordered[min(rank, len(ordered)) - 1]
