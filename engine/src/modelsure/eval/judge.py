"""Choosing the AI judge (docs/13 §2.3).

A judge from the same maker as either model may favour its own family's style, so the judge must
come from a third maker. In order of preference:

1. ``third_family``: a closed frontier model from a third maker, already reachable.
2. ``open_weight``: an open-weight model from a third maker on a gateway or cloud the team
   already uses, so nobody has to sign up with a new vendor to get an answer.
3. ``cloud_trial``: ModelSure Cloud's opt-in trial judge, never for critical workloads.

When none applies the run still happens, but answers that differ cannot be compared, so the
result says "not enough evidence" and names what to add.
"""

from __future__ import annotations

from collections.abc import Sequence

from modelsure.eval.types import JudgeChoice, ModelTarget


def select_judge(
    candidates: Sequence[ModelTarget],
    *,
    baseline_provider: str | None,
    contender_provider: str | None,
    cloud_trial: ModelTarget | None = None,
    critical: bool = False,
) -> JudgeChoice:
    """Pick the first suitable judge, in the tier order above."""
    involved = {p for p in (baseline_provider, contender_provider) if p}
    independent = [c for c in candidates if c.provider and c.provider not in involved]
    for candidate in independent:
        if not candidate.open_weight:
            return JudgeChoice(
                candidate, "third_family", f"{candidate.model_id} is made by a third provider."
            )
    for candidate in independent:
        if candidate.open_weight:
            return JudgeChoice(
                candidate,
                "open_weight",
                f"{candidate.model_id} is an open-weight model from a third provider.",
            )
    if cloud_trial is not None and not critical:
        return JudgeChoice(cloud_trial, "cloud_trial", "Using the ModelSure Cloud trial judge.")
    makers = " and ".join(sorted(involved)) or "the two models"
    unknown = [c.model_id for c in candidates if not c.provider]
    detail = f" ({', '.join(unknown)} could not be matched to a provider.)" if unknown else ""
    return JudgeChoice(
        None,
        None,
        f"No judge from a provider other than {makers} is set up.{detail} Add one under "
        "'judge.models' in modelsure.yaml so answers that differ can be compared.",
    )
