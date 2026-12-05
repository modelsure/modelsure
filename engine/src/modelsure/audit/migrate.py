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
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any

from modelsure.feed import Feed, Price
from modelsure.report import plural
from modelsure.suggest import Rules, suggest

if TYPE_CHECKING:
    from modelsure.ingest.record import RequestRecord
    from modelsure.store import Store

MAX_CASES = 150
#: Answers from another model are rarely the same length as today's. The range allows for that.
LOW_FACTOR, HIGH_FACTOR = 0.8, 1.25
SOURCES = ("langfuse", "langsmith", "litellm-s3")


class MigrateError(Exception):
    """An expected failure. The message says what happened and what to do next."""


class NothingFinished(MigrateError):
    """No comparison finished. ``output`` is still worth printing: it says why for each model."""

    def __init__(self, output: str) -> None:
        super().__init__(output)
        self.output = output


class EngineUnavailable(MigrateError):
    """This installation has no evaluation engine to run the comparison."""


@dataclass(frozen=True)
class Candidate:
    """A model to compare, and why it was picked, in plain words."""

    model: str
    reason: str


@dataclass(frozen=True)
class Workload:
    """One job the `--from` model does, with the requests that will become its test cases.

    From stored traffic, ``workload_id`` names the stored workload and ``current_bench`` its
    current benchmark, which the run uses as it is.
    """

    key: str
    name: str
    requests: int
    cases: tuple[RequestRecord, ...]
    workload_id: str | None = None
    current_bench: str | None = None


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
    #: The traffic file, or None when the plan uses traffic already stored.
    input_path: Path | None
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


def read_stored(
    store: Store, org_id: str, from_model: str, feed: Feed, *, max_cases: int = MAX_CASES
) -> tuple[int, list[Workload], list[str]]:
    """Like :func:`read_traffic`, from the traffic already stored: the workloads whose current
    model is `from_model`, with their requests kept in full.
    """
    from modelsure.ingest.record import RequestRecord

    wanted = _same_model(from_model, feed)
    benches = {b["id"]: b for b in store.list_benchmarks(org_id)}
    total, workloads, skipped, seen = 0, [], [], []
    for row in store.list_workloads(org_id):
        bench = benches.get(row.get("current_bench_id") or "")
        model = ((bench or {}).get("summary") or {}).get("baseline_model") or row.get(
            "baseline_model"
        )
        if not model:
            continue
        seen.append(f"{row['id']} ({model})")
        if not wanted(str(model)):
            continue
        total += int(row.get("request_count") or 0)
        cases = tuple(
            RequestRecord(
                ts=r["ts"], model=r["model"], input_tokens=r["input_tokens"],
                output_tokens=r["output_tokens"], cached_tokens=r["cached_tokens"],
            )
            for r in store.bodied_requests(
                org_id, row["id"], limit=int(bench["case_count"]) if bench else max_cases
            )
        )  # fmt: skip
        if cases or bench is not None:
            workloads.append(
                Workload(row["id"], row["id"], int(row.get("request_count") or 0), cases,
                         row["id"], bench["id"] if bench else None)
            )  # fmt: skip
        else:
            skipped.append(row["id"])
    if not workloads and not skipped:
        found = ", ".join(seen[:5]) or "none yet"
        raise MigrateError(
            f"No stored traffic uses {from_model} (workloads stored: {found}). Import your logs "
            "first with 'modelsure import FILE', or pass the export with --input FILE."
        )
    if not workloads:
        raise MigrateError(
            f"The stored requests that use {from_model} were not kept in full, so there is "
            "nothing to replay. Import an export with prompts and answers, or pass it with --input."
        )
    return total, workloads, skipped


def suggest_candidates(
    feed: Feed, from_model: str, *, limit: int = 3, rules: Rules | None = None
) -> list[Candidate]:
    """Up to `limit` models worth testing instead of `from_model`, from the feed alone.

    The choice is :func:`modelsure.suggest.suggest`, shared with the API, so `migrate` and the app
    suggest the same models. Whether an endpoint serves them is checked when the run starts.
    """
    return [
        Candidate(
            s.model,
            _SHORT_REASONS[s.group]
            if s.price or s.group != "open_weight"
            else "open weight, cost unknown",
        )
        for s in suggest(feed, [from_model], rules=rules, limit=limit)
    ]


_SHORT_REASONS = {
    "replacement": "named replacement",
    "newer": "newer, same maker",
    "cheaper": "cheaper",
    "open_weight": "open weight",
}


def estimate_cost(
    feed: Feed,
    workloads: Sequence[Workload],
    models: Sequence[str],
    *,
    today: dt.date | None = None,
    prices: Mapping[str, tuple[float, float]] | None = None,
) -> Estimate:
    """The cost of sending every test case to every model, with the recorded token counts.

    ``prices`` (USD per million input and output tokens, by the name given) win over the feed's
    list prices; ``model@endpoint`` names are priced as the model.
    """
    total, unpriced = 0.0, []
    given = {k.lower(): v for k, v in (prices or {}).items()}
    for model in models:
        bare = model.partition("@")[0]
        typed = given.get(model.lower()) or given.get(bare.lower())
        price = (
            Price(input_per_m=typed[0], output_per_m=typed[1], cached_input_per_m=None)
            if typed
            else feed.price(bare, today)
        )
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
    input_path: Path | None,
    *,
    to: Sequence[str] = (),
    today: dt.date | None = None,
    max_cases: int = MAX_CASES,
    rules: Rules | None = None,
    prices: Mapping[str, tuple[float, float]] | None = None,
    store: Store | None = None,
    org_id: str | None = None,
) -> MigrationPlan:
    """Read the traffic, pick the models and price the run. Makes no network call.

    With no ``input_path``, the traffic already in ``store`` is used.
    """
    if input_path is not None:
        total, workloads, skipped = read_traffic(input_path, from_model, feed, max_cases=max_cases)
    elif store is not None and org_id is not None:
        total, workloads, skipped = read_stored(
            store, org_id, from_model, feed, max_cases=max_cases
        )
    else:
        raise MigrateError("Pass the traffic to test with --input FILE.")
    if to:
        candidates = [Candidate(m, "your choice") for m in to]
    else:
        candidates = suggest_candidates(feed, from_model, rules=rules)
    if not candidates:
        narrowed = rules is not None and (rules.open_weight_only or rules.hosts)
        raise MigrateError(
            f"The model feed has no suggestions for {from_model}"
            + (" within the hosts and kinds of model allowed" if narrowed else "")
            + ". Name the models to compare with --to, for example "
            "--to gpt-6-luna,claude-haiku-5-5."
        )
    estimate = estimate_cost(
        feed, workloads, [c.model for c in candidates], today=today, prices=prices
    )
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


def run_with_engine(plan: MigrationPlan, *, detail: bool, as_json: bool, **options: Any) -> str:
    """Run the comparison and return what to print. The one seam between `migrate` and the engine.

    It expects `modelsure.eval.migration.run(plan, *, detail, as_json, **options) -> str`, where
    `options` (settings, owner, endpoint) are passed only when given, which stores the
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
    given = {k: v for k, v in options.items() if v is not None}
    result: str = run(plan, detail=detail, as_json=as_json, **given)
    return result


def describe(plan: MigrationPlan) -> list[str]:
    """The lines printed before the cost question, as in the docs example."""
    count = len(plan.workloads)
    runs = f"{plural(count, 'workload')} run{'s' if count == 1 else ''} {plan.from_model}"
    if plan.input_path is None:
        lines = [
            f"No --input given, so this uses the traffic already stored: "
            f"{plural(plan.total_requests, 'request')} · {runs}"
        ]
        for workload in plan.workloads:
            if workload.current_bench:
                lines.append(
                    f"{workload.name}: uses its current benchmark {workload.current_bench}"
                )
            else:
                lines.append(f"{workload.name}: a first benchmark will be built")
    else:
        lines = [f"Read {plural(plan.total_requests, 'request')} · {runs}"]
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


def _usd(amount: float) -> str:
    if amount < 1:
        return f"${amount:.2f}"
    return f"${amount:,.0f}"


def _and(items: Sequence[str]) -> str:
    items = list(items)
    if len(items) <= 1:
        return "".join(items)
    return f"{', '.join(items[:-1])} and {items[-1]}"
