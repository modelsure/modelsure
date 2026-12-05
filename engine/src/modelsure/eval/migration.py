"""Running a ``modelsure migrate`` plan: the same steps as import, bench build and run, in one go.

The plan (built by :mod:`modelsure.audit.migrate`) already holds the cases and the models to try.
This module stores the cases, freezes one benchmark per workload, compares each candidate with
the current model and stops starting new comparisons once ``budget.max_run_usd`` is spent.
"""

from __future__ import annotations

import asyncio
import json
import os
import socket
import uuid
from typing import TYPE_CHECKING, Any

from modelsure import __version__
from modelsure.actions import (
    ActionError,
    add_contender,
    model_notes,
    request_benchmark,
    request_run,
)
from modelsure.audit.migrate import NothingFinished
from modelsure.config import ConfigError, Settings, load_settings
from modelsure.contract import run_to_contract
from modelsure.eval import load_engine
from modelsure.ingest.service import IngestService
from modelsure.providers import PriceCatalogue
from modelsure.report import ANSWERS, RESULT_HEADERS, RESULT_RIGHT, result_rows, table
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
    owner: str | None = None,
    endpoint: str | None = None,
) -> str:
    """Store, freeze, compare and report. Returns the text (or JSON) to print.

    ``settings`` are the command's own (its ``--config`` and ``--data-dir``); ``owner`` pins the
    jobs to this process so a server sharing the data folder never runs them with other settings.
    ``endpoint`` is where models without ``@endpoint`` in their name are called. Raises
    :class:`NothingFinished` when no comparison finished.
    """
    settings = settings or load_settings()
    owner = owner or f"cli:{socket.gethostname()}:{os.getpid()}:{uuid.uuid4().hex[:8]}"
    store = Store.open(settings)
    try:
        return _run(
            store, settings, plan, detail=detail, as_json=as_json, owner=owner, endpoint=endpoint
        )
    finally:
        store.close()


def _drain(store: Store, settings: Settings, catalogue: PriceCatalogue, owner: str) -> None:
    asyncio.run(Worker(store, settings, catalogue=catalogue, owner=owner).run_until_idle())


def _run(
    store: Store,
    settings: Settings,
    plan: MigrationPlan,
    *,
    detail: bool,
    as_json: bool,
    owner: str,
    endpoint: str | None,
) -> str:
    org = DEFAULT_ORG
    catalogue = PriceCatalogue.for_settings(settings)
    queue = JobQueue(store)
    notes: list[str] = []

    service = IngestService(store, settings)
    benches: dict[str, Row] = {}
    for workload in plan.workloads:
        records = list(workload.cases)
        if workload.workload_id is not None:
            workload_id = workload.workload_id
            current = store.get_benchmark(org, workload.current_bench or "")
            if current is not None:
                benches[workload_id] = current
                continue
        else:
            assert plan.input_path is not None
            for record in records:
                record.workload = workload.name
            result = service.ingest(org, "file", plan.input_path.name, records, share_gate=False)
            workload_id = next(iter(result.workloads), None) or workload.name
        before = (store.get_workload(org, workload_id) or {}).get("current_bench_id")
        job_id = request_benchmark(store, org, workload_id, len(records), owner=owner)
        _drain(store, settings, catalogue, owner)
        job = queue.get(job_id) or {}
        if job.get("state") != "done":
            notes.append(f"{workload_id}: no benchmark ({job.get('error') or 'unknown error'}).")
            continue
        bench = store.get_benchmark(org, job["result"]["bench_id"])
        if bench is None:
            continue
        benches[workload_id] = bench
        if before and before != bench["id"]:
            notes.append(
                f"{workload_id}: built {bench['id']}, which replaces {before} as its current "
                "benchmark."
            )
        else:
            notes.append(f"{workload_id}: built {bench['id']}, its first benchmark.")

    contenders: list[Row] = []
    for candidate in plan.candidates:
        model, _, named = candidate.model.partition("@")
        where = named or endpoint
        try:
            notes.extend(
                f"{model}: {n}"
                for n in model_notes(
                    settings, catalogue, model, where, flags="--price MODEL=IN/OUT"
                )
            )
            contenders.append(add_contender(store, settings, catalogue, org, model, endpoint=where))
        except (ActionError, ConfigError) as error:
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
                owner=owner,
            )  # fmt: skip
            _drain(store, settings, catalogue, owner)
            row = store.get_run(org, run_id) or {}
            spent += float(row.get("cost_usd") or 0.0)
            if row.get("state") == "done":
                finished.append((workload_id, row))
            else:
                notes.append(
                    f"{contender['id']} on {workload_id}: {row.get('error') or 'did not finish'}."
                )

    if as_json:
        output = json.dumps(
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
    else:
        output = _text(finished, notes, spent, detail=detail)
    if not finished:
        raise NothingFinished(output)
    return output


def _text(finished: list[tuple[str, Row]], notes: list[str], spent: float, *, detail: bool) -> str:
    lines: list[str] = []
    if finished:
        pairs: list[tuple[str, dict[str, Any]]] = [
            (w, {**r["result"], "contender_id": r["contender_id"]}) for w, r in finished
        ]
        lines.append(table(RESULT_HEADERS, result_rows(pairs), right=RESULT_RIGHT))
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
