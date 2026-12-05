"""Turning stored contenders and settings into callable model targets."""

from __future__ import annotations

from dataclasses import replace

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
    """A model on an endpoint, with prices and maker filled in from the catalogue if missing.

    With no endpoint named, the first configured endpoint that lists the model is used, else the
    default one. Prices given here win; otherwise the catalogue prices the model for that
    endpoint's host, and leaves a self-hosted model unpriced until its cost is configured.
    """
    resolved = settings.endpoint_for(model_id, endpoint)
    info = catalogue.lookup(model_id, endpoint=resolved)
    given = input_price_per_m is not None and output_price_per_m is not None
    return ModelTarget(
        model_id=model_id,
        base_url=resolved.base_url,
        api_key_env=resolved.api_key_env,
        provider=provider or info.provider,
        open_weight=open_weight if open_weight is not None else info.open_weight,
        input_price_per_m=input_price_per_m if given else info.input_price_per_m,
        output_price_per_m=output_price_per_m if given else info.output_price_per_m,
        max_concurrency=resolved.max_concurrency,
        timeout_s=resolved.timeout_s,
        request_model=resolved.request_model(model_id),
        endpoint=resolved.name,
        rpm=resolved.rpm,
        tpm=resolved.tpm,
        gateway=resolved.kind == "litellm",
    )


def contender_from_row(settings: Settings, catalogue: PriceCatalogue, row: Row) -> Contender:
    """A stored contender, priced now: typed prices are kept, others are looked up again, so a
    price added after the model was registered is used.
    """
    options = row.get("settings") or {}
    typed = bool(options.get("prices_given"))
    return Contender(
        id=row["id"],
        target=target_for(
            settings,
            catalogue,
            row["model_id"],
            row["endpoint"],
            provider=row.get("provider") or None,
            input_price_per_m=row["input_price_per_m"] if typed else None,
            output_price_per_m=row["output_price_per_m"] if typed else None,
        ),
        temperature=options.get("temperature"),
        max_output_tokens=options.get("max_output_tokens"),
    )


def baseline_target(settings: Settings, catalogue: PriceCatalogue, bench: Benchmark) -> ModelTarget:
    """The current model, for prices and the noise floor.

    It is called on the first endpoint that lists it, else the default endpoint; never on an
    endpoint nobody configured. The maker comes from the catalogue when it knows the model,
    because the recorded provider may be a host (``azure``, ``bedrock``) rather than the family
    that made it.
    """
    return current_model_target(settings, catalogue, bench.baseline_model, bench.baseline_provider)


def current_model_target(
    settings: Settings, catalogue: PriceCatalogue, model: str, recorded_provider: str | None
) -> ModelTarget:
    """:func:`baseline_target` from a model id and the provider its traffic recorded."""
    info = catalogue.lookup(model, host=recorded_host(recorded_provider))
    target = target_for(settings, catalogue, model, None, provider=info.provider)
    if any(e.serves(model) for e in settings.endpoints):
        return target
    # Priced where it runs today (its recorded host), not at the endpoint used for test calls.
    return replace(
        target,
        provider=info.provider or recorded_provider,
        input_price_per_m=info.input_price_per_m,
        output_price_per_m=info.output_price_per_m,
    )


_RECORDED_HOSTS = {
    "azure": "azure", "azure_ai": "azure", "azure_openai": "azure",
    "bedrock": "bedrock", "aws_bedrock": "bedrock",
    "vertex_ai": "vertex", "vertex": "vertex", "gcp_vertex": "vertex",
    "openrouter": "openrouter", "fireworks_ai": "fireworks", "fireworks": "fireworks",
    "together_ai": "together", "together": "together", "groq": "groq",
    "hosted_vllm": "self_hosted", "vllm": "self_hosted", "ollama": "self_hosted",
    "openai": "provider_api", "anthropic": "provider_api", "gemini": "provider_api",
}  # fmt: skip


def recorded_host(provider: str | None) -> str | None:
    """The host a logged ``provider`` field names (LiteLLM's ``custom_llm_provider``)."""
    return _RECORDED_HOSTS.get((provider or "").strip().lower())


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
