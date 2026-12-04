"""The baseline evaluation engine: standard, small and documented.

It exists so ModelSure works end to end out of the box, and as the reference for the
:class:`~modelsure.eval.Engine` interface. Each step's method and its reasoning are in the
docstring of the module that does it: :mod:`.freeze`, :mod:`.checks`, :mod:`.pairwise`,
:mod:`.stats` and :mod:`.runner`.
"""

from __future__ import annotations

import statistics
from collections.abc import Sequence

from modelsure import __version__
from modelsure.eval.baseline.freeze import freeze_benchmark
from modelsure.eval.baseline.runner import Progress, RunFailed, measure_noise_floor, run_benchmark
from modelsure.eval.types import (
    Benchmark,
    Contender,
    Estimate,
    JudgeChoice,
    ModelTarget,
    NoiseFloor,
    RunOptions,
    RunResult,
    StoredRequest,
    WorkloadInfo,
)
from modelsure.providers import ClientPool

ASSUMED_DISAGREEMENT = 0.3
"""Share of cases expected to need the judge, for estimates. Real runs are usually lower."""


class BaselineEngine:
    """Implements :class:`modelsure.eval.Engine`."""

    name = "baseline"
    version = __version__

    def freeze_benchmark(
        self,
        workload: WorkloadInfo,
        requests: Sequence[StoredRequest],
        *,
        version: int,
        target_cases: int,
        margin_pts: float,
        created_at: str,
    ) -> Benchmark:
        return freeze_benchmark(
            workload,
            requests,
            version=version,
            target_cases=target_cases,
            margin_pts=margin_pts,
            created_at=created_at,
            engine=self.name,
        )

    def estimate(self, bench: Benchmark, contender: Contender, *, judge: JudgeChoice) -> Estimate:
        """Price a run from the current model's recorded token counts.

        The range is wide on purpose (−30% to +50%): a different model can write much longer or
        shorter answers than the current one, and we have not called it yet.
        """
        cases = bench.cases
        target = contender.target
        calls_cost = sum(
            target.cost(c.baseline.input_tokens, c.baseline.output_tokens) for c in cases
        )
        judged = round(len(cases) * ASSUMED_DISAGREEMENT) if judge.target else 0
        judge_cost = 0.0
        if judge.target and cases:
            mean_in = statistics.fmean(c.baseline.input_tokens for c in cases)
            mean_out = statistics.fmean(c.baseline.output_tokens for c in cases)
            judge_cost = 2 * judged * judge.target.cost(int(mean_in + 2 * mean_out + 200), 2)
        latencies = [c.baseline.total_ms for c in cases if c.baseline.total_ms]
        per_call_ms = statistics.median(latencies) if latencies else 2000.0
        waves = (len(cases) + 2 * judged) / max(1, target.max_concurrency)
        usd = calls_cost + judge_cost
        return Estimate(
            calls=len(cases) + 2 * judged,
            usd=round(usd, 4),
            usd_low=round(usd * 0.7, 4),
            usd_high=round(usd * 1.5, 4),
            minutes=round(waves * per_call_ms / 60_000, 1),
        )

    async def run(
        self,
        bench: Benchmark,
        contender: Contender,
        *,
        judge: JudgeChoice,
        clients: ClientPool,
        options: RunOptions,
        baseline: ModelTarget | None = None,
        progress: Progress | None = None,
    ) -> RunResult:
        return await run_benchmark(
            bench,
            contender,
            judge=judge,
            clients=clients,
            options=options,
            baseline_target=baseline,
            progress=progress,
        )

    async def noise_floor(
        self,
        bench: Benchmark,
        baseline: Contender,
        *,
        clients: ClientPool,
        cases: int,
        seed: int = 0,
    ) -> NoiseFloor:
        return await measure_noise_floor(bench, baseline, clients=clients, cases=cases, seed=seed)


__all__ = ["BaselineEngine", "RunFailed"]
