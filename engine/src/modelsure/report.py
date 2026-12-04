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


def result_rows(results: Sequence[tuple[str, dict[str, Any]]]) -> list[list[str]]:
    """One table row per ``(workload, run result)``."""
    rows = []
    for workload, result in results:
        rows.append(
            [
                workload,
                result["contender_id"],
                ANSWERS[result["verdict"]],
                f"{points(result['quality_diff_pts'])} "
                f"({points(result['ci_low'])} to {points(result['ci_high'])})",
                percent(result.get("cost_delta_pct")),
                millis(result["latency"].get("total_p95_ms")),
                str(result["n"]),
            ]
        )
    return rows


RESULT_HEADERS = (
    "Workload",
    "Model",
    "Answer",
    "Quality vs current (points)",
    "Cost",
    "Slowest 5%",
    "Cases",
)
