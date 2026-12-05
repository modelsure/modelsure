"""The model feed as typed, read-only objects.

The JSON format is `modelsure.feed/v1`, published at https://modelsure.dev/feed/v1/models.json and
built from the public model-feed repository. Parsing is lenient about fields added later within v1
and strict about the ones read here.
"""

from __future__ import annotations

import datetime as dt
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

from modelsure.feed.resolve import NameIndex, parse

SCHEMA = "modelsure.feed/v1"


class FeedFormatError(ValueError):
    """The document is not a `modelsure.feed/v1` feed this version can read."""


@dataclass(frozen=True, slots=True)
class PricePoint:
    """Prices in US dollars per million tokens. `cached_input_per_m` is None when not published."""

    input_per_m: float
    output_per_m: float
    cached_input_per_m: float | None = None


@dataclass(frozen=True, slots=True)
class HostedPrice(PricePoint):
    """A model's list price on one host (`bedrock`, `vertex`, `fireworks`, …)."""

    host: str = "provider_api"


@dataclass(frozen=True, slots=True)
class Price(PricePoint):
    """A model's list price on its main host (`host`), as of one day, with other hosts' prices."""

    batch_discount: float | None = None
    confirmed: bool = True
    host: str = "provider_api"
    hosted: tuple[HostedPrice, ...] = ()

    def cost(self, input_tokens: int, output_tokens: int, cached_tokens: int = 0) -> float:
        """US dollars for one request, where `cached_tokens` is the part of `input_tokens` cached.

        Cached tokens are charged at the cached price when the feed has one and at the full input
        price when it does not, so an estimate errs high rather than low.
        """
        cached = min(cached_tokens, input_tokens)
        cached_rate = (
            self.input_per_m if self.cached_input_per_m is None else self.cached_input_per_m
        )
        return (
            (input_tokens - cached) * self.input_per_m
            + cached * cached_rate
            + output_tokens * self.output_per_m
        ) / 1_000_000


@dataclass(frozen=True, slots=True)
class Event:
    """Something dated that happens to a model.

    `kind` is release, price_change, retirement_announced or retired. `where` names the hosts it
    applies to (`provider_api`, `azure`, `bedrock`, `vertex`, …); `versions` narrows it to dated
    snapshots when not every version is affected.
    """

    kind: str
    date: dt.date
    model: str
    provider: str
    where: tuple[str, ...] = ()
    versions: tuple[str, ...] = ()
    replacements: tuple[str, ...] = ()
    retires_on: dt.date | None = None
    price_from: PricePoint | None = None
    price_to: PricePoint | None = None
    note: str | None = None
    confirmed: bool = True
    source_url: str | None = None


@dataclass(frozen=True, slots=True)
class Model:
    """One model as the feed describes it. Unknown values are None or empty, never guessed."""

    id: str
    provider: str
    name: str | None = None
    aliases: tuple[str, ...] = ()
    family: str | None = None
    tier: str | None = None
    open_weight: bool | None = None
    hosts: tuple[str, ...] = ()
    status: str = "ga"
    released_on: dt.date | None = None
    retires_on: dt.date | None = None
    context_tokens: int | None = None
    prices: Price | None = None
    replacements: tuple[str, ...] = ()
    source_url: str | None = None


@dataclass(frozen=True)
class Resolution:
    """What a name refers to: the model (or None), the host its spelling names, and help.

    `suggestions` lists close model ids when nothing matched ("did you mean …"); `hint` explains
    names that cannot be resolved by spelling alone, such as Bedrock application profiles.
    """

    name: str
    model: Model | None
    host: str | None = None
    suggestions: tuple[str, ...] = ()
    hint: str | None = None

    def problem(self) -> str:
        """A one-line explanation for an unrecognised name."""
        if self.hint:
            return self.hint
        if self.suggestions:
            names = ", ".join(self.suggestions)
            return f"'{self.name}' is not in the model feed. Did you mean {names}?"
        return f"'{self.name}' is not in the model feed."


def host_slug(name: str | None) -> str:
    """The host a feed price label names: `Bedrock (us-east)` → `bedrock`, `provider API` →
    `provider_api`.
    """
    label = (name or "").lower()
    for marker, slug in (
        ("bedrock", "bedrock"), ("vertex", "vertex"), ("azure", "azure"),
        ("fireworks", "fireworks"), ("together", "together"), ("groq", "groq"),
        ("openrouter", "openrouter"), ("nvidia", "nvidia"),
    ):  # fmt: skip
        if marker in label:
            return slug
    return "provider_api"


@dataclass(frozen=True)
class Feed:
    """A verified model feed and where it came from.

    `origin` is "network", "cache" or "bundled". `notice` is a one-line, user-facing explanation
    when the feed is older than it could be: offline, unreachable, or a download that failed its
    signature check.
    """

    as_of: dt.date
    models: tuple[Model, ...]
    events: tuple[Event, ...]
    origin: str = "bundled"
    notice: str | None = None
    _by_id: dict[str, Model] = field(default_factory=dict, repr=False, compare=False)
    _names: dict[str, NameIndex] = field(default_factory=dict, repr=False, compare=False)
    _events_by_model: dict[str, tuple[Event, ...]] = field(
        default_factory=dict, repr=False, compare=False
    )

    def __post_init__(self) -> None:
        names: dict[str, str] = {}
        for model in self.models:
            self._by_id.setdefault(model.id, model)
            for name in (model.id, *model.aliases):
                names.setdefault(name.lower(), model.id)
        self._names["all"] = NameIndex(names)
        grouped: dict[str, list[Event]] = {}
        for event in self.events:
            grouped.setdefault(event.model, []).append(event)
        self._events_by_model.update({k: tuple(v) for k, v in grouped.items()})

    @classmethod
    def from_json(cls, doc: Mapping[str, Any], *, origin: str, notice: str | None = None) -> Feed:
        """Parse a `modelsure.feed/v1` document. Raises FeedFormatError if it is not one."""
        if not isinstance(doc, Mapping) or doc.get("schema") != SCHEMA:
            found = doc.get("schema") if isinstance(doc, Mapping) else type(doc).__name__
            raise FeedFormatError(f"expected a {SCHEMA} document, got {found!r}")
        try:
            return cls(
                as_of=dt.date.fromisoformat(doc["as_of"]),
                models=tuple(_model(m) for m in doc["models"]),
                events=tuple(_event(e) for e in doc["events"]),
                origin=origin,
                notice=notice,
            )
        except (KeyError, TypeError, ValueError) as exc:
            raise FeedFormatError(f"the feed is malformed: {exc!r}") from exc

    def find(self, name: str) -> Model | None:
        """The model an id, alias or routed name refers to, or None.

        Accepts what people write in code and config: `gpt-4o`, `openai/gpt-4o`,
        `vertex_ai/gemini-3.6-flash`, `bedrock/us.anthropic.claude-…-v1:0`, `gemma4:31b`. See
        :mod:`modelsure.feed.resolve`.
        """
        return self.resolve(name).model

    def resolve(self, name: str) -> Resolution:
        """The model `name` refers to, the host its spelling names, and suggestions if unknown."""
        spelling = parse(name)
        index = self._names["all"]
        found = index.lookup(spelling)
        if found is not None:
            model = self._by_id[found]
            host = spelling.host
            if host == "provider_api" and model.hosts and host not in model.hosts:
                host = None  # `openai/gpt-oss-120b` is the model's own name, not OpenAI's API
            return Resolution(name, model, host)
        return Resolution(name, None, spelling.host, tuple(index.suggest(spelling)), spelling.hint)

    def price(
        self,
        model_id: str,
        on: dt.date | None = None,
        *,
        host: str | None = None,
        strict: bool = False,
    ) -> Price | None:
        """The list price of `model_id` (any spelling `find` accepts) on day `on`, default today.

        `host` picks that host's price when the feed has one (`bedrock`, `vertex`, `openrouter`,
        …); without it the main list price is used. When the feed has none for that host, the main
        list price is used too, unless `strict`: then the answer is None, because one host's
        price says nothing about another's.
        A model on your own servers (`self_hosted`) has no list price: the answer is None.
        Dated price changes on that host apply, so asking about 2027-01-02 returns the new
        gemini-3.6-flash price. Use this for cost estimates; a team's own negotiated prices
        belong in their config, not here.
        """
        resolution = self.resolve(model_id)
        model = resolution.model
        host = host or resolution.host
        if model is None or model.prices is None or host == "self_hosted":
            return None
        on = on or dt.date.today()
        current = model.prices
        hosted = next((h for h in current.hosted if h.host == host), None)
        if strict and host is not None and hosted is None and host != current.host:
            return None
        if hosted is not None and host != current.host:
            current = Price(
                input_per_m=hosted.input_per_m,
                output_per_m=hosted.output_per_m,
                cached_input_per_m=None,
                batch_discount=current.batch_discount,
                confirmed=current.confirmed,
                host=hosted.host,
                hosted=current.hosted,
            )
        for event in self.events_for(model.id):
            if event.kind != "price_change" or event.date > on or event.price_to is None:
                continue
            if current.host not in event.where and not (
                current.host == "provider_api" and "provider_api" in event.where
            ):
                continue
            to = event.price_to
            current = Price(
                input_per_m=to.input_per_m,
                output_per_m=to.output_per_m,
                cached_input_per_m=to.cached_input_per_m,
                batch_discount=current.batch_discount,
                confirmed=event.confirmed,
                host=current.host,
                hosted=current.hosted,
            )
        return current

    def upcoming(self, within_days: int, today: dt.date | None = None) -> list[Event]:
        """Price changes and retirements from today to `within_days` days ahead, soonest first."""
        today = today or dt.date.today()
        end = today + dt.timedelta(days=within_days)
        return [
            e
            for e in self.events
            if e.kind in ("price_change", "retired") and today <= e.date <= end
        ]

    def replacements(self, model_id: str) -> list[str]:
        """Model ids the provider names as the way forward, best first. Empty when it names none."""
        model = self.find(model_id)
        return list(model.replacements) if model else []

    def events_for(self, model_id: str, *, host: str | None = None) -> list[Event]:
        """Every event for a model, oldest first.

        With `host` (`azure`, `bedrock`, `vertex`, `provider_api`, …), only events that apply
        there: Azure retires models on other days than the provider's own API. A model on your
        own servers (`self_hosted`, `hugging_face`) is never retired by anyone else.
        """
        model = self.find(model_id)
        events = list(self._events_by_model.get(model.id, ())) if model else []
        if host is None:
            return events
        if host in ("self_hosted", "hugging_face"):
            return [e for e in events if e.kind == "release"]
        return [e for e in events if not e.where or host in e.where]


def _day(value: str | None) -> dt.date | None:
    return dt.date.fromisoformat(value) if value else None


def _point(value: Mapping[str, Any] | None) -> PricePoint | None:
    if value is None:
        return None
    return PricePoint(
        float(value["input_per_m"]),
        float(value["output_per_m"]),
        None if value.get("cached_input_per_m") is None else float(value["cached_input_per_m"]),
    )


def _model(m: Mapping[str, Any]) -> Model:
    p = m.get("prices")
    prices = None
    if p is not None:
        cached = p.get("cached_input_per_m")
        prices = Price(
            input_per_m=float(p["input_per_m"]),
            output_per_m=float(p["output_per_m"]),
            cached_input_per_m=None if cached is None else float(cached),
            batch_discount=p.get("batch_discount"),
            confirmed=bool(p.get("confirmed", True)),
            host=host_slug(p.get("where")),
            hosted=tuple(
                HostedPrice(
                    float(h["input_per_m"]), float(h["output_per_m"]), host=host_slug(h["host"])
                )
                for h in p.get("hosted") or ()
            ),
        )
    return Model(
        id=m["id"],
        provider=m["provider"],
        name=m.get("name"),
        aliases=tuple(m.get("aliases", ())),
        family=m.get("family"),
        tier=m.get("tier"),
        open_weight=m.get("open_weight"),
        hosts=tuple(m.get("hosts", ())),
        status=m.get("status", "ga"),
        released_on=_day(m.get("released_on")),
        retires_on=_day(m.get("retires_on")),
        context_tokens=m.get("context_tokens"),
        prices=prices,
        replacements=tuple(m.get("replacements", ())),
        source_url=m.get("source_url"),
    )


def _event(e: Mapping[str, Any]) -> Event:
    return Event(
        kind=e["kind"],
        date=dt.date.fromisoformat(e["date"]),
        model=e["model"],
        provider=e["provider"],
        where=tuple(e.get("where", ())),
        versions=tuple(e.get("versions", ())),
        replacements=tuple(e.get("replacements", ())),
        retires_on=_day(e.get("retires_on")),
        price_from=_point(e.get("from")),
        price_to=_point(e.get("to")),
        note=e.get("note"),
        confirmed=bool(e.get("confirmed", True)),
        source_url=e.get("source_url"),
    )
