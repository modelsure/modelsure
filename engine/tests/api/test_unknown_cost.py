"""A model with no known price says so (`price_known: false`) and never ranks as cheaper."""

from __future__ import annotations

from typing import Any

from modelsure.api.results import Results
from modelsure.contract import contender_to_contract


def run(run_id: str, contender: str, delta: float, *, quality: float = 0.0) -> dict[str, Any]:
    return {
        "id": run_id,
        "bench_id": "b1",
        "contender_id": contender,
        "verdict": "switch",
        "cost_delta_pct": delta,
        "quality_diff_pts": quality,
        "price_known": run_id != "unpriced",
    }


def results(*runs: dict[str, Any]) -> Results:
    table = object.__new__(Results)
    table.runs = list(runs)
    table.unpriced = {r["id"] for r in runs if not r["price_known"]}
    table.slow = set()
    table.bench_workload = {"b1": "w1"}
    table.allowed = None
    return table


def test_an_unknown_cost_is_never_ranked_first() -> None:
    # The unpriced run's placeholder 0% would sort ahead of +5% and of a better quality score.
    table = results(
        run("unpriced", "mystery-model", 0.0, quality=3.0),
        run("priced", "known-model", 5.0),
    )
    ranked = table.ranked("w1")
    assert [r["id"] for r in ranked] == ["priced", "unpriced"]
    assert table.recommended("w1") is None  # +5% is not cheaper; the unknown one is not offered.


def test_an_unknown_cost_is_never_recommended_as_cheaper() -> None:
    table = results(run("unpriced", "mystery-model", -90.0), run("priced", "known-model", -10.0))
    assert table.ranked("w1")[0]["id"] == "priced"
    best = table.recommended("w1")
    assert best is not None and best["id"] == "priced"


def test_contenders_say_whether_their_price_is_known() -> None:
    row = {
        "id": "c1",
        "role": "contender",
        "label": "Mystery",
        "model_id": "mystery-model",
        "provider": "self_hosted",
        "endpoint": "local",
        "settings": {},
        "input_price_per_m": None,
        "output_price_per_m": None,
        "price_source": "unknown",
    }
    unknown = contender_to_contract(row)
    assert unknown["price_known"] is False
    assert unknown["input_price_per_m"] == 0.0
    known = contender_to_contract(
        {**row, "input_price_per_m": 1.0, "output_price_per_m": 2.0, "price_source": "verified"}
    )
    assert known["price_known"] is True
