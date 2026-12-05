"""Operations the CLI and the API both offer, so the two can never drift apart.

Each function records intent (a contender, a queued job) and returns ids. Running the work is
the worker's job; the CLI then waits for it in-process, the API returns the job id.
"""

from __future__ import annotations

from typing import Any

from modelsure.config import ConfigError, EndpointSettings, Settings
from modelsure.providers import PriceCatalogue
from modelsure.store import Row, Store
from modelsure.worker.queue import JobQueue


class ActionError(Exception):
    """The request cannot be carried out. The message says what to do instead."""


def contender_id_for(model_id: str, endpoint: str | None) -> str:
    """``gpt-5-mini`` on the default endpoint, ``gpt-5-mini@openrouter`` elsewhere."""
    if not endpoint or endpoint == "default":
        return model_id
    name = endpoint.split("://", 1)[-1].split("/", 1)[0] if "://" in endpoint else endpoint
    return f"{model_id}@{name}"


def add_contender(
    store: Store,
    settings: Settings,
    catalogue: PriceCatalogue,
    org_id: str,
    model_id: str,
    *,
    endpoint: str | None = None,
    provider: str | None = None,
    input_price_per_m: float | None = None,
    output_price_per_m: float | None = None,
    temperature: float | None = None,
    max_output_tokens: int | None = None,
) -> Row:
    """Register a model to compare, on ``endpoint`` or the endpoint that serves it.

    A model without a known price can still be compared: quality is answered and the cost is
    shown as unknown until a price is configured (see :func:`model_notes`).
    """
    if (input_price_per_m is None) != (output_price_per_m is None):
        raise ActionError("Give both --input-price and --output-price, or neither.")
    resolved = settings.endpoint_for(model_id, endpoint)
    try:
        default: EndpointSettings | None = settings.endpoint()
    except ConfigError:
        default = None
    where: str | None = endpoint if endpoint and "://" in endpoint else resolved.name
    if resolved is default:
        where = None
    info = catalogue.lookup(model_id, endpoint=resolved)
    given = input_price_per_m is not None and output_price_per_m is not None
    options: dict[str, Any] = {}
    if temperature is not None:
        options["temperature"] = temperature
    if max_output_tokens is not None:
        options["max_output_tokens"] = max_output_tokens
    if given:
        options["prices_given"] = True
        source = "illustrative"
    elif not info.priced:
        source = "unknown"
    else:
        source = "illustrative" if info.source in ("config", "self_hosting") else "verified"
    return store.upsert_contender(
        org_id,
        {
            "id": contender_id_for(model_id, where),
            "role": "contender",
            "label": model_id,
            "model_id": model_id,
            "provider": provider or info.provider or "unknown",
            "endpoint": where or "default",
            "settings": options,
            "input_price_per_m": float(
                (input_price_per_m if given else info.input_price_per_m) or 0.0
            ),
            "output_price_per_m": float(
                (output_price_per_m if given else info.output_price_per_m) or 0.0
            ),
            "price_source": source,
        },
    )


def model_notes(
    settings: Settings,
    catalogue: PriceCatalogue,
    model_id: str,
    endpoint: str | None = None,
    *,
    flags: str = "--input-price and --output-price",
) -> list[str]:
    """Plain sentences about a model before it is tested: not in the feed, or no price yet."""
    notes = []
    resolution = catalogue.resolve(model_id)
    if resolution is not None and resolution.model is None:
        notes.append(
            f"{resolution.problem()} It is tested under the name you gave; the endpoint must "
            "know it by that name."
        )
    try:
        resolved = settings.endpoint_for(model_id, endpoint)
    except ConfigError:
        return notes
    info = catalogue.lookup(model_id, endpoint=resolved)
    if not info.priced:
        hint = info.unpriced_hint(resolved.name, gateway=resolved.kind == "litellm", flags=flags)
        notes.append(f"Cost will show as unknown. {hint}")
    return notes


def request_discovery(store: Store, org_id: str, *, owner: str | None = None) -> str:
    return JobQueue(store).enqueue(
        org_id, "discover_workloads", {}, dedup_key=f"{org_id}:discover", owner=owner
    )


def request_benchmark(
    store: Store,
    org_id: str,
    workload_id: str,
    cases: int | None = None,
    *,
    owner: str | None = None,
) -> str:
    if store.get_workload(org_id, workload_id) is None:
        raise ActionError(
            f"No workload called '{workload_id}'. Run 'modelsure workloads' to see the list."
        )
    payload: dict[str, Any] = {"workload_id": workload_id}
    if cases:
        payload["cases"] = cases
    return JobQueue(store).enqueue(
        org_id,
        "freeze_benchmark",
        payload,
        dedup_key=f"{org_id}:freeze:{workload_id}",
        owner=owner,
    )


def current_benchmark(store: Store, org_id: str, workload_id: str) -> Row:
    workload = store.get_workload(org_id, workload_id)
    if workload is None:
        raise ActionError(
            f"No workload called '{workload_id}'. Run 'modelsure workloads' to see the list."
        )
    bench_id = workload["current_bench_id"]
    bench = store.get_benchmark(org_id, bench_id) if bench_id else None
    if bench is None:
        raise ActionError(
            f"'{workload_id}' has no benchmark yet. Build one with "
            f"'modelsure bench build {workload_id}'."
        )
    return bench


def request_run(
    store: Store,
    org_id: str,
    bench_id: str,
    contender_id: str,
    *,
    allow_over_budget: bool = False,
    early_stop: bool | None = None,
    max_cases: int | None = None,
    trigger: str = "manual",
    engine: str = "baseline",
    engine_version: str = "",
    owner: str | None = None,
) -> tuple[str, str]:
    """Create a run and queue it. Returns ``(run_id, job_id)``."""
    if store.get_contender(org_id, contender_id) is None:
        raise ActionError(f"No contender called '{contender_id}'.")
    run_id = store.create_run(
        org_id,
        bench_id,
        contender_id,
        engine=engine,
        engine_version=engine_version,
        trigger=trigger,
    )
    payload: dict[str, Any] = {"run_id": run_id, "allow_over_budget": allow_over_budget}
    if early_stop is not None:
        payload["early_stop"] = early_stop
    if max_cases:
        payload["max_cases"] = max_cases
    job_id = JobQueue(store).enqueue(
        org_id, "run", payload, dedup_key=f"{org_id}:run:{run_id}", owner=owner
    )
    return run_id, job_id
