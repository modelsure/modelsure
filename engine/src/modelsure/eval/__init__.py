"""Evaluation: the stable interface between ModelSure and whatever engine judges the models.

An engine freezes benchmarks, estimates and runs comparisons, and measures the noise floor. It
receives plain data (:mod:`modelsure.eval.types`) and a pool of model clients; it never touches
the database. Engines are found through the ``modelsure.engines`` entry point group, so a
different engine is a package install and one setting (``engine: <name>``) away.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from importlib.metadata import entry_points
from typing import Protocol, runtime_checkable

from modelsure.eval.judge import select_judge
from modelsure.eval.types import (
    BenchCase,
    Benchmark,
    CaseResult,
    CheckSpec,
    Contender,
    Estimate,
    JudgeChoice,
    JudgeTier,
    ModelTarget,
    NoiseFloor,
    Output,
    RunOptions,
    RunResult,
    StoredRequest,
    Verdict,
    WorkloadInfo,
)
from modelsure.providers import ClientPool

ENTRY_POINT_GROUP = "modelsure.engines"


@runtime_checkable
class Engine(Protocol):
    """What ModelSure needs from an evaluation engine."""

    name: str
    version: str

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
        """Choose and freeze cases from stored traffic. Must return a sealed benchmark."""
        ...

    def estimate(self, bench: Benchmark, contender: Contender, *, judge: JudgeChoice) -> Estimate:
        """Predict calls, cost and time before anything is spent."""
        ...

    async def run(
        self,
        bench: Benchmark,
        contender: Contender,
        *,
        judge: JudgeChoice,
        clients: ClientPool,
        options: RunOptions,
        baseline: ModelTarget | None = None,
        progress: Callable[[int, int], None] | None = None,
    ) -> RunResult:
        """Compare ``contender`` with the current model on ``bench``."""
        ...

    async def noise_floor(
        self,
        bench: Benchmark,
        baseline: Contender,
        *,
        clients: ClientPool,
        cases: int,
        seed: int = 0,
    ) -> NoiseFloor:
        """Compare the current model with itself, to show how much it varies on its own."""
        ...


class EngineNotFound(LookupError):
    """No installed engine has the configured name."""


def load_engine(name: str = "baseline") -> Engine:
    """The engine registered under ``name`` in the ``modelsure.engines`` entry point group."""
    for entry in entry_points(group=ENTRY_POINT_GROUP):
        if entry.name == name:
            engine: Engine = entry.load()()
            return engine
    if name == "baseline":
        from modelsure.eval.baseline import BaselineEngine

        return BaselineEngine()
    installed = ", ".join(sorted(e.name for e in entry_points(group=ENTRY_POINT_GROUP))) or "none"
    raise EngineNotFound(
        f"No evaluation engine named '{name}' is installed (installed: {installed})."
    )


__all__ = [
    "ENTRY_POINT_GROUP",
    "BenchCase",
    "Benchmark",
    "CaseResult",
    "CheckSpec",
    "Contender",
    "Engine",
    "EngineNotFound",
    "Estimate",
    "JudgeChoice",
    "JudgeTier",
    "ModelTarget",
    "NoiseFloor",
    "Output",
    "RunOptions",
    "RunResult",
    "StoredRequest",
    "Verdict",
    "WorkloadInfo",
    "load_engine",
    "select_judge",
]
