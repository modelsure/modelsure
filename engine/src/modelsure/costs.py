"""The cost change of a finished run, at today's prices.

A run stores the tokens both models used on the cases it compared. The cost change is worked out
from those tokens and the prices known now, so a price added after the run (a self-hosting cost,
a negotiated rate) is reflected, and a run made before any price was known is never shown as
"0%". When either price is still unknown the answer is ``None``: callers say "unknown".
"""

from __future__ import annotations

from typing import Any

from modelsure.config import ConfigError, Settings
from modelsure.providers import PriceCatalogue
from modelsure.store import Row, Store
from modelsure.worker.targets import contender_from_row, current_model_target


class RunCosts:
    """Cost changes for one organisation's runs. Build one per request or command."""

    def __init__(
        self, store: Store, settings: Settings, catalogue: PriceCatalogue, org_id: str
    ) -> None:
        self.store, self.settings, self.catalogue, self.org_id = store, settings, catalogue, org_id
        self._contenders: dict[str, Row | None] = {}
        self._benches: dict[str, Row | None] = {}
        self._workloads: dict[str, Row | None] = {}

    def delta_pct(self, run: Row) -> float | None:
        """Percent change in cost per request against the current model, or None if unknown."""
        result: dict[str, Any] = run.get("result") or {}
        stored = result.get("cost_delta_pct")
        prices = self._prices(run)
        if prices is None:
            return stored if isinstance(stored, int | float) else None
        (c_in, c_out), (b_in, b_out) = prices
        tokens = result.get("tokens") or {}
        base = self._baseline_tokens(run, result)
        if base is None:
            return stored if isinstance(stored, int | float) else None
        contender = (int(tokens.get("input_total", 0)) * c_in) + (
            int(tokens.get("output_total", 0)) * c_out
        )
        baseline = base[0] * b_in + base[1] * b_out
        if baseline <= 0:
            return None
        return round(100 * (contender / baseline - 1), 1)

    def priced(self, run: Row) -> bool:
        """Whether both the model tested and the current model have a price now."""
        return self._prices(run) is not None

    def _prices(self, run: Row) -> tuple[tuple[float, float], tuple[float, float]] | None:
        contender = self._contender(run["contender_id"])
        bench = self._bench(run["benchmark_id"])
        if contender is None or bench is None:
            return None
        workload = self._workload(bench["workload_id"])
        model = (bench["summary"] or {}).get("baseline_model") or (workload or {}).get(
            "baseline_model"
        )
        if not model:
            return None
        try:
            tested = contender_from_row(self.settings, self.catalogue, contender).target
            current = current_model_target(
                self.settings, self.catalogue, model, (workload or {}).get("baseline_provider")
            )
        except ConfigError:
            return None
        if not tested.priced or not current.priced:
            return None
        return (
            (tested.input_price_per_m or 0.0, tested.output_price_per_m or 0.0),
            (current.input_price_per_m or 0.0, current.output_price_per_m or 0.0),
        )

    def _baseline_tokens(self, run: Row, result: dict[str, Any]) -> tuple[int, int] | None:
        recorded = result.get("baseline_tokens")
        if recorded:
            return int(recorded["input_total"]), int(recorded["output_total"])
        bench = self._bench(run["benchmark_id"])
        totals = ((bench or {}).get("summary") or {}).get("baseline_tokens")
        if not bench or not totals or not bench["case_count"]:
            return None
        share = int(result.get("n") or 0) / bench["case_count"]
        return round(totals["input_total"] * share), round(totals["output_total"] * share)

    def _contender(self, contender_id: str) -> Row | None:
        if contender_id not in self._contenders:
            self._contenders[contender_id] = self.store.get_contender(self.org_id, contender_id)
        return self._contenders[contender_id]

    def _bench(self, bench_id: str) -> Row | None:
        if bench_id not in self._benches:
            self._benches[bench_id] = self.store.get_benchmark(self.org_id, bench_id)
        return self._benches[bench_id]

    def _workload(self, workload_id: str) -> Row | None:
        if workload_id not in self._workloads:
            self._workloads[workload_id] = self.store.get_workload(self.org_id, workload_id)
        return self._workloads[workload_id]
