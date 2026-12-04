"""Running a ``modelsure migrate`` plan: the same steps as import, bench build and run, in one go.

The plan (built by :mod:`modelsure.audit.migrate`) already holds the cases and the models to try.
This module stores the cases, freezes one benchmark per workload, compares each candidate with
the current model and stops starting new comparisons once ``budget.max_run_usd`` is spent.
"""

from __future__ import annotations

import asyncio
import json
from typing import TYPE_CHECKING, Any

from modelsure import __version__
from modelsure.actions import ActionError, add_contender, request_benchmark, request_run
from modelsure.config import Settings, load_settings
from modelsure.contract import run_to_contract
from modelsure.eval import load_engine
from modelsure.ingest.service import IngestService
from modelsure.providers import PriceCatalogue
from modelsure.report import ANSWERS, RESULT_HEADERS, result_rows, table
from modelsure.store import DEFAULT_ORG, Row, Store
from modelsure.worker import JobQueue, Worker, estimate_run
from modelsure.worker.jobs import JobContext

if TYPE_CHECKING:
    from modelsure.audit.migrate import MigrationPlan

SCHEMA = "modelsure.matrix/v1"


def run(
    plan: MigrationPlan,
    *,
    detail: bool,
    as_json: bool,
    settings: Settings | None = None,
) -> str:
    """Store, freeze, compare and report. Returns the text (or JSON) to print."""
    settings = settings or load_settings()
    store = Store.open(settings)
    try:
        return _run(store, settings, plan, detail=detail, as_json=as_json)
    finally:
        store.close()


def _drain(store: Store, settings: Settings, catalogue: PriceCatalogue) -> None:
    asyncio.run(Worker(store, settings, catalogue=catalogue).run_until_idle())


def _run(
    store: Store, settings: Settings, plan: MigrationPlan, *, detail: bool, as_json: bool
) -> str:
    org = DEFAULT_ORG
    catalogue = PriceCatalogue(settings.prices, data_dir=settings.data_dir)
    queue = JobQueue(store)
    notes: list[str] = []

    service = IngestService(store, settings)
    benches: dict[str, Row] = {}
    for workload in plan.workloads:
        records = list(workload.cases)
        for record in records:
            record.workload = workload.name
        result = service.ingest(org, "file", plan.input_path.name, records, share_gate=False)
        workload_id = next(iter(result.workloads), None)
        if workload_id is None:
            notes.append(f"{workload.name}: these requests were already stored; reusing them.")
            workload_id = workload.name
        job_id = request_benchmark(store, org, workload_id, len(records))
        _drain(store, settings, catalogue)
        job = queue.get(job_id) or {}
        if job.get("state") != "done":
            notes.append(f"{workload.name}: no benchmark ({job.get('error') or 'unknown error'}).")
            continue
        bench = store.get_benchmark(org, job["result"]["bench_id"])
        if bench is not None:
            benches[workload_id] = bench

    contenders: list[Row] = []
    for candidate in plan.candidates:
        try:
            contenders.append(add_contender(store, settings, catalogue, org, candidate.model))
        except ActionError as error:
            notes.append(f"{candidate.model}: not tested. {error}")

    budget = settings.budget.max_run_usd
    spent = 0.0
    finished: list[tuple[str, Row]] = []
    context = JobContext(
        store=store,
        settings=settings,
        engine=load_engine(settings.engine),
        catalogue=catalogue,
        progress=lambda _: None,
        client_options={},
    )
    for workload_id, bench in benches.items():
        for contender in contenders:
            planned = estimate_run(context, org, bench["id"], contender["id"])
            if spent + planned["usd"] > budget:
                notes.append(
                    f"{contender['id']} on {workload_id}: not run, it would pass the "
                    f"${budget:.2f} limit (about ${planned['usd']:.2f} more)."
                )
                continue
            run_id, _ = request_run(
                store, org, bench["id"], contender["id"], allow_over_budget=True,
                engine=settings.engine, engine_version=__version__, trigger="migrate",
            )  # fmt: skip
            _drain(store, settings, catalogue)
            row = store.get_run(org, run_id) or {}
            spent += float(row.get("cost_usd") or 0.0)
            if row.get("state") == "done":
                finished.append((workload_id, row))
            else:
                notes.append(
                    f"{contender['id']} on {workload_id}: {row.get('error') or 'did not finish'}."
                )

    if as_json:
        return json.dumps(
            {
                "schema": SCHEMA,
                "from_model": plan.from_model,
                "from_feed_id": plan.from_feed_id,
                "benches": {w: b["id"] for w, b in benches.items()},
                "runs": [run_to_contract(r) for _, r in finished],
                "testing_usd": round(spent, 6),
                "notes": notes,
            },
            indent=2,
        )
    return _text(finished, notes, spent, detail=detail)


def _text(finished: list[tuple[str, Row]], notes: list[str], spent: float, *, detail: bool) -> str:
    lines: list[str] = []
    if finished:
        pairs: list[tuple[str, dict[str, Any]]] = [
            (w, {**r["result"], "contender_id": r["contender_id"]}) for w, r in finished
        ]
        lines.append(table(RESULT_HEADERS, result_rows(pairs), right=(6,)))
        if detail:
            lines.append("")
            for workload, result in pairs:
                lines.append(
                    f"{workload} · {result['contender_id']}: {ANSWERS[result['verdict']]}. "
                    f"{result['reason']}"
                )
    else:
        lines.append("No comparison finished.")
    lines.extend(f"Note: {note}" for note in notes)
    lines.append(f"Testing cost ${spent:.4f}.")
    return "\n".join(lines)
