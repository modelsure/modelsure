"""The statistics behave as their docstrings promise."""

from __future__ import annotations

import pytest

from modelsure.eval.baseline import stats


def test_all_agree_on_enough_cases_is_a_switch() -> None:
    interval = stats.bootstrap_interval([0] * 150, margin_pts=5)
    assert interval.mean_pts == 0
    assert -5 < interval.low_pts < 0 < interval.high_pts
    assert stats.verdict_for(interval.low_pts, interval.high_pts, 5) == "switch"


def test_all_agree_on_few_cases_is_not_enough_evidence() -> None:
    interval = stats.bootstrap_interval([0] * 40, margin_pts=5)
    assert stats.verdict_for(interval.low_pts, interval.high_pts, 5) == "not_enough_evidence"


def test_many_failures_is_dont_switch() -> None:
    scores = [-1] * 40 + [0] * 100
    interval = stats.bootstrap_interval(scores, margin_pts=5)
    assert interval.mean_pts == pytest.approx(-100 * 40 / 140)
    assert interval.high_pts < -5
    assert stats.verdict_for(interval.low_pts, interval.high_pts, 5) == "dont_switch"
    assert interval.p_noninferior > 0.9


def test_interval_is_reproducible_for_a_seed() -> None:
    scores = [1, 0, -1, 0, 0, 1] * 20
    assert stats.bootstrap_interval(scores, margin_pts=5, seed=4) == stats.bootstrap_interval(
        scores, margin_pts=5, seed=4
    )


def test_verdict_rule_matches_the_contract() -> None:
    assert stats.verdict_for(-4.9, 3, 5) == "switch"
    assert stats.verdict_for(-9, -5.1, 5) == "dont_switch"
    assert stats.verdict_for(-6, 1, 5) == "not_enough_evidence"


def test_early_verdict_waits_for_enough_cases_and_a_clear_answer() -> None:
    assert stats.early_verdict([-1] * 30, margin_pts=5, min_cases=20) is None
    assert stats.early_verdict([-1] * 30 + [0] * 45, margin_pts=5, min_cases=20) == "dont_switch"
    assert (
        stats.early_verdict([0] * 25 + [-1] * 3 + [1] * 2 + [0] * 20, margin_pts=5, min_cases=20)
        is None
    )


def test_benjamini_hochberg() -> None:
    assert stats.benjamini_hochberg([0.001, 0.04, 0.03, 0.5], q=0.05) == [True, False, False, False]
    assert stats.benjamini_hochberg([0.01, 0.02, 0.03], q=0.05) == [True, True, True]
    level, rejected = stats.fdr_level([0.01, 0.02, 0.03], q=0.05)
    assert rejected == 3 and level == pytest.approx(0.95)
    assert stats.fdr_level([0.5, 0.6], q=0.05) == (pytest.approx(0.975), 0)


def test_percentile_is_nearest_rank() -> None:
    assert stats.percentile([], 50) is None
    assert stats.percentile([10, 20, 30, 40], 50) == 20
    assert stats.percentile(list(range(1, 101)), 95) == 95
