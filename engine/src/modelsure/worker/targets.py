"""Turning stored contenders and settings into callable model targets."""

from __future__ import annotations

from modelsure.config import Settings
from modelsure.eval.types import Benchmark, Contender, ModelTarget
from modelsure.providers import PriceCatalogue
from modelsure.store import Row


def target_for(
    settings: Settings,
    catalogue: PriceCatalogue,
    model_id: str,
    endpoint: str | None,
    *,
    provider: str | None = None,
    open_weight: bool | None = None,
    input_price_per_m: float | None = None,
    output_price_per_m: float | None = None,
) -> ModelTarget:
    """A model on an endpoint, with prices and maker filled in from the catalogue if missing."""
    resolved = settings.endpoint(endpoint)
    info = catalogue.lookup(model_id)
    return ModelTarget(
        model_id=model_id,
        base_url=resolved.base_url,
        api_key_env=resolved.api_key_env,
        provider=provider or info.provider,
        open_weight=open_weight if open_weight is not None else info.open_weight,
        input_price_per_m=float(
            input_price_per_m if input_price_per_m is not None else info.input_price_per_m or 0.0
        ),
        output_price_per_m=float(
            output_price_per_m if output_price_per_m is not None else info.output_price_per_m or 0.0
        ),
        max_concurrency=resolved.max_concurrency,
        timeout_s=resolved.timeout_s,
    )


def contender_from_row(settings: Settings, catalogue: PriceCatalogue, row: Row) -> Contender:
    options = row.get("settings") or {}
    return Contender(
        id=row["id"],
        target=target_for(
            settings,
            catalogue,
            row["model_id"],
            row["endpoint"],
            provider=row.get("provider") or None,
            input_price_per_m=row["input_price_per_m"],
            output_price_per_m=row["output_price_per_m"],
        ),
        temperature=options.get("temperature"),
        max_output_tokens=options.get("max_output_tokens"),
    )


def baseline_target(settings: Settings, catalogue: PriceCatalogue, bench: Benchmark) -> ModelTarget:
    """The current model, on the default endpoint, for prices and the noise floor.

    The maker comes from the catalogue when it knows the model, because the recorded provider
    may be a host (``azure``, ``bedrock``) rather than the family that made it.
    """
    maker = catalogue.lookup(bench.baseline_model).provider or bench.baseline_provider
    return target_for(settings, catalogue, bench.baseline_model, None, provider=maker)


def judge_candidates(settings: Settings, catalogue: PriceCatalogue) -> list[ModelTarget]:
    return [
        target_for(
            settings,
            catalogue,
            judge.model,
            judge.endpoint,
            provider=judge.provider,
            open_weight=judge.open_weight,
        )
        for judge in settings.judge.models
    ]
