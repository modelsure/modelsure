"""What each job kind does. Handlers are idempotent: a retry finishes the work, never doubles it."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta
from typing import Any

from modelsure.config import Settings
from modelsure.eval import Engine, RunOptions, select_judge
from modelsure.eval.types import (
    Benchmark,
    Contender,
    JudgeChoice,
    ModelTarget,
    StoredRequest,
    WorkloadInfo,
)
from modelsure.providers import ClientPool, PriceCatalogue, ProviderError
from modelsure.store import BlobNotFoundError, Row, Store
from modelsure.store.ids import utcnow
from modelsure.worker.budget import admit, load_budget, month_start
from modelsure.worker.queue import Job
from modelsure.worker.targets import (
    baseline_target,
    contender_from_row,
    judge_candidates,
)

Progress = Callable[[dict[str, Any]], None]


class JobError(Exception):
    """A job cannot succeed as asked. ``retryable=False`` means retrying will not help."""

    def __init__(self, message: str, *, retryable: bool = False) -> None:
        super().__init__(message)
        self.retryable = retryable


@dataclass
class JobContext:
    store: Store
    settings: Settings
    engine: Engine
    catalogue: PriceCatalogue
    progress: Progress
    client_options: dict[str, Any]


Handler = Callable[[JobContext, Job], Awaitable[dict[str, Any]]]


def _iso(value: datetime) -> str:
    return value.isoformat(timespec="seconds").replace("+00:00", "Z")


def load_benchmark(store: Store, org_id: str, bench_id: str) -> tuple[Row, Benchmark]:
    """The benchmark row and its verified content. Raises :class:`JobError` if either is missing."""
    row = store.get_benchmark(org_id, bench_id)
    if row is None:
        raise JobError(f"Benchmark '{bench_id}' does not exist.")
    bench = Benchmark.from_json(store.benchmark_content(row))
    bench.verify()
    return row, bench


def choose_judge(ctx: JobContext, bench: Benchmark, contender_provider: str | None) -> JudgeChoice:
    baseline = baseline_target(ctx.settings, ctx.catalogue, bench)
    return select_judge(
        judge_candidates(ctx.settings, ctx.catalogue),
        baseline_provider=baseline.provider,
        contender_provider=contender_provider,
        critical=bench.critical,
    )


# ---- discover workloads ----------------------------------------------------------------


def _discover(ctx: JobContext, job: Job) -> dict[str, Any]:
    store, org_id = ctx.store, job.org_id
    configured = ctx.settings.workloads
    existing = {w["id"] for w in store.list_workloads(org_id)}
    for source, into in configured.merges().items():
        if source in existing and into in existing and source != into:
            moved = store.merge_workload(org_id, source, into)
            store.audit(
                org_id,
                "workloads.discovered",
                f"Merged {moved} requests of {source} into {into} (merge_into in modelsure.yaml).",
                refs=[source, into],
            )
    found = []
    for workload in store.list_workloads(org_id):
        traffic = store.workload_traffic(org_id, workload["id"])
        changes: dict[str, Any] = {"request_count": int(traffic["requests"])}
        if traffic["model"]:
            changes["baseline_model"] = traffic["model"]
            changes["baseline_provider"] = traffic["provider"]
        if traffic["with_tools"] and workload["task_type"] != "agent-step":
            changes["task_type"] = "agent-step"
        changes["streaming"] = (
            bool(traffic["streamed"]) and traffic["streamed"] * 2 >= traffic["requests"]
        )
        own = configured.get(workload["id"])
        if own.critical is not None:
            changes["critical"] = own.critical
        if own.description is not None:
            changes["description"] = own.description
        store.update_workload(org_id, workload["id"], **changes)
        found.append(
            {"id": workload["id"], "requests": traffic["requests"], "bodies": traffic["bodies"]}
        )
    if found:
        store.audit(
            org_id,
            "workloads.discovered",
            f"Found {len(found)} workload{'s' if len(found) != 1 else ''} in your traffic.",
            refs=[w["id"] for w in found],
        )
    return {"workloads": found}


async def discover_workloads(ctx: JobContext, job: Job) -> dict[str, Any]:
    return await asyncio.to_thread(_discover, ctx, job)


# ---- freeze a benchmark ----------------------------------------------------------------


def _stored_requests(store: Store, org_id: str, workload_id: str) -> list[StoredRequest]:
    requests = []
    for row in store.bodied_requests(org_id, workload_id):
        try:
            body = store.request_body(row)
        except BlobNotFoundError:
            continue
        requests.append(
            StoredRequest(
                id=row["id"],
                ts=_iso(row["ts"]),
                input_tokens=row["input_tokens"],
                output_tokens=row["output_tokens"],
                reasoning_tokens=row["reasoning_tokens"],
                first_token_ms=row["first_token_ms"],
                total_ms=row["total_ms"],
                body=body,
            )
        )
    return requests


def _freeze(ctx: JobContext, job: Job) -> dict[str, Any]:
    store, settings, org_id = ctx.store, ctx.settings, job.org_id
    workload_id = str(job.payload["workload_id"])
    for existing in store.list_benchmarks(org_id, workload_id):
        if (existing["summary"] or {}).get("job_id") == job.id:
            return {"bench_id": existing["id"], "cases": existing["case_count"]}
    workload = store.get_workload(org_id, workload_id)
    if workload is None:
        raise JobError(
            f"Workload '{workload_id}' does not exist. Run 'modelsure workloads' to list them."
        )
    if not workload["baseline_model"]:
        raise JobError(f"Workload '{workload_id}' has no traffic yet.")
    configured = settings.workloads.get(workload_id).critical
    critical = bool(workload["critical"] if configured is None else configured)
    if configured is not None and configured != bool(workload["critical"]):
        store.update_workload(org_id, workload_id, critical=configured)
    margin = settings.stats.critical_margin_pts if critical else settings.stats.margin_pts
    version = store.next_bench_version(org_id, workload_id)
    try:
        bench = ctx.engine.freeze_benchmark(
            WorkloadInfo(
                id=workload_id,
                critical=critical,
                baseline_model=workload["baseline_model"],
                baseline_provider=workload["baseline_provider"],
                streaming=bool(workload["streaming"]),
            ),
            _stored_requests(store, org_id, workload_id),
            version=version,
            target_cases=int(job.payload.get("cases") or settings.bench.cases),
            margin_pts=margin,
            created_at=_iso(utcnow()),
        )
    except ValueError as error:
        raise JobError(str(error)) from error
    if len(bench.cases) < settings.bench.min_cases:
        raise JobError(too_few_cases(store, org_id, workload_id, len(bench.cases), settings))

    info = ctx.catalogue.lookup(bench.baseline_model)
    baseline_id = bench.baseline_model
    store.upsert_contender(
        org_id,
        {
            "id": baseline_id, "role": "baseline", "label": bench.baseline_model,
            "model_id": bench.baseline_model,
            "provider": info.provider or bench.baseline_provider or "unknown",
            "endpoint": "default", "settings": {},
            "input_price_per_m": info.input_price_per_m or 0.0,
            "output_price_per_m": info.output_price_per_m or 0.0,
            "price_source": "verified" if info.source in ("feed", "bundled") else "illustrative",
        },
    )  # fmt: skip
    summary = {
        "job_id": job.id,
        "system_prompt": bench.system_prompt,
        "tools": bench.tools,
        "strata": bench.strata,
        "checks": [asdict(c) for c in bench.checks],
        "margin_pts": bench.margin_pts,
        "critical": bench.critical,
        "streaming": bench.streaming,
        "engine": bench.engine,
        "baseline_model": bench.baseline_model,
        "baseline_tokens": {
            "input_total": sum(c.baseline.input_tokens for c in bench.cases),
            "output_total": sum(c.baseline.output_tokens for c in bench.cases),
            "reasoning_total": sum(c.baseline.reasoning_tokens for c in bench.cases),
        },
    }
    store.save_benchmark(
        org_id,
        {
            "id": bench.id, "workload_id": workload_id, "version": bench.version,
            "created_at": utcnow(), "case_count": len(bench.cases), "lock_hash": bench.lock_hash,
            "baseline_contender_id": baseline_id, "summary": summary,
        },
        [
            {"id": c.id, "idx": c.index, "stratum": c.stratum,
             "source_request_id": c.source_request_id, "input_hash": c.input_hash}
            for c in bench.cases
        ],
        bench.to_json(),
    )  # fmt: skip
    store.audit(
        org_id,
        "bench.built",
        f"Built benchmark {bench.id} from {len(bench.cases)} real requests.",
        refs=[bench.id, workload_id],
    )
    # Retention 0: request text was kept only to build this benchmark, which now holds its own
    # copy of the cases it uses.
    removed = store.drop_unretained_bodies(org_id, workload_id)
    return {"bench_id": bench.id, "cases": len(bench.cases), "bodies_deleted": removed}


def too_few_cases(
    store: Store, org_id: str, workload_id: str, cases: int, settings: Settings
) -> str:
    """Why a benchmark was not built, and roughly when there will be enough to build one."""
    needed = settings.bench.min_cases
    short = needed - cases
    text = (
        f"Not built: '{workload_id}' has {cases} usable test case{'s' if cases != 1 else ''} and "
        f"an answer needs at least {needed}, so {short} more request{'s' if short != 1 else ''} "
        "with their text kept are needed."
    )
    traffic = store.workload_traffic(org_id, workload_id)
    first, last = traffic.get("first_ts"), traffic.get("last_ts")
    if first and last and traffic["bodies"]:
        days = max((last - first).total_seconds() / 86400, 1.0)
        per_day = traffic["bodies"] / days
        wait = max(1, round(short / per_day)) if per_day else None
        if wait is not None:
            when = (utcnow() + timedelta(days=wait)).date().isoformat()
            text += (
                f" At the current {per_day:.0f} a day that is about {wait} "
                f"day{'s' if wait != 1 else ''} (around {when})."
            )
    return (
        text + " To get there sooner, import past traffic with 'modelsure import' or raise "
        "ingest.body_sample_rate."
    )


async def freeze_benchmark(ctx: JobContext, job: Job) -> dict[str, Any]:
    return await asyncio.to_thread(_freeze, ctx, job)


# ---- estimate --------------------------------------------------------------------------


def estimate_run(ctx: JobContext, org_id: str, bench_id: str, contender_id: str) -> dict[str, Any]:
    """A ``RunEstimate`` (types.ts) for one benchmark and contender, budget included."""
    _, bench = load_benchmark(ctx.store, org_id, bench_id)
    row = ctx.store.get_contender(org_id, contender_id)
    if row is None:
        raise JobError(f"Contender '{contender_id}' does not exist.")
    contender = contender_from_row(ctx.settings, ctx.catalogue, row)
    judge = choose_judge(ctx, bench, contender.target.provider)
    estimate = ctx.engine.estimate(bench, contender, judge=judge)
    budget = load_budget(ctx.store, ctx.settings, org_id)
    spend = ctx.store.testing_spend(org_id, month_start())
    admission = admit(
        budget,
        spent_usd=spend["spent_usd"],
        committed_usd=spend["committed_usd"],
        estimate_usd=estimate.usd,
        allow_over=False,
    )
    return {
        "calls": estimate.calls,
        "usd": estimate.usd,
        "usd_low": estimate.usd_low,
        "usd_high": estimate.usd_high,
        "minutes": estimate.minutes,
        "budget_left_usd": None
        if admission.budget_left_usd is None
        else round(admission.budget_left_usd, 4),
        "over_budget_usd": admission.over_budget_usd,
        "allowed": admission.allowed,
        "message": admission.message,
    }


async def estimate(ctx: JobContext, job: Job) -> dict[str, Any]:
    return await asyncio.to_thread(
        estimate_run, ctx, job.org_id, job.payload["bench_id"], job.payload["contender_id"]
    )


# ---- run -------------------------------------------------------------------------------


async def run(ctx: JobContext, job: Job) -> dict[str, Any]:
    store, settings, org_id = ctx.store, ctx.settings, job.org_id
    run_id = str(job.payload["run_id"])
    run_row = await asyncio.to_thread(store.get_run, org_id, run_id)
    if run_row is None:
        raise JobError(f"Run '{run_id}' does not exist.")
    if run_row["state"] == "done":
        return {"run_id": run_id, "verdict": run_row["verdict"]}

    bench_id, contender_id = run_row["benchmark_id"], run_row["contender_id"]
    plan = await asyncio.to_thread(estimate_run, ctx, org_id, bench_id, contender_id)
    budget = await asyncio.to_thread(load_budget, store, settings, org_id)
    allow_over = bool(job.payload.get("allow_over_budget"))
    if not plan["allowed"] and not allow_over:
        await asyncio.to_thread(
            store.update_run, org_id, run_id, state="held", held_reason="budget_reached",
            estimate=plan, error=plan["message"],
        )  # fmt: skip
        store.audit(
            org_id, "run.held", f"Held the run of {contender_id} on {bench_id}: {plan['message']}",
            refs=[run_id, bench_id, contender_id],
        )  # fmt: skip
        return {
            "run_id": run_id,
            "held": True,
            "reason": "budget_reached",
            "message": plan["message"],
        }

    _, bench = await asyncio.to_thread(load_benchmark, store, org_id, bench_id)
    contender_row = await asyncio.to_thread(store.get_contender, org_id, contender_id)
    if contender_row is None:
        raise JobError(f"Contender '{contender_id}' does not exist.")
    contender = contender_from_row(settings, ctx.catalogue, contender_row)
    judge = choose_judge(ctx, bench, contender.target.provider)
    baseline = baseline_target(settings, ctx.catalogue, bench)
    await asyncio.to_thread(
        store.update_run,
        org_id,
        run_id,
        state="running",
        started_at=utcnow(),
        estimate=plan,
        error=None,
    )
    store.audit(
        org_id, "run.started", f"Started testing {contender_id} on {bench_id}.",
        refs=[run_id, bench_id, contender_id],
    )  # fmt: skip

    clients = ClientPool(**ctx.client_options)
    try:
        noise_cost = await _ensure_noise_floor(ctx, org_id, bench, baseline, clients)

        def report(done: int, total: int) -> None:
            ctx.progress({"done": done, "total": total})

        result = await ctx.engine.run(
            bench,
            contender,
            judge=judge,
            clients=clients,
            options=RunOptions(
                ci_level=settings.stats.ci_level,
                bootstrap_samples=settings.stats.bootstrap_samples,
                min_cases=settings.bench.min_cases,
                early_stop=bool(job.payload.get("early_stop", budget.early_stop)),
                max_cases=job.payload.get("max_cases"),
            ),
            baseline=baseline,
            progress=report,
        )
    except Exception as error:
        message = str(error) or type(error).__name__
        await asyncio.to_thread(store.update_run, org_id, run_id, state="failed", error=message)
        raise JobError(message, retryable=isinstance(error, ProviderError)) from error
    finally:
        await clients.aclose()

    outputs = {
        r.case_id: {
            "output": r.output.content,
            "tool_calls": r.output.tool_calls,
            "tokens": {
                "input": r.output.input_tokens,
                "output": r.output.output_tokens,
                "reasoning": r.output.reasoning_tokens,
            },
        }
        for r in result.cases
    }
    case_rows = [
        {
            "case_id": r.case_id, "idx": r.index, "outcome": r.outcome,
            "failed_checks": r.failed_checks, "judge": r.judge, "reason": r.reason,
            "input_tokens": r.output.input_tokens, "output_tokens": r.output.output_tokens,
            "reasoning_tokens": r.output.reasoning_tokens,
            "first_token_ms": r.output.first_token_ms, "total_ms": r.output.total_ms,
            "cost_usd": r.cost_usd,
        }
        for r in result.cases
    ]  # fmt: skip
    summary = result.summary()
    summary["noise_floor_cost_usd"] = round(noise_cost, 6)
    bench_row = await asyncio.to_thread(store.get_benchmark, org_id, bench_id)
    flags = speed_flags(settings, (bench_row or {}).get("workload_id"), summary["latency"])
    if flags:
        summary["latency"]["exceeds_slo"] = True
        summary["speed_flags"] = flags
    await asyncio.to_thread(store.finish_run, org_id, run_id, summary, case_rows, outputs)
    if noise_cost:
        await asyncio.to_thread(
            store.update_run, org_id, run_id, cost_usd=result.run_cost_usd + noise_cost
        )
    store.audit(
        org_id,
        "run.finished",
        f"Finished testing {contender_id} on {bench_id}: {result.reason}",
        refs=[run_id, bench_id, contender_id],
    )
    return {"run_id": run_id, "verdict": result.verdict}


async def _ensure_noise_floor(
    ctx: JobContext, org_id: str, bench: Benchmark, baseline: ModelTarget, clients: ClientPool
) -> float:
    """Measure the noise floor once per benchmark, while the current model can still be called.

    Returns its approximate cost (the recorded token counts at the current model's prices), so
    it counts against the testing budget. Failure is not fatal: a retired model has no noise
    floor, and the result says so.
    """
    cases = ctx.settings.bench.noise_floor_cases
    row = await asyncio.to_thread(ctx.store.get_benchmark, org_id, bench.id)
    if not cases or row is None or row["noise_floor"]:
        return 0.0
    try:
        floor = await ctx.engine.noise_floor(
            bench, Contender(id=bench.baseline_model, target=baseline), clients=clients, cases=cases
        )
    except ProviderError:
        return 0.0
    await asyncio.to_thread(ctx.store.set_noise_floor, org_id, bench.id, asdict(floor))
    return sum(
        baseline.cost(c.baseline.input_tokens, c.baseline.output_tokens)
        for c in bench.cases[:cases]
    )


def speed_flags(settings: Settings, workload_id: str | None, latency: dict[str, Any]) -> list[str]:
    """Sentences for each speed limit (``workloads.<id>.max_total_ms`` and
    ``max_first_token_ms``) the tested model's slowest 5% go over.
    """
    if not workload_id:
        return []
    limits = settings.workloads.get(workload_id)
    flags = []
    total, first = latency.get("total_p95_ms"), latency.get("ttft_p95_ms")
    if limits.max_total_ms is not None and total is not None and total > limits.max_total_ms:
        flags.append(
            f"The slowest 5% of answers take {_secs(total)}; this workload's limit is "
            f"{_secs(limits.max_total_ms)}."
        )
    first_limit = limits.max_first_token_ms
    if first_limit is not None and first is not None and first > first_limit:
        flags.append(
            f"The slowest 5% wait {_secs(first)} for the first word; this workload's limit "
            f"is {_secs(first_limit)}."
        )
    return flags


def _secs(ms: float) -> str:
    return f"{ms / 1000:.1f} s" if ms >= 1000 else f"{ms:.0f} ms"


HANDLERS: dict[str, Handler] = {
    "discover_workloads": discover_workloads,
    "freeze_benchmark": freeze_benchmark,
    "estimate": estimate,
    "run": run,
}
