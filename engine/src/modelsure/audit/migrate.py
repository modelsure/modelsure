"""`modelsure migrate`: from a retiring or repriced model to a tested shortlist, in one command.

Planning happens here and needs nothing but the model feed and the traffic file: find the workloads
that run the `--from` model, take up to 150 replayable requests from each, suggest models to compare
and estimate what the test calls cost. Running the comparison is the evaluation engine's job and
goes through the single adapter `run_with_engine`, so the engine can change without touching this
module.
"""

from __future__ import annotations

import datetime as dt
from collections import Counter
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any

from modelsure.feed import Feed, Model

if TYPE_CHECKING:
    from modelsure.ingest.record import RequestRecord

MAX_CASES = 150
#: Answers from another model are rarely the same length as today's. The range allows for that.
LOW_FACTOR, HIGH_FACTOR = 0.8, 1.25
SOURCES = ("langfuse", "langsmith", "litellm-s3")


class MigrateError(Exception):
    """An expected failure. The message says what happened and what to do next."""


class EngineUnavailable(MigrateError):
    """This installation has no evaluation engine to run the comparison."""


@dataclass(frozen=True)
class Candidate:
    """A model to compare, and why it was picked, in plain words."""

    model: str
    reason: str


@dataclass(frozen=True)
class Workload:
    """One job the `--from` model does, with the requests that will become its test cases."""

    key: str
    name: str
    requests: int
    cases: tuple[RequestRecord, ...]


@dataclass(frozen=True)
class Estimate:
    """US dollars for the test calls. `unpriced` lists models the feed has no price for."""

    usd: float
    low: float
    high: float
    unpriced: tuple[str, ...] = ()


@dataclass(frozen=True)
class MigrationPlan:
    """Everything decided before any model is called. This is what the engine adapter receives."""

    from_model: str
    from_feed_id: str | None
    input_path: Path
    total_requests: int
    workloads: tuple[Workload, ...]
    candidates: tuple[Candidate, ...]
    estimate: Estimate
    max_cases: int = MAX_CASES
    skipped: tuple[str, ...] = field(default=())


def read_traffic(
    path: Path, from_model: str, feed: Feed, *, max_cases: int = MAX_CASES
) -> tuple[int, list[Workload], list[str]]:
    """Read a traffic export and group the requests that ran `from_model` by workload.

    Returns the number of requests read, the workloads (largest first), and the names of workloads
    skipped because none of their requests carries a body to replay.
    """
    from modelsure.importers import ImportFailed, detect, iter_items
    from modelsure.ingest.grouping import fingerprint, suggest_name
    from modelsure.ingest.record import RecordError

    if not path.is_file():
        raise MigrateError(f"{path} does not exist. Pass the JSONL export with --input.")
    try:
        importer = detect(path)
    except ImportFailed as exc:
        raise MigrateError(str(exc)) from None

    wanted = _same_model(from_model, feed)
    total = 0
    seen_models: Counter[str] = Counter()
    groups: dict[str, list[RequestRecord]] = {}
    for _, item in iter_items(path):
        if isinstance(item, RecordError):
            continue
        try:
            record = importer.parse_item(item)
        except RecordError:
            continue
        if record is None:
            continue
        total += 1
        seen_models[record.model] += 1
        if wanted(record.model):
            groups.setdefault(fingerprint(record), []).append(record)

    if not groups:
        top = ", ".join(f"{m} ({n:,})" for m, n in seen_models.most_common(5)) or "none"
        raise MigrateError(
            f"No request in {path.name} uses {from_model}. Models in the file: {top}."
        )

    workloads, skipped = [], []
    for key, records in sorted(groups.items(), key=lambda kv: -len(kv[1])):
        name = suggest_name(records[0], key)
        cases = tuple(r for r in records if r.has_body)[:max_cases]
        if cases:
            workloads.append(Workload(key, name, len(records), cases))
        else:
            skipped.append(name)
    if not workloads:
        raise MigrateError(
            f"The requests that use {from_model} have no message bodies, so there is nothing to "
            "replay. Export them with prompts and answers included, then run this again."
        )
    return total, workloads, skipped


def suggest_candidates(feed: Feed, from_model: str, *, limit: int = 3) -> list[Candidate]:
    """Up to `limit` models worth testing instead of `from_model`, from the feed alone.

    In order: the replacement the provider names (or else the newest model of the same maker and
    tier), the closest cheaper model from another maker, and an open-weight model. Models that
    retire within 90 days are never suggested. Whether an endpoint serves them is checked when the
    run starts.
    """
    current = feed.find(from_model)
    if current is None:
        return []

    def usable(m: Model) -> bool:
        return (
            m.id != current.id
            and m.status == "ga"
            and m.retires_on is None
            and m.prices is not None
        )

    picks: list[Candidate] = []
    chosen: set[str] = set()

    def take(models: Iterable[Model], reason: str, key: Callable[[Model], Any]) -> None:
        pool = [m for m in models if m.id not in chosen]
        if pool:
            best = max(pool, key=key)
            picks.append(Candidate(best.id, reason))
            chosen.add(best.id)

    named = [m for m in (feed.find(r) for r in current.replacements) if m and usable(m)]
    if named:
        picks.append(Candidate(named[0].id, "named replacement"))
        chosen.add(named[0].id)
    else:
        take(
            (
                m
                for m in feed.models
                if usable(m)
                and m.provider == current.provider
                and m.released_on is not None
                and (current.tier is None or m.tier == current.tier)
                and (current.released_on is None or m.released_on > current.released_on)
            ),
            "newer, same maker",
            key=lambda m: (m.released_on, m.id),
        )

    if current.prices is not None:
        ceiling = _blended(current)
        take(
            (
                m
                for m in feed.models
                if usable(m)
                and not m.open_weight
                and m.provider != current.provider
                and m.prices is not None
                and m.prices.confirmed
                and _blended(m) < ceiling
            ),
            "cheaper",
            key=lambda m: (m.tier == current.tier, _blended(m), m.id),
        )

    take(
        (m for m in feed.models if usable(m) and m.open_weight and m.released_on is not None),
        "open weight",
        key=lambda m: (
            current.prices is None or _blended(m) <= _blended(current),
            m.released_on,
            m.id,
        ),
    )
    return picks[:limit]


def estimate_cost(
    feed: Feed,
    workloads: Sequence[Workload],
    models: Sequence[str],
    *,
    today: dt.date | None = None,
) -> Estimate:
    """The list-price cost of sending every test case to every model, with the recorded token
    counts.
    """
    total, unpriced = 0.0, []
    for model in models:
        price = feed.price(model, today)
        if price is None:
            unpriced.append(model)
            continue
        for workload in workloads:
            for case in workload.cases:
                total += price.cost(case.input_tokens, case.output_tokens, case.cached_tokens)
    return Estimate(total, total * LOW_FACTOR, total * HIGH_FACTOR, tuple(unpriced))


def plan_migration(
    feed: Feed,
    from_model: str,
    input_path: Path,
    *,
    to: Sequence[str] = (),
    today: dt.date | None = None,
    max_cases: int = MAX_CASES,
) -> MigrationPlan:
    """Read the traffic, pick the models and price the run. Makes no network call."""
    total, workloads, skipped = read_traffic(input_path, from_model, feed, max_cases=max_cases)
    if to:
        candidates = [Candidate(m, "your choice") for m in to]
    else:
        candidates = suggest_candidates(feed, from_model)
    if not candidates:
        raise MigrateError(
            f"The model feed has no suggestions for {from_model}. "
            "Name the models to compare with --to, for example --to gpt-6-luna,claude-haiku-5-5."
        )
    estimate = estimate_cost(feed, workloads, [c.model for c in candidates], today=today)
    found = feed.find(from_model)
    return MigrationPlan(
        from_model=from_model,
        from_feed_id=found.id if found else None,
        input_path=input_path,
        total_requests=total,
        workloads=tuple(workloads),
        candidates=tuple(candidates),
        estimate=estimate,
        max_cases=max_cases,
        skipped=tuple(skipped),
    )


def run_with_engine(plan: MigrationPlan, *, detail: bool, as_json: bool) -> str:
    """Run the comparison and return what to print. The one seam between `migrate` and the engine.

    It expects `modelsure.eval.migration.run(plan, *, detail, as_json) -> str`, which stores the
    plan's cases as one frozen benchmark per workload, runs the current and candidate models and the
    AI judge through the configured endpoints (stopping at `budget.max_run_usd`), and returns the
    comparison in `modelsure matrix` layout, or `modelsure.matrix/v1` JSON when `as_json`.
    """
    try:
        from modelsure.eval.migration import run  # type: ignore[import-not-found]
    except ImportError:
        raise EngineUnavailable(
            "This version of modelsure can plan a migration but has no evaluation engine to run it "
            "yet. Upgrade modelsure, or run the same steps with `modelsure import`, "
            "`modelsure bench build` and `modelsure run`."
        ) from None
    result: str = run(plan, detail=detail, as_json=as_json)
    return result


def describe(plan: MigrationPlan) -> list[str]:
    """The lines printed before the cost question, as in the docs example."""
    count = len(plan.workloads)
    lines = [
        f"Read {plan.total_requests:,} requests · {count} workload{'s' if count != 1 else ''} "
        f"run{'s' if count == 1 else ''} {plan.from_model}"
    ]
    sizes = [len(w.cases) for w in plan.workloads]
    if len(set(sizes)) == 1:
        each = " each" if count > 1 else ""
        lines.append(f"Benchmarks: {sizes[0]} test case{'s' if sizes[0] != 1 else ''}{each}")
    else:
        lines.append(f"Benchmarks: {_and([str(s) for s in sizes])} test cases")
    if plan.skipped:
        lines.append(f"Skipped, no message bodies to replay: {', '.join(plan.skipped)}")
    picks = ", ".join(f"{c.model} ({c.reason})" for c in plan.candidates)
    lines.append(f"Models to compare: {picks}")
    return lines


def cost_line(estimate: Estimate) -> str:
    """`Estimated cost: about $9 (between $7 and $11) on your keys.`"""
    if estimate.usd == 0 and estimate.unpriced:
        return (
            f"Estimated cost: unknown, the model feed has no price for {_and(estimate.unpriced)}."
        )
    text = (
        f"Estimated cost: about {_usd(estimate.usd)} (between {_usd(estimate.low)} and "
        f"{_usd(estimate.high)}) on your keys."
    )
    if estimate.unpriced:
        text += f" Not counted, no price known: {_and(estimate.unpriced)}."
    return text


def _same_model(from_model: str, feed: Feed) -> Callable[[str], bool]:
    """Match records that ran the `--from` model under any of its names."""
    target = feed.find(from_model)
    bare = from_model.rsplit("/", 1)[-1].lower()
    if target is None:
        return lambda name: name.rsplit("/", 1)[-1].lower() == bare

    def matches(name: str) -> bool:
        found = feed.find(name)
        return found is not None and found.id == target.id

    return matches


def _blended(model: Model) -> float:
    """One number to rank prices by: a typical mix of three input tokens to one output token."""
    assert model.prices is not None
    return (3 * model.prices.input_per_m + model.prices.output_per_m) / 4


def _usd(amount: float) -> str:
    if amount < 1:
        return f"${amount:.2f}"
    return f"${amount:,.0f}"


def _and(items: Sequence[str]) -> str:
    items = list(items)
    if len(items) <= 1:
        return "".join(items)
    return f"{', '.join(items[:-1])} and {items[-1]}"
