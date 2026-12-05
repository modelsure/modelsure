"""Model prices and who makes each model.

Order of trust: prices set in ``modelsure.yaml`` (``prices:``, for one model or one model on one
endpoint), then what your own GPUs cost (an endpoint's ``self_hosting:``), then the signed model
feed (:mod:`modelsure.feed`) for the host the model is billed on, then the small table bundled
here. A model on an endpoint marked ``self_hosted`` never takes a hosted list price: it stays
unpriced, and says so, until you give one. The maker ("provider") matters as much as the price:
the AI judge must come from a different maker than both models it compares.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, replace
from functools import cache
from importlib import resources
from pathlib import Path
from typing import TYPE_CHECKING, Any

from modelsure.config import CostSettings, EndpointSettings, PriceOverride
from modelsure.feed.resolve import NameIndex, parse

if TYPE_CHECKING:
    from modelsure.config import Settings
    from modelsure.feed import Feed, Resolution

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


#: Hosts as people name them, for messages.
HOST_NAMES = {
    "azure": "Azure",
    "bedrock": "Amazon Bedrock",
    "vertex": "Vertex AI",
    "openrouter": "OpenRouter",
    "fireworks": "Fireworks",
    "together": "Together",
    "groq": "Groq",
    "nvidia": "NVIDIA",
    "hugging_face": "Hugging Face",
}


@dataclass(frozen=True)
class ModelInfo:
    """What ModelSure knows about one model. Prices are USD per million tokens.

    ``source`` says where the price came from: ``config``, ``self_hosting``, ``feed``,
    ``bundled``, or ``unknown`` when there is none. ``host`` is where the model is billed
    (``bedrock``, ``openrouter``, ``self_hosted``, …) when that is known.
    """

    id: str
    provider: str | None
    open_weight: bool | None
    input_price_per_m: float | None
    output_price_per_m: float | None
    source: str
    host: str | None = None

    @property
    def priced(self) -> bool:
        return self.input_price_per_m is not None and self.output_price_per_m is not None

    @property
    def self_hosted(self) -> bool:
        return self.host == "self_hosted"

    def cost(self, input_tokens: int, output_tokens: int) -> float:
        """USD for one call. Reasoning tokens are billed as output and must be included there.

        An unpriced model costs 0 here; check :attr:`priced` before comparing costs.
        """
        if self.input_price_per_m is None or self.output_price_per_m is None:
            return 0.0
        return (
            input_tokens * self.input_price_per_m + output_tokens * self.output_price_per_m
        ) / 1e6

    def unpriced_hint(
        self,
        endpoint: str | None = None,
        *,
        gateway: bool = False,
        flags: str = "--input-price and --output-price",
    ) -> str:
        """What to do about a missing price, in one sentence or two.

        ``gateway`` when the model is called through a LiteLLM proxy, where the prefix of the
        model name says which host bills it; ``flags`` names the command's own price options.
        """
        key = f"{self.id}@{endpoint}" if endpoint and endpoint != "default" else self.id
        if self.self_hosted:
            return (
                f"{self.id} runs on your own servers, so it has no list price. Add "
                f"'self_hosting: {{gpu_usd_per_hour: …, tokens_per_second: …}}' to the endpoint, "
                f"or a price for '{key}' under 'prices:' in modelsure.yaml."
            )
        add = (
            f"Add one for '{key}' under 'prices:' in modelsure.yaml (USD per million tokens), "
            f"or pass {flags}."
        )
        where = HOST_NAMES.get(self.host or "")
        if where:
            return (
                f"The model feed has no {where} price for {self.id}, and another host's price "
                f"would be wrong. {add}"
            )
        if gateway:
            name = self.id.rsplit("/", 1)[-1].lower()
            return (
                f"The gateway does not say which host bills {self.id}. Say it under the "
                f"endpoint's 'deployments:', with the host prefix the proxy's config.yaml uses "
                f"(for example '{name}: vertex_ai/{name}'), to use that host's price. {add}"
            )
        return f"No price is known for {self.id}. {add}"


#: Clouds run by a model's maker, which bill its closed models at the maker's own list price when
#: the feed has no separate price there (Gemini on Vertex AI, but not Gemma).
_MAKER_CLOUD = {("vertex", "google")}


def _spelled_host(model: str) -> str | None:
    """The host a gateway prefix names (``fireworks_ai/…`` → ``fireworks``), without the feed."""
    host: str | None = parse(model).host
    return host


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
def _bundled() -> tuple[dict[str, dict[str, Any]], NameIndex]:
    raw = (resources.files("modelsure.providers") / "prices.json").read_text(encoding="utf-8")
    entries: dict[str, dict[str, Any]] = {}
    names: dict[str, str] = {}
    for entry in json.loads(raw)["models"]:
        entries[entry["id"]] = entry
        for name in (entry["id"], *entry.get("aliases", [])):
            names.setdefault(name.lower(), entry["id"])
    return entries, NameIndex(names)


def _from_bundle(model: str) -> dict[str, Any] | None:
    entries, index = _bundled()
    found = index.lookup(parse(model))
    return entries[found] if found else None


class PriceCatalogue:
    """Look up prices and makers. Build one per process; lookups are cheap."""

    def __init__(
        self,
        overrides: dict[str, PriceOverride] | None = None,
        *,
        data_dir: Path | None = None,
        use_feed: bool = True,
        cost: CostSettings | None = None,
        endpoints: list[EndpointSettings] | None = None,
    ) -> None:
        self._overrides = {k.strip().lower(): v for k, v in (overrides or {}).items()}
        self._cost = cost or CostSettings()
        self._endpoints = {e.name: e for e in endpoints or []}
        self._feed: Any = None
        if use_feed:
            try:
                from modelsure.feed import load_feed
            except ImportError:
                self._feed = None
            else:
                self._feed = load_feed(data_dir=data_dir)

    @classmethod
    def for_settings(cls, settings: Settings, *, use_feed: bool = True) -> PriceCatalogue:
        """The catalogue for these settings: their prices, discounts and endpoints."""
        return cls(
            settings.prices,
            data_dir=settings.data_dir,
            use_feed=use_feed,
            cost=settings.cost,
            endpoints=settings.endpoints,
        )

    @property
    def feed(self) -> Feed | None:
        feed: Feed | None = self._feed
        return feed

    @property
    def notice(self) -> str | None:
        """A one-line note when prices come from an older copy of the feed."""
        return getattr(self._feed, "notice", None)

    def resolve(self, model: str) -> Resolution | None:
        """What the model feed makes of ``model`` (see :meth:`Feed.resolve`), if one is loaded."""
        if self._feed is None:
            return None
        found: Resolution = self._feed.resolve(model)
        return found

    def lookup(
        self, model: str, *, endpoint: EndpointSettings | str | None = None, host: str | None = None
    ) -> ModelInfo:
        """Everything known about ``model`` on ``endpoint``. Unknown prices stay unknown.

        ``endpoint`` (a configured endpoint or its name) decides the host: a self-hosted endpoint
        is priced from ``self_hosting`` or ``prices:`` only, and a hosted one from that host's
        list price when the feed has it. A deployment name is looked up as the model it maps to.
        """
        where = self._endpoints.get(endpoint) if isinstance(endpoint, str) else endpoint
        name = where.model_for(model) if where is not None else model
        info = self._lookup(name, where, host)
        if info.priced and info.source in ("feed", "bundled"):
            off = self._cost.discount(info.host, info.provider)
            if off:
                info = replace(
                    info,
                    input_price_per_m=round((info.input_price_per_m or 0) * (1 - off), 6),
                    output_price_per_m=round((info.output_price_per_m or 0) * (1 - off), 6),
                )
        return info

    def _lookup(self, model: str, where: EndpointSettings | None, host: str | None) -> ModelInfo:
        resolution = self.resolve(model)
        found = resolution.model if resolution is not None else None
        spelled = resolution.host if resolution is not None else _spelled_host(model)
        # Priced where it is billed, and nowhere else: a model on an endpoint, or one whose host
        # is known, only gets that host's price. A gateway bills wherever the model's prefix says.
        strict = where is not None or host is not None
        host = (where.billing_host if where is not None else None) or host or spelled
        bundled = _from_bundle(model)
        canonical = found.id if found else (bundled or {}).get("id", model)
        provider = (
            (found.provider if found else None)
            or (bundled or {}).get("provider")
            or guess_provider(model)
        )
        open_weight = found.open_weight if found else (bundled or {}).get("open_weight")

        def info(inp: float | None, out: float | None, source: str) -> ModelInfo:
            return ModelInfo(canonical, provider, open_weight, inp, out, source, host)

        override = self._override(model, canonical, where)
        if override is not None:
            return info(override.input, override.output, "config")
        if where is not None and where.self_hosting is not None:
            rate = round(where.self_hosting.usd_per_million_tokens, 6)
            return info(rate, rate, "self_hosting")
        if host == "self_hosted":
            return info(None, None, "unknown")
        if strict and host is None:
            # The endpoint (a gateway, say) does not tell where the model is billed. A closed
            # model costs its maker's list price wherever it is sold (GPT on Azure, Claude on
            # Bedrock, Gemini on Vertex AI); an open-weight model's price is the host's own, so
            # without a host it is unknown.
            if open_weight is not False:
                return info(None, None, "unknown")
            hosts: list[str | None] = ["provider_api"]
        else:
            # A maker's own cloud bills its closed models at the maker's list price (Gemini on
            # Vertex AI); open-weight models there have a price of their own, or none.
            own_cloud = (host, provider) in _MAKER_CLOUD and not open_weight
            hosts = [host, *(["provider_api"] if own_cloud else [])]
        if found is not None and self._feed is not None:
            for where_billed in hosts:
                price = self._feed.price(found.id, host=where_billed, strict=strict)
                if price is not None:
                    return info(price.input_per_m, price.output_per_m, "feed")
        if bundled is not None and (not strict or "provider_api" in hosts):
            # The bundled list is each maker's own price: only right on the maker's own API.
            return info(
                float(bundled["input_price_per_m"]), float(bundled["output_price_per_m"]), "bundled"
            )
        return info(None, None, "unknown")

    def _override(
        self, model: str, canonical: str, where: EndpointSettings | None
    ) -> PriceOverride | None:
        names = [model.strip().lower(), canonical.lower()]
        if where is not None:
            for name in list(names):
                found = self._overrides.get(f"{name}@{where.name.lower()}")
                if found is not None:
                    return found
        return next((self._overrides[n] for n in names if n in self._overrides), None)
