"""Freezing a benchmark from stored traffic.

1. **Candidates.** Requests whose full body was kept and whose call succeeded.
2. **De-duplicate.** Requests asking the same thing (same conversation once case and whitespace
   are folded, same tools) collapse to the newest one, so a retried call or a popular template
   is not counted ten times. Near-duplicate detection is left to richer engines.
3. **Stratify.** Each request gets a stratum from its input length and whether the model called
   a tool. Cases are allocated to strata in proportion to traffic (largest remainder), with at
   least one case for every stratum seen, so rare shapes are present but do not dominate.
4. **Shuffle.** The chosen cases are put in a seeded random order. Any prefix is then a fair
   sample, which is what makes stopping a run early valid.
5. **Seal.** The content is hashed (``lock_hash``); a benchmark that no longer matches its hash
   refuses to run.
"""

from __future__ import annotations

import hashlib
import json
import random
import re
from collections import Counter, defaultdict
from collections.abc import Sequence
from typing import Any

from modelsure.eval.baseline.checks import infer_checks
from modelsure.eval.types import BenchCase, Benchmark, Output, StoredRequest, WorkloadInfo
from modelsure.store.ids import canonical_json, sha256_hex

_SPACE = re.compile(r"\s+")
LENGTH_BUCKETS: tuple[tuple[int, str], ...] = ((500, "short"), (2000, "medium"))


def _normalised_input(body: dict[str, Any]) -> str:
    messages = [
        {**m, "content": _SPACE.sub(" ", str(m.get("content") or "")).strip().casefold()}
        for m in body.get("messages") or []
    ]
    return sha256_hex(canonical_json([messages, body.get("tools")]))


def stratum_of(request: StoredRequest) -> str:
    length = next((name for limit, name in LENGTH_BUCKETS if request.input_tokens < limit), "long")
    calls_tool = bool((request.body.get("response") or {}).get("tool_calls"))
    return f"{length}-tool" if calls_tool else length


def allocate(sizes: dict[str, int], total: int) -> dict[str, int]:
    """Split ``total`` cases across strata in proportion to ``sizes`` (largest remainder).

    Every non-empty stratum gets at least one case when ``total`` allows it, and no stratum gets
    more cases than it has requests.
    """
    available = sum(sizes.values())
    total = min(total, available)
    if total <= 0:
        return dict.fromkeys(sizes, 0)
    shares = {k: total * v / available for k, v in sizes.items()}
    counts = {k: min(sizes[k], int(s)) for k, s in shares.items()}
    for key in sorted(sizes, key=lambda k: -sizes[k]):
        if counts[key] == 0 and sizes[key] > 0 and sum(counts.values()) < total:
            counts[key] = 1
    remainders = sorted(sizes, key=lambda k: (shares[k] - int(shares[k]), sizes[k]), reverse=True)
    while sum(counts.values()) < total:
        grew = False
        for key in remainders:
            if counts[key] < sizes[key] and sum(counts.values()) < total:
                counts[key] += 1
                grew = True
        if not grew:
            break
    while sum(counts.values()) > total:
        largest = max(counts, key=lambda k: counts[k])
        counts[largest] -= 1
    return counts


def _baseline_output(request: StoredRequest) -> Output:
    response = request.body.get("response") or {}
    return Output(
        content=response.get("content"),
        tool_calls=response.get("tool_calls"),
        input_tokens=request.input_tokens,
        output_tokens=request.output_tokens,
        reasoning_tokens=request.reasoning_tokens,
        first_token_ms=request.first_token_ms,
        total_ms=request.total_ms,
    )


def freeze_benchmark(
    workload: WorkloadInfo,
    requests: Sequence[StoredRequest],
    *,
    version: int,
    target_cases: int,
    margin_pts: float,
    created_at: str,
    engine: str = "baseline",
) -> Benchmark:
    """Freeze up to ``target_cases`` cases from ``requests``. Raises ``ValueError`` if none."""
    usable = [r for r in requests if r.body.get("messages") and _has_answer(r)]
    newest: dict[str, StoredRequest] = {}
    for request in sorted(usable, key=lambda r: (r.ts, r.id)):
        newest[_normalised_input(request.body)] = request
    unique = list(newest.values())
    if not unique:
        raise ValueError(
            f"Workload '{workload.id}' has no requests with a kept body to build a benchmark from. "
            "Send traffic with message content, or import a file of past requests."
        )

    seed = int(hashlib.sha256(f"{workload.id}:v{version}".encode()).hexdigest()[:12], 16)
    rng = random.Random(seed)
    by_stratum: dict[str, list[StoredRequest]] = defaultdict(list)
    for request in sorted(unique, key=lambda r: r.id):
        by_stratum[stratum_of(request)].append(request)
    counts = allocate({k: len(v) for k, v in by_stratum.items()}, target_cases)
    chosen: list[tuple[str, StoredRequest]] = []
    for stratum, members in sorted(by_stratum.items()):
        chosen.extend((stratum, r) for r in rng.sample(members, counts[stratum]))
    rng.shuffle(chosen)

    bench_id = f"{workload.id}-v{version}"
    cases = tuple(
        BenchCase(
            id=f"{bench_id}:c{index + 1:04d}",
            index=index,
            stratum=stratum,
            messages=request.body["messages"],
            tools=request.body.get("tools"),
            params=request.body.get("params") or {},
            baseline=_baseline_output(request),
            source_request_id=request.id,
            input_hash=_normalised_input(request.body),
        )
        for index, (stratum, request) in enumerate(chosen)
    )
    traffic = Counter(stratum_of(r) for r in unique)
    strata = [
        {
            "id": stratum,
            "share_of_traffic_pct": round(100 * traffic[stratum] / len(unique), 1),
            "cases": counts[stratum],
        }
        for stratum in sorted(by_stratum)
    ]
    prompts = Counter(
        "\n\n".join(m["content"] for m in c.messages if m["role"] == "system") for c in cases
    )
    tool_sets = Counter(canonical_json(c.tools) for c in cases if c.tools)
    bench = Benchmark(
        id=bench_id,
        workload_id=workload.id,
        version=version,
        created_at=created_at,
        system_prompt=prompts.most_common(1)[0][0] if prompts else "",
        tools=json.loads(tool_sets.most_common(1)[0][0]) if tool_sets else None,
        cases=cases,
        strata=strata,
        checks=infer_checks(cases),
        margin_pts=margin_pts,
        critical=workload.critical,
        baseline_model=workload.baseline_model,
        baseline_provider=workload.baseline_provider,
        streaming=workload.streaming,
        engine=engine,
    )
    return bench.sealed()


def _has_answer(request: StoredRequest) -> bool:
    response = request.body.get("response") or {}
    return response.get("content") is not None or bool(response.get("tool_calls"))
