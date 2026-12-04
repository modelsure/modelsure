"""Which models to suggest testing instead of the ones in use. One function for every caller.

`modelsure migrate` and the API's ``suggest-models`` both ask :func:`suggest`, so the same traffic
gets the same suggestions everywhere. The rules, in order:

1. the replacement the maker names, or else the newest model from the same maker and tier (the
   closest in size when sizes are known);
2. a cheaper model, closest in price to today's (at the host it would run on);
3. an open-weight model, closest in size to today's when both sizes are known.

What may be suggested is narrowed by :class:`Rules`: only open-weight models (``--only
open-weight``, ``suggestions.open_weight_only``, or automatically when every current model is open
weight), and only models on the hosts allowed (``--host``, ``suggestions.allowed_hosts``, and
``cost.cloud_commits`` with ``cost.commitments_only``). A model that retires, or has a retirement
date, is never suggested. A model with no known price is never presented as cheaper.
"""

from __future__ import annotations

import math
import os
import re
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal

from modelsure.config import HOSTS, ConfigError, Settings
from modelsure.feed import Feed, Model, Price

Group = Literal["replacement", "newer", "cheaper", "open_weight"]
ONLY_CHOICES = ("open-weight",)

#: `31B`, `2.4T`, `E4B` (effective size) in a model id; `A3B` (active parameters) is skipped.
_SIZE = re.compile(r"(?<![A-Za-z0-9.])[eE]?(\d+(?:\.\d+)?)([bBtT])(?![A-Za-z])")
#: How far a suggested open-weight model's size may be from today's, as a ratio either way.
SIZE_RANGE = 2.5


@dataclass(frozen=True)
class Rules:
    """What may be suggested. Empty ``hosts`` means any host."""

    open_weight_only: bool = False
    hosts: frozenset[str] = frozenset()

    @classmethod
    def from_settings(
        cls, settings: Settings | None, *, only: str | None = None, host: str | None = None
    ) -> Rules:
        """The rules from modelsure.yaml, narrowed by ``--only`` and ``--host``."""
        if only is not None and only not in ONLY_CHOICES:
            raise ConfigError(f"--only takes {', '.join(ONLY_CHOICES)}, not '{only}'.")
        if host is not None and host not in HOSTS:
            raise ConfigError(f"Unknown host '{host}'. Use one of: {', '.join(HOSTS)}.")
        hosts: set[str] = set()
        open_weight_only = only == "open-weight"
        if settings is not None:
            hosts = set(settings.suggestions.allowed_hosts)
            open_weight_only = open_weight_only or settings.suggestions.open_weight_only
            committed = settings.cost.committed_hosts
            if settings.cost.commitments_only and committed:
                hosts = (hosts & committed) if hosts else set(committed)
        if host is not None:
            if hosts and host not in hosts:
                raise ConfigError(
                    f"'{host}' is not one of the hosts allowed in modelsure.yaml "
                    f"({', '.join(sorted(hosts))}). Add it to suggestions.allowed_hosts, or pick "
                    "one of those."
                )
            hosts = {host}
        return cls(open_weight_only, frozenset(hosts))

    def allows(self, model: Model) -> bool:
        if self.open_weight_only and not model.open_weight:
            return False
        if not self.hosts:
            return True
        if model.open_weight and "self_hosted" in self.hosts:
            return True
        return any(h in self.hosts for h in model.hosts)


@dataclass(frozen=True)
class Suggestion:
    """A model worth testing, why, and its list price where it would run (None: unknown)."""

    model: str
    group: Group
    reason: str
    host: str | None = None
    price: Price | None = None


@dataclass
class _Picker:
    feed: Feed
    current: list[Model]
    rules: Rules
    per_group: int
    mix: tuple[float, float]
    picks: list[Suggestion] = field(default_factory=list)

    def __post_init__(self) -> None:
        self.chosen = {m.id for m in self.current}

    def usable(self, model: Model) -> bool:
        return (
            model.id not in self.chosen
            and model.status == "ga"
            and model.retires_on is None
            and self.rules.allows(model)
            and (model.prices is not None or bool(model.open_weight))
        )

    def where(self, model: Model) -> tuple[str | None, Price | None]:
        """The host a model would run on under these rules, and its list price there."""
        hosts = [h for h in model.hosts if h != "hugging_face"]
        if self.rules.hosts:
            hosts = [h for h in hosts if h in self.rules.hosts]
            if not hosts and model.open_weight and "self_hosted" in self.rules.hosts:
                return "self_hosted", None
        host = hosts[0] if hosts else (model.prices.host if model.prices else None)
        if host is None:
            return None, None
        if model.prices is not None and host not in model.hosts and host != model.prices.host:
            return host, None
        return host, self.feed.price(model.id, host=host)

    def cost(self, model: Model) -> float | None:
        price = self.where(model)[1]
        if price is None:
            return None
        return float(self.mix[0] * price.input_per_m + self.mix[1] * price.output_per_m)

    def take(
        self,
        models: Iterable[Model],
        group: Group,
        reason: Callable[[Model], str],
        key: Callable[[Model], Any],
    ) -> None:
        pool = sorted((m for m in models if m.id not in self.chosen), key=key, reverse=True)
        for model in pool[: self.per_group]:
            host, price = self.where(model)
            self.picks.append(Suggestion(model.id, group, reason(model), host, price))
            self.chosen.add(model.id)


def suggest(
    feed: Feed,
    current_models: Sequence[str],
    *,
    rules: Rules | None = None,
    limit: int = 3,
    per_group: int = 1,
    token_mix: tuple[float, float] = (3.0, 1.0),
) -> list[Suggestion]:
    """Up to ``limit`` models worth testing instead of ``current_models``, best first.

    ``token_mix`` weighs input against output prices (a workload's own token counts, or three to
    one). Names the feed does not know are ignored; with none known the answer is empty.
    """
    current = [m for m in (feed.find(name) for name in current_models) if m is not None]
    if not current:
        return []
    rules = rules or Rules()
    if all(m.open_weight for m in current):
        rules = Rules(True, rules.hosts)
    total = sum(token_mix) or 1.0
    picker = _Picker(feed, current, rules, per_group, (token_mix[0] / total, token_mix[1] / total))
    sizes = [s for s in (size_b(m) for m in current) if s is not None]
    size = max(sizes) if sizes else None

    def fits(model: Model) -> bool:
        """Sizes, where known, stay within ``SIZE_RANGE`` of today's model."""
        theirs = size_b(model)
        return size is None or theirs is None or 1 / SIZE_RANGE <= theirs / size <= SIZE_RANGE

    def closeness(model: Model) -> float:
        theirs = size_b(model)
        if size is None or theirs is None:
            return -1.0
        return -abs(math.log(theirs / size))

    makers = {m.provider for m in current}
    tiers = {m.tier for m in current}
    newest = max((m.released_on for m in current if m.released_on), default=None)

    named = [
        m
        for m in (feed.find(r) for c in current for r in c.replacements)
        if m is not None and picker.usable(m)
    ]
    if named:
        picker.take(named[:1], "replacement", lambda _: "named replacement", key=lambda _: 0)
    picker.take(
        (
            m
            for m in feed.models
            if not named
            and picker.usable(m)
            and fits(m)
            and m.provider in makers
            and m.released_on is not None
            and (None in tiers or m.tier in tiers)
            and (newest is None or m.released_on > newest)
        ),
        "newer",
        lambda m: f"newer, same maker (released {m.released_on})",
        key=lambda m: (closeness(m), m.released_on, m.id),
    )

    today = [c for c in (picker.cost(m) for m in current) if c is not None]
    if today:
        ceiling = max(today)
        cheaper = [
            m
            for m in feed.models
            if picker.usable(m)
            and fits(m)
            and (rules.open_weight_only or not m.open_weight)
            and m.provider not in makers
            and m.prices is not None
            and m.prices.confirmed
            and (cost := picker.cost(m)) is not None
            and cost < ceiling
        ]

        def saving(m: Model) -> str:
            cost = picker.cost(m) or 0.0
            return f"about {round(100 * (1 - cost / ceiling))}% cheaper at list price"

        picker.take(
            cheaper,
            "cheaper",
            saving,
            key=lambda m: (m.tier in tiers, closeness(m), picker.cost(m) or 0.0, m.id),
        )

    def open_reason(m: Model) -> str:
        host, price = picker.where(m)
        if price is not None:
            return "open weight"
        if host == "self_hosted":
            return "open weight, runs on your own servers; cost unknown until you set it"
        return "open weight, no list price yet; cost unknown until you set it"

    picker.take(
        (
            m
            for m in feed.models
            if picker.usable(m) and m.open_weight and m.released_on is not None and fits(m)
        ),
        "open_weight",
        open_reason,
        key=lambda m: (
            (cost := picker.cost(m)) is not None and (not today or cost <= max(today)),
            closeness(m),
            m.released_on,
            m.id,
        ),
    )
    return picker.picks[:limit]


def size_b(model: Model) -> float | None:
    """A model's size in billions of parameters, read from its id or name; None when unsaid."""
    for text in (model.id.rsplit("/", 1)[-1], model.name or ""):
        found = _SIZE.search(text)
        if found:
            value = float(found.group(1))
            return value * 1000 if found.group(2).lower() == "t" else value
    return None


def key_present(settings: Settings | None, model: str) -> bool:
    """Whether the endpoint ``model`` would be called on has its key set (or needs none).

    False when no endpoint is configured: nothing can be called yet.
    """
    if settings is None or not settings.endpoints:
        return False
    try:
        endpoint = settings.endpoint_for(model)
    except ConfigError:
        return False
    return not endpoint.api_key_env or bool(os.environ.get(endpoint.api_key_env))
