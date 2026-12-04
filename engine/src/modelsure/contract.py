"""Stored rows in the shapes of ``fixtures/types.ts``, so the app can read live data unchanged.

Each function takes rows from :class:`modelsure.store.Store` and returns plain JSON-ready dicts.
Fields the engine does not measure yet are filled with their documented empty value (``null``,
``[]`` or ``0``), never invented.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from modelsure.eval.types import BenchCase, Benchmark
from modelsure.store import Row

JUDGE_POLICY = "pairwise, both orders, third family, disagreements only"
_OUTCOME_NAMES = {"agree", "better", "worse", "tie", "check_fail", "rule_fail"}


def iso(value: datetime | str | None) -> str | None:
    if value is None or isinstance(value, str):
        return value
    return value.isoformat(timespec="seconds").replace("+00:00", "Z")


def source_to_contract(row: Row) -> dict[str, Any]:
    """``Source``. Replay gaps are not measured yet and come back empty."""
    records = int(row["records_ingested"])
    bodies = int(row["bodies_captured"])
    return {
        "id": row["id"],
        "kind": row["kind"],
        "name": row["name"],
        "team_id": "default",
        "status": row["status"],
        "records_ingested": records,
        "bodies_captured": bodies,
        "content_capture": "full" if records and bodies >= records else "sampled",
        "sample_rate": round(bodies / records, 4) if records else 0.0,
        "connected_at": iso(row["connected_at"]),
        "last_seen_at": iso(row["last_seen_at"]),
        "replay_gaps": [],
    }


def workload_to_contract(
    row: Row, *, monthly_cost_usd: float = 0.0, share_of_spend_pct: float = 0.0
) -> dict[str, Any]:
    """``Workload``. Monthly cost and share of spend are worked out by the caller."""
    return {
        "id": row["id"],
        "name": row["name"],
        "team_id": "default",
        "source_id": row["source_id"],
        "task_type": row["task_type"],
        "description": row["description"],
        "share_of_spend_pct": share_of_spend_pct,
        "monthly_volume": int(row["request_count"]),
        "monthly_cost_usd": monthly_cost_usd,
        "baseline_contender_id": row["baseline_model"],
        "baseline_retires_on": None,
        "critical": bool(row["critical"]),
        "replay_level": "step-level" if row["task_type"] == "agent-step" else "single-call",
        "current_bench_id": row["current_bench_id"],
        "streaming": bool(row["streaming"]),
        "interactive": True,
    }


def contender_to_contract(row: Row) -> dict[str, Any]:
    """``Contender``. ``endpoint_kind`` is always OpenAI-compatible in this release."""
    options = row.get("settings") or {}
    settings: dict[str, Any] = {
        "temperature": options.get("temperature", 0.0),
        "max_output_tokens": options.get("max_output_tokens", 0),
    }
    return {
        "id": row["id"],
        "role": row["role"],
        "label": row["label"],
        "model_id": row["model_id"],
        "provider": row["provider"],
        "endpoint_kind": "openai-compatible",
        "endpoint": row["endpoint"],
        "settings": settings,
        "prompt_version": "recorded",
        "input_price_per_m": row["input_price_per_m"] or 0.0,
        "output_price_per_m": row["output_price_per_m"] or 0.0,
        # An unpriced model has 0 prices marked illustrative and `price_known: false`; its runs
        # never rank as cheaper (see api.results.Results.unpriced).
        "price_source": "illustrative" if row["price_source"] == "unknown" else row["price_source"],
        "price_known": row["price_source"] != "unknown" and row["input_price_per_m"] is not None,
    }


def bench_to_contract(
    row: Row, bench: Benchmark, labels: list[Row] | None = None
) -> dict[str, Any]:
    """``Bench``. Without a measured noise floor, its fields are zero and ``cases`` is 0."""
    summary = row["summary"] or {}
    floor = row.get("noise_floor") or {
        "cases": 0, "outcomes": "", "disagreement_pct": 0.0, "diff_pts": 0.0,
        "ci95_low": 0.0, "ci95_high": 0.0, "captured_at": iso(row["created_at"]),
    }  # fmt: skip
    return {
        "id": row["id"],
        "workload_id": row["workload_id"],
        "version": row["version"],
        "created_at": iso(row["created_at"]),
        "case_count": row["case_count"],
        "strata": bench.strata,
        "margin_pts": bench.margin_pts,
        "lock_hash": row["lock_hash"],
        "baseline_contender_id": row["baseline_contender_id"],
        "system_prompt": bench.system_prompt,
        "tools": [
            {
                "name": t["name"],
                "description": t.get("description", ""),
                "input_schema": t["parameters"],
            }
            for t in bench.tools or []
        ]
        or None,
        "checks": [
            {
                "id": c.id,
                "kind": c.kind,
                "description": c.description,
                "plain_name": c.plain_name,
                "short_name": c.short_name,
            }
            for c in bench.checks
        ],
        "judge_policy": JUDGE_POLICY,
        "label_target": 50 if bench.critical else 30,
        "labels": [label_to_contract(label) for label in labels or []],
        "noise_floor": floor,
        "baseline_tokens": summary.get(
            "baseline_tokens", {"input_total": 0, "output_total": 0, "reasoning_total": 0}
        ),
        "baseline_cost_per_case_usd": 0.0,
    }


def label_to_contract(row: Row) -> dict[str, Any]:
    return {
        "case_id": row["case_id"],
        "contender_id": row["contender_id"],
        "human": row["human"],
        "judge": row["judge"],
        "labelled_at": iso(row["labelled_at"]),
        "reviewer": row.get("reviewer"),
        "criteria": row.get("criteria") or [],
        "second_review": bool(row.get("second_review")),
    }


def run_to_contract(row: Row) -> dict[str, Any]:
    """``Run`` from a finished run row. Raises ``ValueError`` for runs without a result."""
    result = row.get("result")
    if not result:
        raise ValueError(f"Run {row['id']} has no result yet (state: {row['state']}).")
    latency = result["latency"]
    return {
        "id": row["id"],
        "bench_id": row["benchmark_id"],
        "contender_id": row["contender_id"],
        "n": result["n"],
        "outcomes": result["outcomes"],
        "quality_diff_pts": result["quality_diff_pts"],
        "ci_low": result["ci_low"],
        "ci_high": result["ci_high"],
        "ci_level": result["ci_level"],
        "ci95_low": result["ci95_low"],
        "ci95_high": result["ci95_high"],
        "p_noninferior": result["p_noninferior"],
        "margin_pts": result["margin_pts"],
        "verdict": result["verdict"],
        "calibration_mode": "judge_only",
        "check_breakdown": result["check_breakdown"],
        "by_stratum": result["by_stratum"],
        "judge": {k: v for k, v in result["judge"].items() if k != "reason"},
        "tokens": result["tokens"],
        "latency_ms": {"p50": latency["total_p50_ms"], "p95": latency["total_p95_ms"]},
        "cost_per_case_usd": result["cost_per_case_usd"],
        "cost_delta_pct": result["cost_delta_pct"],
        "price_known": result["cost_delta_pct"] is not None,
        "run_cost_usd": result["run_cost_usd"],
        "cached": False,
        "cache_hits": 0,
        "started_at": result["started_at"],
        "finished_at": result["finished_at"],
        "latency": latency,
        "token_ratio_vs_baseline": result["token_ratio_vs_baseline"],
        "judge_tier": result["judge_tier"],
    }


def case_to_contract(
    case: BenchCase,
    bench_id: str,
    results: dict[str, tuple[Row, dict[str, Any] | None]],
) -> dict[str, Any]:
    """``Case``. ``results`` maps contender id to its ``case_results`` row and stored output."""
    baseline = case.baseline
    contenders: dict[str, Any] = {}
    for contender_id, (row, output) in results.items():
        text = (output or {}).get("output")
        contenders[contender_id] = {
            "output": None if row["outcome"] == "agree" else text,
            "tokens": {
                "input": row["input_tokens"],
                "output": row["output_tokens"],
                "reasoning": row["reasoning_tokens"],
            },
            "outcome": row["outcome"] if row["outcome"] in _OUTCOME_NAMES else "tie",
            "failed_checks": row["failed_checks"],
            "judge": row["judge"],
            "reason": row["reason"],
        }
    return {
        "id": case.id,
        "bench_id": bench_id,
        "index": case.index,
        "stratum": case.stratum,
        "messages": [
            {k: v for k, v in m.items() if k in ("role", "content", "tool_call_id")}
            for m in case.messages
            if m["role"] != "system"
        ],
        "baseline": {
            "output": baseline.content or "",
            "tokens": {
                "input": baseline.input_tokens,
                "output": baseline.output_tokens,
                "reasoning": baseline.reasoning_tokens,
            },
        },
        "contenders": contenders,
        "human_label": None,
    }


def activity_to_contract(row: Row) -> dict[str, Any]:
    """``ActivityEntry`` from an audit log row."""
    return {
        "at": iso(row["at"]),
        "actor": row["actor"],
        "action": row["action"],
        "summary": row["summary"],
        "refs": list(row["refs"] or []),
    }
