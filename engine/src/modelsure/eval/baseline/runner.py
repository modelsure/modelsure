"""Replaying a benchmark against a contender and scoring every case.

For each case: send the exact conversation to the contender, run the deterministic checks, call
it "agree" when the answers say the same thing, and only then ask the judge. Judging only the
disagreements keeps a run cheap: on a good contender most cases agree.

Cases go out in batches of ``look_every``; after each batch the early-stop rule may end the run
when the answer is already clear.
"""

from __future__ import annotations

import asyncio
from collections import Counter, defaultdict
from collections.abc import Callable, Sequence
from datetime import UTC, datetime
from typing import Any

from modelsure.eval.baseline import stats
from modelsure.eval.baseline.checks import CHECKS, failed_checks, same_answer
from modelsure.eval.baseline.pairwise import JudgeOutcome, judge_pair
from modelsure.eval.types import (
    OUTCOME_CHARS,
    BenchCase,
    Benchmark,
    CaseResult,
    Contender,
    JudgeChoice,
    ModelTarget,
    NoiseFloor,
    Outcome,
    Output,
    RunOptions,
    RunResult,
    Verdict,
)
from modelsure.providers import ChatRequest, ClientPool, OpenAICompatClient, ProviderError

Progress = Callable[[int, int], None]
SCORES: dict[str, int] = {
    "agree": 0, "better": 1, "worse": -1, "tie": 0, "check_fail": -1, "rule_fail": -1,
}  # fmt: skip
MAX_ERROR_SHARE = 0.1


class RunFailed(Exception):
    """The contender's endpoint failed on too many cases for the result to mean anything."""


def client_for(clients: ClientPool, target: ModelTarget) -> OpenAICompatClient:
    """The shared client for a target's endpoint, with that endpoint's limits."""
    return clients.get(
        target.base_url,
        target.api_key_env,
        max_concurrency=target.max_concurrency,
        timeout_s=target.timeout_s,
        rpm=target.rpm,
        tpm=target.tpm,
        gateway=target.gateway,
    )


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


async def replay(
    client: OpenAICompatClient, contender: Contender, case: BenchCase, *, stream: bool
) -> Output:
    """Send one frozen case to the contender exactly as it was originally sent."""
    params = case.params
    max_tokens = (
        contender.max_output_tokens
        or params.get("max_tokens")
        or params.get("max_completion_tokens")
    )
    temperature = (
        contender.temperature if contender.temperature is not None else params.get("temperature")
    )
    result = await client.chat(
        ChatRequest(
            model=contender.target.wire_model,
            messages=case.messages,
            tools=case.tools,
            temperature=temperature,
            max_tokens=max_tokens,
            stream=stream,
        )
    )
    return Output(
        content=result.content,
        tool_calls=result.tool_calls,
        input_tokens=result.usage.input_tokens,
        output_tokens=result.usage.output_tokens,
        reasoning_tokens=result.usage.reasoning_tokens,
        first_token_ms=result.first_token_ms,
        total_ms=result.total_ms,
        finish_reason=result.finish_reason,
    )


def _check_reason(failed: Sequence[str]) -> str:
    names = [CHECKS[c].plain_name if c in CHECKS else c for c in failed]
    return "Failed " + " and ".join(names) + "."


_JUDGED_REASONS = {
    ("better", True): "The judge preferred this answer in both orders.",
    ("worse", True): "The judge preferred the current model's answer in both orders.",
    ("tie", True): "The judge rated the two answers as equally good.",
    (
        "tie",
        False,
    ): "The judge's choice changed when the answers were swapped, so it counts as a tie.",
}


class _Scorer:
    """Scores cases for one run and keeps the judge's token tally."""

    def __init__(self, bench: Benchmark, judge: JudgeChoice, clients: ClientPool) -> None:
        self.bench = bench
        self.judge = judge
        self.judge_client = client_for(clients, judge.target) if judge.target else None
        self.judge_calls = 0
        self.judge_input_tokens = 0
        self.judge_output_tokens = 0
        self.unjudged = 0

    async def score(
        self, case: BenchCase, output: Output
    ) -> tuple[Outcome, list[str], JudgeOutcome | None, str]:
        failed = failed_checks(self.bench.checks, case.baseline, output)
        if failed:
            return "check_fail", failed, None, _check_reason(failed)
        if same_answer(case.baseline, output):
            return "agree", [], None, "Gave the same answer as the current model."
        if self.judge_client is None or self.judge.target is None:
            self.unjudged += 1
            return "tie", [], None, "The answers differ and no judge was available to compare them."
        verdict = await judge_pair(
            self.judge_client, self.judge.target.wire_model, case, case.baseline, output
        )
        self.judge_calls += 2
        self.judge_input_tokens += verdict.input_tokens
        self.judge_output_tokens += verdict.output_tokens
        outcome: Outcome = {"contender": "better", "baseline": "worse", "tie": "tie"}[
            verdict.winner
        ]  # type: ignore[assignment]
        return outcome, [], verdict, _JUDGED_REASONS[(outcome, verdict.consistent_both_orders)]


async def run_benchmark(
    bench: Benchmark,
    contender: Contender,
    *,
    judge: JudgeChoice,
    clients: ClientPool,
    options: RunOptions,
    baseline_target: ModelTarget | None = None,
    progress: Progress | None = None,
) -> RunResult:
    """Replay ``bench`` against ``contender`` and return the full result.

    ``baseline_target`` supplies the current model's prices for the cost comparison; the
    current model itself is not called.
    """
    bench.verify()
    started_at = _now()
    cases = list(bench.cases[: options.max_cases] if options.max_cases else bench.cases)
    target = contender.target
    client = client_for(clients, target)
    scorer = _Scorer(bench, judge, clients)
    results: list[CaseResult] = []
    errors: list[str] = []
    stopped_early = False

    async def evaluate(case: BenchCase) -> CaseResult | str:
        try:
            output = await replay(client, contender, case, stream=bench.streaming)
            outcome, failed, verdict, reason = await scorer.score(case, output)
        except ProviderError as error:
            return str(error)
        return CaseResult(
            case_id=case.id,
            index=case.index,
            stratum=case.stratum,
            outcome=outcome,
            failed_checks=failed,
            judge=verdict.as_dict() if verdict else None,
            reason=reason,
            output=output,
            cost_usd=target.cost(output.input_tokens, output.output_tokens),
        )

    step = max(1, options.look_every)
    for start in range(0, len(cases), step):
        batch = await asyncio.gather(*(evaluate(c) for c in cases[start : start + step]))
        for item in batch:
            if isinstance(item, str):
                errors.append(item)
            else:
                results.append(item)
        attempted = len(results) + len(errors)
        if len(errors) > max(2, MAX_ERROR_SHARE * attempted):
            raise RunFailed(
                f"{target.model_id} failed on {len(errors)} of {attempted} cases. "
                f"Last error: {errors[-1]}"
            )
        if progress:
            progress(attempted, len(cases))
        if options.early_stop and start + step < len(cases) and scorer.unjudged == 0:
            early = stats.early_verdict(
                [SCORES[r.outcome] for r in results],
                margin_pts=bench.margin_pts,
                min_cases=options.min_cases,
                seed=options.seed,
            )
            if early is not None:
                stopped_early = True
                break

    return _summarise(
        bench, contender, judge, baseline_target, scorer, results, len(errors), stopped_early,
        options, started_at,
    )  # fmt: skip


def _ms_summary(
    outputs: Sequence[Output], baseline: Sequence[Output], streaming: bool
) -> dict[str, Any]:
    totals = [o.total_ms for o in outputs if o.total_ms is not None]
    firsts = [o.first_token_ms for o in outputs if o.first_token_ms is not None]
    base_totals = [o.total_ms for o in baseline if o.total_ms is not None]
    base_firsts = [o.first_token_ms for o in baseline if o.first_token_ms is not None]
    speeds = [
        o.output_tokens / ((o.total_ms - (o.first_token_ms or 0)) / 1000)
        for o in outputs
        if o.total_ms and o.output_tokens and o.total_ms > (o.first_token_ms or 0)
    ]
    total_p95 = stats.percentile(totals, 95)
    first_p95 = stats.percentile(firsts, 95) if streaming else None
    base_total_p95 = stats.percentile(base_totals, 95)
    base_first_p95 = stats.percentile(base_firsts, 95)

    def delta(a: float | None, b: float | None) -> float | None:
        return round(a - b, 1) if a is not None and b is not None else None

    def r(value: float | None) -> float | None:
        return round(value, 1) if value is not None else None

    return {
        "ttft_p50_ms": r(stats.percentile(firsts, 50)) if streaming else None,
        "ttft_p95_ms": r(first_p95),
        "total_p50_ms": r(stats.percentile(totals, 50)),
        "total_p95_ms": r(total_p95),
        "tps_p50": r(stats.percentile(speeds, 50)) if streaming else None,
        "delta_ttft_p95_ms": delta(first_p95, base_first_p95) if streaming else None,
        "delta_total_p95_ms": delta(total_p95, base_total_p95),
        "exceeds_slo": False,
    }


def _token_summary(outputs: Sequence[Output]) -> dict[str, int]:
    out = [o.output_tokens for o in outputs]
    reasoning = [o.reasoning_tokens for o in outputs]

    def p(values: list[int], pct: float) -> int:
        found = stats.percentile(values, pct)
        return int(found) if found is not None else 0

    return {
        "input_total": sum(o.input_tokens for o in outputs),
        "output_total": sum(out),
        "reasoning_total": sum(reasoning),
        "output_p50": p(out, 50), "output_p90": p(out, 90), "output_p99": p(out, 99),
        "reasoning_p50": p(reasoning, 50), "reasoning_p90": p(reasoning, 90),
        "reasoning_p99": p(reasoning, 99),
    }  # fmt: skip


def _verdict_reason(
    verdict: Verdict,
    low: float,
    high: float,
    margin: float,
    n: int,
    min_cases: int,
    judge: JudgeChoice,
    unjudged: int,
) -> tuple[Verdict, str]:
    span = f"between {low:+.1f} and {high:+.1f} points"
    if unjudged:
        return (
            "not_enough_evidence",
            f"{unjudged} answers differ and could not be compared. {judge.reason}",
        )
    if n < min_cases:
        return (
            "not_enough_evidence",
            f"Only {n} cases could be compared; at least {min_cases} are needed.",
        )
    if verdict == "switch":
        return verdict, f"Quality is within {margin:g} points of the current model ({span})."
    if verdict == "dont_switch":
        return verdict, f"Quality is more than {margin:g} points below the current model ({span})."
    return verdict, (
        f"Quality could be either side of the {margin:g}-point margin ({span}). "
        "More cases or a few human reviews would settle it."
    )


def _summarise(
    bench: Benchmark,
    contender: Contender,
    judge: JudgeChoice,
    baseline_target: ModelTarget | None,
    scorer: _Scorer,
    results: list[CaseResult],
    errors: int,
    stopped_early: bool,
    options: RunOptions,
    started_at: str,
) -> RunResult:
    results.sort(key=lambda r: r.index)
    by_id = {c.id: c for c in bench.cases}
    scores = [SCORES[r.outcome] for r in results]
    margin = bench.margin_pts
    interval = stats.bootstrap_interval(
        scores,
        margin_pts=margin,
        level=options.ci_level,
        samples=options.bootstrap_samples,
        seed=options.seed,
    )
    ci95 = (
        interval
        if options.ci_level == 0.95
        else stats.bootstrap_interval(
            scores, margin_pts=margin, samples=options.bootstrap_samples, seed=options.seed
        )
    )
    verdict, reason = _verdict_reason(
        stats.verdict_for(interval.low_pts, interval.high_pts, margin),
        interval.low_pts, interval.high_pts, margin, len(results), options.min_cases,
        judge, scorer.unjudged,
    )  # fmt: skip

    outcomes = Counter(r.outcome for r in results)
    failed = Counter(check for r in results for check in r.failed_checks)
    strata: dict[str, list[CaseResult]] = defaultdict(list)
    for r in results:
        strata[r.stratum].append(r)

    outputs = [r.output for r in results]
    baselines = [by_id[r.case_id].baseline for r in results]
    contender_cost = sum(r.cost_usd for r in results)
    baseline_cost = (
        sum(baseline_target.cost(b.input_tokens, b.output_tokens) for b in baselines)
        if baseline_target
        else 0.0
    )
    judge_cost = (
        judge.target.cost(scorer.judge_input_tokens, scorer.judge_output_tokens)
        if judge.target
        else 0.0
    )
    base_out = sum(b.output_tokens for b in baselines)
    n = len(results)
    return RunResult(
        bench_id=bench.id,
        contender_id=contender.id,
        n=n,
        outcomes="".join(OUTCOME_CHARS[r.outcome] for r in results),
        quality_diff_pts=round(interval.mean_pts, 2),
        ci_low=round(interval.low_pts, 2),
        ci_high=round(interval.high_pts, 2),
        ci_level=options.ci_level,
        ci95_low=round(ci95.low_pts, 2),
        ci95_high=round(ci95.high_pts, 2),
        p_noninferior=round(interval.p_noninferior, 4),
        margin_pts=margin,
        verdict=verdict,
        reason=reason,
        check_breakdown={
            "agree": outcomes["agree"],
            "judged_better": outcomes["better"],
            "judged_worse": outcomes["worse"],
            "judged_tie": outcomes["tie"],
            "inconsistent_pairs": sum(
                1 for r in results if r.judge and not r.judge["consistent_both_orders"]
            ),
            "failed_checks": dict(failed),
            "rule_failures": {},
        },
        by_stratum=[
            {
                "stratum": stratum,
                "n": len(members),
                "diff_pts": round(100 * sum(SCORES[m.outcome] for m in members) / len(members), 2),
                "failures": sum(1 for m in members if m.outcome == "check_fail"),
                "judged_worse": sum(1 for m in members if m.outcome == "worse"),
            }
            for stratum, members in sorted(strata.items())
        ],
        judge={
            "model_id": judge.target.model_id if judge.target else None,
            "judged_cases": sum(1 for r in results if r.judge),
            "rule_check_calls": 0,
            "input_tokens": scorer.judge_input_tokens,
            "output_tokens": scorer.judge_output_tokens,
            "cost_usd": round(judge_cost, 6),
            "reason": judge.reason,
        },
        judge_tier=judge.tier,
        tokens=_token_summary(outputs),
        latency=_ms_summary(outputs, baselines, bench.streaming),
        cost_per_case_usd=round(contender_cost / n, 8) if n else 0.0,
        baseline_cost_per_case_usd=round(baseline_cost / n, 8) if n else 0.0,
        cost_delta_pct=round(100 * (contender_cost / baseline_cost - 1), 1)
        if baseline_cost
        and contender.target.priced
        and baseline_target is not None
        and baseline_target.priced
        else None,
        baseline_tokens={
            "input_total": sum(b.input_tokens for b in baselines),
            "output_total": sum(b.output_tokens for b in baselines),
        },
        token_ratio_vs_baseline=round(sum(o.output_tokens for o in outputs) / base_out, 2)
        if base_out
        else None,
        run_cost_usd=round(contender_cost + judge_cost, 6),
        errors=errors,
        stopped_early=stopped_early,
        started_at=started_at,
        finished_at=_now(),
        cases=results,
    )


async def measure_noise_floor(
    bench: Benchmark,
    baseline: Contender,
    *,
    clients: ClientPool,
    cases: int,
    seed: int = 0,
) -> NoiseFloor:
    """Ask the current model the first ``cases`` questions again and compare it with itself.

    Answers that differ are not judged (that would cost a judge call to learn about noise), so
    the figure is a disagreement rate plus a check-failure score. A high disagreement rate means
    the model is not deterministic on this workload, and differences of that size from a
    contender are not evidence of anything.
    """
    target = baseline.target
    client = client_for(clients, target)
    chosen = bench.cases[:cases]
    outputs = await asyncio.gather(*(replay(client, baseline, c, stream=False) for c in chosen))
    chars: list[str] = []
    scores: list[int] = []
    for case, output in zip(chosen, outputs, strict=True):
        if failed_checks(bench.checks, case.baseline, output):
            chars.append(OUTCOME_CHARS["check_fail"])
            scores.append(-1)
        elif same_answer(case.baseline, output):
            chars.append(OUTCOME_CHARS["agree"])
            scores.append(0)
        else:
            chars.append(OUTCOME_CHARS["tie"])
            scores.append(0)
    interval = stats.bootstrap_interval(scores, margin_pts=bench.margin_pts, seed=seed)
    n = len(chars)
    return NoiseFloor(
        cases=n,
        outcomes="".join(chars),
        disagreement_pct=round(100 * sum(1 for c in chars if c != "0") / n, 1) if n else 0.0,
        diff_pts=round(interval.mean_pts, 2),
        ci95_low=round(interval.low_pts, 2),
        ci95_high=round(interval.high_pts, 2),
        captured_at=_now(),
    )
