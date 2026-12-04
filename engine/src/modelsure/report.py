"""Plain-language text for the terminal: aligned tables and one-line answers."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

ANSWERS = {
    "switch": "Switch",
    "dont_switch": "Don't switch",
    "not_enough_evidence": "Not enough evidence",
}


def table(
    headers: Sequence[str], rows: Sequence[Sequence[Any]], *, right: Sequence[int] = ()
) -> str:
    """Columns padded to the widest cell; numbers in ``right`` columns are right-aligned."""
    cells = [
        [str(h) for h in headers],
        *[["" if c is None else str(c) for c in row] for row in rows],
    ]
    widths = [max(len(row[i]) for row in cells) for i in range(len(headers))]

    def line(row: list[str]) -> str:
        return "  ".join(
            cell.rjust(widths[i]) if i in right else cell.ljust(widths[i])
            for i, cell in enumerate(row)
        ).rstrip()

    return "\n".join([line(cells[0]), *(line(row) for row in cells[1:])])


def points(value: float | None) -> str:
    return "–" if value is None else f"{value:+.1f}"


def percent(value: float | None) -> str:
    if value is None:
        return "unknown"
    if abs(value) < 0.5:
        return "same"
    return f"{abs(value):.0f}% {'cheaper' if value < 0 else 'more expensive'}"


def millis(value: float | None) -> str:
    if value is None:
        return "–"
    return f"{value / 1000:.1f} s" if value >= 1000 else f"{value:.0f} ms"


def speed_change(delta_ms: float | None) -> str:
    """``0.4 s slower than today``, ``120 ms faster than today`` or ``same speed as today``."""
    if delta_ms is None:
        return "–"
    if abs(delta_ms) < 50:
        return "same speed as today"
    return f"{millis(abs(delta_ms))} {'slower' if delta_ms > 0 else 'faster'} than today"


def answer(result: dict[str, Any]) -> str:
    """The answer, with a visible flag when the model is too slow for the workload's limit."""
    text = ANSWERS[result["verdict"]]
    if (result.get("latency") or {}).get("exceeds_slo"):
        text += " (too slow)"
    return text


def why(result: dict[str, Any], check_names: dict[str, str] | None = None) -> str | None:
    """The main reason behind a "don't switch" or an unsettled answer: the check that failed
    most often, or how often the judge preferred today's answer.
    """
    if result["verdict"] == "switch":
        return None
    n = int(result.get("n") or 0)
    breakdown = result.get("check_breakdown") or {}
    failed: dict[str, int] = breakdown.get("failed_checks") or {}
    parts = []
    if failed:
        check, count = max(failed.items(), key=lambda kv: (kv[1], kv[0]))
        name = (check_names or {}).get(check) or f"the {check.replace('_', ' ')} check"
        parts.append(f"fails {name} in {count} of {n} cases")
    worse = int(breakdown.get("judged_worse") or 0)
    if worse:
        parts.append(f"judged worse than today's answer in {worse} of {n} cases")
    if not parts:
        return None
    sentence = " and ".join(parts)
    return sentence[0].upper() + sentence[1:] + "."


def judged_by(result: dict[str, Any]) -> str:
    """Which model judged the answers that differed, in one phrase."""
    judge = result.get("judge") or {}
    cases = int(judge.get("judged_cases") or 0)
    if judge.get("model_id"):
        return f"{judge['model_id']} ({cases} case{'s' if cases != 1 else ''} needed judging)"
    if not cases:
        return "no judge needed: the checks settled every case"
    return f"no judge available. {judge.get('reason') or ''}".strip()


def result_rows(results: Sequence[tuple[str, dict[str, Any]]]) -> list[list[str]]:
    """One table row per ``(workload, run result)``.

    ``cost_delta_pct`` is read as given: callers put today's figure there, or None when a price
    is missing, which reads "unknown".
    """
    rows = []
    for workload, result in results:
        latency = result.get("latency") or {}
        rows.append(
            [
                workload,
                result["contender_id"],
                answer(result),
                f"{points(result['quality_diff_pts'])} "
                f"({points(result['ci_low'])} to {points(result['ci_high'])})",
                percent(result.get("cost_delta_pct")),
                millis(latency.get("total_p95_ms")),
                _signed_ms(latency.get("delta_total_p95_ms")),
                str(result["n"]),
            ]
        )
    return rows


def _signed_ms(value: float | None) -> str:
    if value is None:
        return "–"
    if abs(value) < 50:
        return "same"
    return f"{'+' if value > 0 else '−'}{millis(abs(value))}"


RESULT_HEADERS = (
    "Workload",
    "Model",
    "Answer",
    "Quality vs current (points)",
    "Cost",
    "Slowest 5%",
    "vs today",
    "Cases",
)
RESULT_RIGHT = (6, 7)
