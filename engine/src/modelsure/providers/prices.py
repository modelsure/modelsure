"""Model prices and who makes each model.

Order of trust: prices set in ``modelsure.yaml`` (a negotiated discount, a self-hosted model),
then the signed model feed (:mod:`modelsure.feed`), then the small table bundled here. The maker
("provider") matters as much as the price: the AI judge must come from a different maker than
both models it compares.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from functools import cache
from importlib import resources
from pathlib import Path
from typing import Any

from modelsure.config import PriceOverride

_ROUTE_PREFIX = re.compile(
    r"^(?:openai|anthropic|google|gemini|vertex_ai|bedrock|azure|openrouter|together_ai|together|"
    r"fireworks_ai|fireworks|groq|deepinfra|hosted_vllm|vllm|ollama|mistral|xai|deepseek)/"
)
_MAKERS: tuple[tuple[str, str], ...] = (
    (r"^(?:gpt|o\d|chatgpt|text-davinci|openai)", "openai"),
    (r"^(?:claude|anthropic)", "anthropic"),
    (r"^(?:gemini|gemma|google)", "google"),
    (r"^(?:llama|meta|muse)", "meta"),
    (r"^(?:qwen|alibaba)", "alibaba"),
    (r"^(?:mistral|ministral|magistral|devstral|codestral|mixtral)", "mistral"),
    (r"^deepseek", "deepseek"),
    (r"^grok", "xai"),
    (r"^(?:command|aya|cohere)", "cohere"),
    (r"^(?:amazon|nova)", "amazon"),
    (r"^(?:kimi|moonshot)", "moonshot"),
    (r"^(?:glm|zai)", "zhipu"),
    (r"^(?:nvidia|nemotron)", "nvidia"),
)


@dataclass(frozen=True)
class ModelInfo:
    """What ModelSure knows about one model. Prices are USD per million tokens."""

    id: str
    provider: str | None
    open_weight: bool | None
    input_price_per_m: float | None
    output_price_per_m: float | None
    source: str

    @property
    def priced(self) -> bool:
        return self.input_price_per_m is not None and self.output_price_per_m is not None

    def cost(self, input_tokens: int, output_tokens: int) -> float:
        """USD for one call. Reasoning tokens are billed as output and must be included there."""
        if self.input_price_per_m is None or self.output_price_per_m is None:
            return 0.0
        return (
            input_tokens * self.input_price_per_m + output_tokens * self.output_price_per_m
        ) / 1e6


def bare_model_id(model: str) -> str:
    """``bedrock/us.anthropic.claude-x`` → ``claude-x``; ``openai/gpt-5`` → ``gpt-5``."""
    name = _ROUTE_PREFIX.sub("", model.strip().lower())
    name = re.sub(r"^(?:us|eu|apac|global|jp)\.", "", name)
    return re.sub(r"^(?:anthropic|openai|meta|amazon|google)\.", "", name)


def guess_provider(model: str) -> str | None:
    """The maker of a model from its name alone, for models no catalogue knows."""
    name = bare_model_id(model)
    if "/" in name:
        name = name.split("/", 1)[1]
    for pattern, maker in _MAKERS:
        if re.match(pattern, name):
            return maker
    return None


@cache
def _bundled() -> dict[str, dict[str, Any]]:
    raw = (resources.files("modelsure.providers") / "prices.json").read_text(encoding="utf-8")
    index: dict[str, dict[str, Any]] = {}
    for entry in json.loads(raw)["models"]:
        for name in (entry["id"], *entry.get("aliases", [])):
            index.setdefault(name.lower(), entry)
            index.setdefault(bare_model_id(name), entry)
    return index


class PriceCatalogue:
    """Look up prices and makers. Build one per process; lookups are cheap."""

    def __init__(
        self,
        overrides: dict[str, PriceOverride] | None = None,
        *,
        data_dir: Path | None = None,
        use_feed: bool = True,
    ) -> None:
        self._overrides = {k.lower(): v for k, v in (overrides or {}).items()}
        self._feed: Any = None
        if use_feed:
            try:
                from modelsure.feed import load_feed
            except ImportError:
                self._feed = None
            else:
                self._feed = load_feed(data_dir=data_dir)

    @property
    def notice(self) -> str | None:
        """A one-line note when prices come from an older copy of the feed."""
        return getattr(self._feed, "notice", None)

    def lookup(self, model: str) -> ModelInfo:
        """Everything known about ``model``. Unknown models come back unpriced, never guessed."""
        key = model.strip().lower()
        from_feed = self._from_feed(model)
        bundled = _bundled().get(key) or _bundled().get(bare_model_id(model))
        provider = (
            (from_feed.provider if from_feed else None)
            or (bundled or {}).get("provider")
            or guess_provider(model)
        )
        override = self._overrides.get(key)
        if override is not None:
            return ModelInfo(
                model, provider, from_feed.open_weight if from_feed else None,
                override.input, override.output, "config",
            )  # fmt: skip
        if from_feed is not None and from_feed.priced:
            return from_feed
        if bundled is not None:
            return ModelInfo(
                bundled["id"],
                provider,
                bool(bundled.get("open_weight")),
                float(bundled["input_price_per_m"]),
                float(bundled["output_price_per_m"]),
                "bundled",
            )
        if from_feed is not None:
            return from_feed
        return ModelInfo(model, provider, None, None, None, "unknown")

    def _from_feed(self, model: str) -> ModelInfo | None:
        if self._feed is None:
            return None
        found = self._feed.find(model)
        if found is None:
            return None
        price = self._feed.price(found.id)
        return ModelInfo(
            found.id,
            found.provider,
            found.open_weight,
            price.input_per_m if price else None,
            price.output_per_m if price else None,
            "feed",
        )
