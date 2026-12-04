"""Settings for `modelsure.init()`, read from arguments first and the environment second."""

from __future__ import annotations

import os
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from urllib.parse import urlsplit

from .scrub import RULES_DEFAULT, Rule, Scrubber, as_scrubbers, rules_for

DEFAULT_ENDPOINT = "http://localhost:4318"
DEFAULT_SAMPLE = 0.05
DEFAULT_MAX_BODIES_PER_WORKLOAD_PER_DAY = 200
DEFAULT_MAX_BODY_BYTES = 262_144

# Older docs and the app's Connect screen show the OTLP traces URL and `MODELSURE_INGEST_KEY`.
# Accept both so a pasted value works; the SDK always posts to the native requests endpoint.
_KEY_VARIABLES = ("MODELSURE_API_KEY", "MODELSURE_INGEST_KEY")
_KNOWN_SUFFIXES = (
    "/ingest/v1/requests",
    "/ingest/v1/traces",
    "/otlp/v1/traces",
    "/v1/traces",
    "/otlp",
)


@dataclass(frozen=True)
class Settings:
    """Everything the SDK needs to decide what to send and where."""

    endpoint: str
    api_key: str | None
    workload: str | None = None
    tags: Mapping[str, str] = field(default_factory=dict)
    sample: float = DEFAULT_SAMPLE
    max_bodies_per_workload_per_day: int = DEFAULT_MAX_BODIES_PER_WORKLOAD_PER_DAY
    max_body_bytes: int = DEFAULT_MAX_BODY_BYTES
    scrub: bool = True
    scrubbers: tuple[Scrubber, ...] = ()
    scrub_rules: tuple[Rule, ...] = RULES_DEFAULT

    @property
    def ingest_url(self) -> str:
        return self.endpoint + "/ingest/v1/requests"

    @property
    def is_local(self) -> bool:
        host = urlsplit(self.endpoint).hostname or ""
        return host in {"localhost", "127.0.0.1", "::1"}


def base_endpoint(url: str) -> str:
    """Reduce any ModelSure URL a user might paste to the base the SDK posts under."""
    url = url.strip().rstrip("/")
    for suffix in _KNOWN_SUFFIXES:
        if url.endswith(suffix):
            return url[: -len(suffix)]
    return url


def resolve(
    *,
    api_key: str | None,
    endpoint: str | None,
    workload: str | None,
    tags: Mapping[str, str] | None,
    sample: float,
    max_bodies_per_workload_per_day: int,
    max_body_bytes: int,
    scrub: bool | Scrubber | Iterable[Scrubber],
    scrub_categories: Iterable[str] | None = None,
) -> Settings:
    """Build `Settings`, raising `ValueError` with a plain message for values that cannot work."""
    if not 0.0 <= sample <= 1.0:
        raise ValueError(
            f"modelsure.init(sample={sample!r}): use a share between 0 and 1, such as 0.05."
        )
    if max_bodies_per_workload_per_day < 0:
        raise ValueError("modelsure.init(max_bodies_per_workload_per_day=...) cannot be negative.")
    if max_body_bytes <= 0:
        raise ValueError("modelsure.init(max_body_bytes=...) must be a positive number of bytes.")
    key = api_key or next((os.environ[v] for v in _KEY_VARIABLES if os.environ.get(v)), None)
    raw_endpoint = endpoint or os.environ.get("MODELSURE_ENDPOINT") or DEFAULT_ENDPOINT
    if not urlsplit(raw_endpoint.strip()).scheme.startswith("http"):
        raise ValueError(
            f"MODELSURE_ENDPOINT {raw_endpoint!r} is not an http(s) URL. "
            "Copy it from Traffic → Connect, for example https://ingest.us.modelsure.dev."
        )
    on, extra = as_scrubbers(scrub)
    try:
        rules = rules_for(None if scrub_categories is None else list(scrub_categories))
    except ValueError as error:
        raise ValueError(f"modelsure.init(scrub_categories=...): {error}") from None
    return Settings(
        endpoint=base_endpoint(raw_endpoint),
        api_key=key,
        workload=workload,
        tags={str(k): str(v) for k, v in (tags or {}).items()},
        sample=sample,
        max_bodies_per_workload_per_day=max_bodies_per_workload_per_day,
        max_body_bytes=max_body_bytes,
        scrub=on,
        scrubbers=extra,
        scrub_rules=rules,
    )
