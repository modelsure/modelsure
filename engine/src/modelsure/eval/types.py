"""Plain data passed into and out of an evaluation engine.

Nothing here touches the database or the network, so an engine can be swapped, tested and run
anywhere (including inside a customer's own network) with only these shapes in common.
Field names follow ``fixtures/types.ts`` wherever the two meet.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, field, replace
from typing import Any, Literal

from modelsure.store.ids import canonical_json, sha256_hex

Verdict = Literal["switch", "dont_switch", "not_enough_evidence"]
JudgeTier = Literal["third_family", "open_weight", "cloud_trial"]
Outcome = Literal["agree", "better", "worse", "tie", "check_fail", "rule_fail"]

OUTCOME_CHARS: dict[str, str] = {
    "agree": "0",
    "better": "+",
    "worse": "-",
    "tie": "=",
    "check_fail": "x",
    "rule_fail": "r",
}
"""One character per case in ``Run.outcomes``, as documented in types.ts."""


@dataclass(frozen=True)
class Output:
    """What a model answered, with the tokens and time it took."""

    content: str | None
    tool_calls: list[dict[str, Any]] | None = None
    input_tokens: int = 0
    output_tokens: int = 0
    reasoning_tokens: int = 0
    first_token_ms: float | None = None
    total_ms: float | None = None
    finish_reason: str | None = None

    @property
    def is_empty(self) -> bool:
        return not (self.content or "").strip() and not self.tool_calls

    @staticmethod
    def from_json(data: dict[str, Any]) -> Output:
        return Output(**data)


@dataclass(frozen=True)
class CheckSpec:
    """A deterministic check inferred from the current model's answers when freezing."""

    id: str
    kind: Literal["deterministic", "agreement", "rule"]
    description: str
    plain_name: str
    short_name: str
    spec: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class BenchCase:
    """One frozen request: the exact conversation, and what the current model said."""

    id: str
    index: int
    stratum: str
    messages: list[dict[str, Any]]
    tools: list[dict[str, Any]] | None
    params: dict[str, Any]
    baseline: Output
    source_request_id: str | None
    input_hash: str

    @staticmethod
    def from_json(data: dict[str, Any]) -> BenchCase:
        return BenchCase(**{**data, "baseline": Output.from_json(data["baseline"])})


@dataclass(frozen=True)
class Benchmark:
    """A frozen, versioned set of cases. ``lock_hash`` covers everything else in it."""

    id: str
    workload_id: str
    version: int
    created_at: str
    system_prompt: str
    tools: list[dict[str, Any]] | None
    cases: tuple[BenchCase, ...]
    strata: list[dict[str, Any]]
    checks: tuple[CheckSpec, ...]
    margin_pts: float
    critical: bool
    baseline_model: str
    baseline_provider: str | None
    streaming: bool
    engine: str
    lock_hash: str = ""

    def content(self) -> dict[str, Any]:
        """Everything the lock hash covers, as JSON-ready data."""
        data = asdict(self)
        data.pop("lock_hash")
        return data

    def compute_hash(self) -> str:
        return sha256_hex(canonical_json(self.content()))

    def sealed(self) -> Benchmark:
        """A copy with ``lock_hash`` filled in."""
        return replace(self, lock_hash=self.compute_hash())

    def verify(self) -> None:
        """Refuse to use a benchmark whose content no longer matches its lock hash."""
        if self.compute_hash() != self.lock_hash:
            raise ValueError(
                f"Benchmark {self.id} does not match its lock hash. It was changed after it was "
                "frozen; build a new version instead."
            )

    def to_json(self) -> dict[str, Any]:
        return {**self.content(), "lock_hash": self.lock_hash}

    @staticmethod
    def from_json(data: dict[str, Any]) -> Benchmark:
        return Benchmark(
            **{
                **data,
                "cases": tuple(BenchCase.from_json(c) for c in data["cases"]),
                "checks": tuple(CheckSpec(**c) for c in data["checks"]),
            }
        )


@dataclass(frozen=True)
class StoredRequest:
    """One stored request and its body, as handed to the freezer by the worker."""

    id: str
    ts: str
    input_tokens: int
    output_tokens: int
    reasoning_tokens: int
    first_token_ms: float | None
    total_ms: float | None
    body: dict[str, Any]


@dataclass(frozen=True)
class WorkloadInfo:
    id: str
    critical: bool
    baseline_model: str
    baseline_provider: str | None
    streaming: bool


@dataclass(frozen=True)
class ModelTarget:
    """A model behind an OpenAI-compatible endpoint, with its prices (USD per million tokens).

    Prices are ``None`` when nobody knows them (a self-hosted model before its cost is given):
    such a target costs 0 in sums, and :attr:`priced` tells comparisons to say "unknown".
    ``request_model`` is what is sent as ``model`` when it differs from ``model_id`` (an Azure
    deployment name).
    """

    model_id: str
    base_url: str
    api_key_env: str | None = None
    provider: str | None = None
    open_weight: bool | None = None
    input_price_per_m: float | None = 0.0
    output_price_per_m: float | None = 0.0
    max_concurrency: int = 8
    timeout_s: float = 120.0
    request_model: str | None = None
    endpoint: str | None = None
    rpm: int | None = None
    tpm: int | None = None
    #: The endpoint is a LiteLLM proxy (calls through it are tagged so its logs can be dropped).
    gateway: bool = False

    @property
    def priced(self) -> bool:
        return self.input_price_per_m is not None and self.output_price_per_m is not None

    @property
    def wire_model(self) -> str:
        return self.request_model or self.model_id

    def cost(self, input_tokens: int, output_tokens: int) -> float:
        return (
            input_tokens * (self.input_price_per_m or 0.0)
            + output_tokens * (self.output_price_per_m or 0.0)
        ) / 1e6


@dataclass(frozen=True)
class Contender:
    """A model being considered, and how to call it."""

    id: str
    target: ModelTarget
    temperature: float | None = None
    max_output_tokens: int | None = None


@dataclass(frozen=True)
class JudgeChoice:
    """Which AI judge to use, or ``target=None`` with the reason none can be used."""

    target: ModelTarget | None
    tier: JudgeTier | None
    reason: str


@dataclass(frozen=True)
class RunOptions:
    ci_level: float = 0.95
    bootstrap_samples: int = 2000
    min_cases: int = 20
    early_stop: bool = True
    look_every: int = 25
    max_cases: int | None = None
    seed: int = 0


@dataclass(frozen=True)
class Estimate:
    """What a run will cost before it starts. Mirrors ``RunEstimate`` without the budget fields."""

    calls: int
    usd: float
    usd_low: float
    usd_high: float
    minutes: float


@dataclass(frozen=True)
class CaseResult:
    case_id: str
    index: int
    stratum: str
    outcome: Outcome
    failed_checks: list[str]
    judge: dict[str, Any] | None
    reason: str
    output: Output
    cost_usd: float


@dataclass(frozen=True)
class NoiseFloor:
    """The current model compared with itself. Shape matches ``Bench.noise_floor``."""

    cases: int
    outcomes: str
    disagreement_pct: float
    diff_pts: float
    ci95_low: float
    ci95_high: float
    captured_at: str


@dataclass
class RunResult:
    """Everything a run found. :mod:`modelsure.contract` maps it to ``Run`` in types.ts."""

    bench_id: str
    contender_id: str
    n: int
    outcomes: str
    quality_diff_pts: float
    ci_low: float
    ci_high: float
    ci_level: float
    ci95_low: float
    ci95_high: float
    p_noninferior: float
    margin_pts: float
    verdict: Verdict
    reason: str
    check_breakdown: dict[str, Any]
    by_stratum: list[dict[str, Any]]
    judge: dict[str, Any]
    judge_tier: JudgeTier | None
    tokens: dict[str, int]
    latency: dict[str, Any]
    cost_per_case_usd: float
    baseline_cost_per_case_usd: float
    cost_delta_pct: float | None
    token_ratio_vs_baseline: float | None
    run_cost_usd: float
    errors: int
    stopped_early: bool
    started_at: str
    finished_at: str
    cases: list[CaseResult] = field(default_factory=list)
    #: The current model's recorded tokens on the compared cases, so the cost change can be
    #: worked out again once a missing price is known.
    baseline_tokens: dict[str, int] = field(default_factory=dict)

    def summary(self) -> dict[str, Any]:
        """The result without per-case detail, as stored on the run row."""
        data = asdict(self)
        data.pop("cases")
        return data
