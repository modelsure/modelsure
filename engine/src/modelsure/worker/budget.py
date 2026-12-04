"""The monthly testing budget: what ModelSure may spend calling models to compare them.

Before a run starts, its estimate is checked against what is left this month (spent on finished
runs plus committed to runs still going). A run that does not fit is held, not dropped: it keeps
its place and the reason is recorded, so raising the budget lets it continue.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from modelsure.config import Settings
from modelsure.store import Store

BUDGET_SETTING = "budget"


@dataclass(frozen=True)
class Budget:
    """``monthly_usd=None`` means no monthly limit; ``0`` means testing is switched off."""

    monthly_usd: float | None
    max_run_usd: float
    early_stop: bool


@dataclass(frozen=True)
class Admission:
    allowed: bool
    message: str
    budget_left_usd: float | None
    over_budget_usd: float


def month_start(now: datetime | None = None) -> datetime:
    now = now or datetime.now(UTC)
    return datetime(now.year, now.month, 1, tzinfo=UTC)


def load_budget(store: Store, settings: Settings, org_id: str) -> Budget:
    """The organisation's saved budget over the configured defaults."""
    saved: dict[str, Any] = store.get_setting(org_id, BUDGET_SETTING) or {}
    monthly = saved.get("monthly_usd", settings.budget.monthly_usd)
    return Budget(
        monthly_usd=None if monthly is None else float(monthly),
        max_run_usd=float(saved.get("max_run_usd", settings.budget.max_run_usd)),
        early_stop=bool(saved.get("early_stop", settings.budget.early_stop)),
    )


def save_budget(store: Store, org_id: str, budget: Budget) -> None:
    store.put_setting(
        org_id,
        BUDGET_SETTING,
        {
            "monthly_usd": budget.monthly_usd,
            "max_run_usd": budget.max_run_usd,
            "early_stop": budget.early_stop,
        },
    )


def admit(
    budget: Budget, *, spent_usd: float, committed_usd: float, estimate_usd: float, allow_over: bool
) -> Admission:
    """Whether a run estimated at ``estimate_usd`` may start now."""
    left = None if budget.monthly_usd is None else budget.monthly_usd - spent_usd - committed_usd
    if allow_over:
        return Admission(True, "Started over budget on request.", left, 0.0)
    if budget.monthly_usd is not None and budget.monthly_usd <= 0:
        return Admission(
            False,
            "The monthly testing budget is $0, so no runs can start. Raise it to continue.",
            0.0,
            estimate_usd,
        )
    if left is not None and estimate_usd > left:
        return Admission(
            False,
            f"This run needs about ${estimate_usd:.2f} but ${max(left, 0):.2f} of this month's "
            "testing budget is left. Raise the budget or wait for next month.",
            left,
            round(estimate_usd - max(left, 0.0), 4),
        )
    if estimate_usd > budget.max_run_usd:
        return Admission(
            False,
            f"This run needs about ${estimate_usd:.2f}, more than the ${budget.max_run_usd:.2f} "
            "limit for one run. Raise the limit or test fewer cases.",
            left,
            round(estimate_usd - budget.max_run_usd, 4),
        )
    return Admission(True, "Within budget.", left, 0.0)
