"""One organisation's data as the app sees it: the shared base of every ``/api/v1`` handler.

A :class:`Workspace` is built per request from the process-wide :class:`Services` and the caller's
:class:`~modelsure.api.auth.Principal`. Everything returned is a plain dict in the shapes of
``fixtures/types.ts``. What the engine does not measure yet comes back as the contract's empty
value (``[]``, ``null``, ``0``), never as an invented figure.
"""

from __future__ import annotations

import math
import os
import threading
from dataclasses import dataclass, field
from datetime import UTC, datetime
from functools import cached_property
from typing import Any, Literal, TypeGuard

from modelsure.actions import ActionError
from modelsure.api.auth import Principal
from modelsure.config import ConfigError, CostSettings, Settings
from modelsure.contract import contender_to_contract, iso, workload_to_contract
from modelsure.eval import Engine, load_engine
from modelsure.eval.types import Benchmark
from modelsure.feed import Feed, FeedError, load_feed
from modelsure.providers import PriceCatalogue
from modelsure.store import Row, Store
from modelsure.worker.jobs import JobContext
from modelsure.worker.targets import recorded_host

# ``Contender['provider']`` in types.ts: where a model is called. Makers outside this list are
# reached through a gateway or a server of the team's own, which the contract calls self_hosted.
CONTRACT_PROVIDERS = frozenset(
    {
        "openai", "google", "anthropic", "alibaba", "openrouter", "fireworks", "together",
        "baseten", "self_hosted", "aws_bedrock", "gcp_vertex", "azure_foundry",
    }
)  # fmt: skip
_HOSTS = (
    ("openrouter.ai", "openrouter"),
    ("fireworks.ai", "fireworks"),
    ("together.xyz", "together"),
    ("together.ai", "together"),
    ("baseten.co", "baseten"),
    ("bedrock", "aws_bedrock"),
    ("aiplatform.googleapis.com", "gcp_vertex"),
    ("azure.com", "azure_foundry"),
)


class NotFound(LookupError):
    """The thing asked for does not exist in this organisation. The message says what to do."""


def contract_provider(maker: str | None, base_url: str | None = None) -> str:
    """Map a model's maker and endpoint to ``Contender['provider']``."""
    url = (base_url or "").lower()
    for marker, host in _HOSTS:
        if marker in url:
            return host
    if maker in ("openai", "google", "anthropic") and (
        not url or "api.openai.com" in url or "anthropic.com" in url or "googleapis.com" in url
    ):
        return maker
    if maker in CONTRACT_PROVIDERS:
        return maker
    return "self_hosted"


def now_iso() -> str:
    return iso(datetime.now(UTC)) or ""


def round_usd(value: float) -> float:
    return round(value, 2)


@dataclass
class Services:
    """Process-wide pieces shared by every request: settings, store, engine and price catalogue.

    The engine and catalogue are loaded on first use (the catalogue may fetch the model feed),
    so starting the server stays instant.
    """

    settings: Settings
    store: Store
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False)
    _engine: Engine | None = None
    _catalogue: PriceCatalogue | None = None
    _feed: Feed | Literal[False] | None = None

    @property
    def engine(self) -> Engine:
        with self._lock:
            if self._engine is None:
                self._engine = load_engine(self.settings.engine)
            return self._engine

    @property
    def catalogue(self) -> PriceCatalogue:
        with self._lock:
            if self._catalogue is None:
                self._catalogue = PriceCatalogue.for_settings(self.settings)
            return self._catalogue

    @property
    def feed(self) -> Feed | None:
        """The signed model feed (cached, else bundled), or ``None`` if it cannot be read."""
        with self._lock:
            if self._feed is None:
                try:
                    self._feed = load_feed(data_dir=self.settings.data_dir)
                except FeedError:
                    self._feed = False
            return self._feed or None

    def job_context(self) -> JobContext:
        """A context for calling job helpers (estimates) directly, outside the worker."""
        return JobContext(
            store=self.store,
            settings=self.settings,
            engine=self.engine,
            catalogue=self.catalogue,
            progress=lambda _: None,
            client_options={},
        )


class Workspace:
    """Reads shared by the handlers, cached for the length of one request."""

    def __init__(self, services: Services, principal: Principal, base_url: str = "") -> None:
        self.services = services
        self.settings = services.settings
        self.store = services.store
        self.principal = principal
        self.org_id = principal.org_id
        self.base_url = base_url.rstrip("/")

    # ---- organisation ------------------------------------------------------------------

    @cached_property
    def org(self) -> Row:
        found = self.store.get_org(self.org_id)
        if found is None:
            raise NotFound("This organisation no longer exists. Sign in again.")
        return found

    def audit(self, action: str, summary: str, refs: list[str] | None = None) -> None:
        self.store.audit(self.org_id, action, summary, actor=self.principal.handle, refs=refs or [])

    def setting(self, key: str, default: Any = None) -> Any:
        value = self.store.get_setting(self.org_id, key)
        return default if value is None else value

    def cost_terms(self) -> CostSettings:
        """``cost:`` from modelsure.yaml, with what was saved in the app on top."""
        saved = self.setting(COST_SETTING, {})
        if not saved:
            return self.settings.cost
        merged = {**self.settings.cost.model_dump(), **saved}
        return CostSettings.model_validate(merged)

    # ---- workloads and their cost ------------------------------------------------------

    @cached_property
    def workload_rows(self) -> list[Row]:
        return self.store.list_workloads(self.org_id)

    @cached_property
    def traffic(self) -> dict[str, Row]:
        """Live request counts, tokens and the most used model, per workload."""
        return {
            w["id"]: self.store.workload_traffic(self.org_id, w["id"]) for w in self.workload_rows
        }

    def baseline_model(self, workload: Row) -> str | None:
        found = workload["baseline_model"] or self.traffic[workload["id"]]["model"]
        return str(found) if found else None

    def monthly_volume(self, workload_id: str) -> int:
        """Requests per month at the rate seen so far (a span under a day counts as one day)."""
        t = self.traffic[workload_id]
        requests = int(t["requests"])
        if not requests or t["first_ts"] is None or t["last_ts"] is None:
            return 0
        days: float = max((t["last_ts"] - t["first_ts"]).total_seconds() / 86_400, 1.0)
        return round(requests * 30 / days)

    def cost_per_request(self, workload: Row) -> float:
        """Average cost of one request at the current model's list price today."""
        t = self.traffic[workload["id"]]
        model = self.baseline_model(workload)
        if not model or not t["requests"]:
            return 0.0
        info = self.services.catalogue.lookup(model)
        return info.cost(int(t["input_tokens"]), int(t["output_tokens"])) / int(t["requests"])

    @cached_property
    def monthly_cost(self) -> dict[str, float]:
        return {
            w["id"]: self.monthly_volume(w["id"]) * self.cost_per_request(w)
            for w in self.workload_rows
        }

    def workloads(self) -> list[dict[str, Any]]:
        """``Workload[]``, with volume and model read live from the stored requests."""
        total = sum(self.monthly_cost.values())
        out = []
        for row in self.workload_rows:
            cost = self.monthly_cost[row["id"]]
            data = workload_to_contract(
                {**row, "baseline_model": self.baseline_model(row)},
                monthly_cost_usd=round_usd(cost),
                share_of_spend_pct=round(100 * cost / total, 1) if total else 0.0,
            )
            data["monthly_volume"] = self.monthly_volume(row["id"])
            data["baseline_retires_on"] = self.retires_on(row)
            data["source_id"] = data["source_id"] or ""
            data["baseline_contender_id"] = data["baseline_contender_id"] or ""
            data["current_bench_id"] = data["current_bench_id"] or ""
            out.append(data)
        return out

    def retires_on(self, workload: Row) -> str | None:
        """When the workload's current model retires where it runs (ISO date), or None.

        The host comes from the model's spelling or the provider its traffic recorded, so a model
        that Azure retires later than OpenAI shows the right day. A model already retired keeps
        its date: it is never shown as fine.
        """
        feed = self.services.feed
        model = self.baseline_model(workload)
        if feed is None or not model:
            return None
        resolution = feed.resolve(model)
        if resolution.model is None:
            return None
        host = resolution.host or recorded_host(workload.get("baseline_provider"))
        dates = [
            e.date for e in feed.events_for(resolution.model.id, host=host) if e.kind == "retired"
        ]
        if dates:
            return str(min(dates).isoformat())
        retires = resolution.model.retires_on
        return str(retires.isoformat()) if retires and host is None else None

    def workload(self, workload_id: str) -> Row:
        for row in self.workload_rows:
            if row["id"] == workload_id:
                return row
        raise NotFound(f"No workload called '{workload_id}'. Open Traffic to see the list.")

    # ---- benchmarks --------------------------------------------------------------------

    def bench_row(self, bench_id: str) -> Row:
        row = self.store.get_benchmark(self.org_id, bench_id)
        if row is None:
            raise NotFound(
                f"Benchmark {bench_id} not found. Open the workload to see its versions."
            )
        return row

    def benchmark(self, row: Row) -> Benchmark:
        return Benchmark.from_json(self.store.benchmark_content(row))

    @cached_property
    def current_benches(self) -> dict[str, Row]:
        """Workload id to its current benchmark row, for workloads that have one."""
        out = {}
        for workload in self.workload_rows:
            bench_id = workload["current_bench_id"]
            row = self.store.get_benchmark(self.org_id, bench_id) if bench_id else None
            if row is not None:
                out[workload["id"]] = row
        return out

    # ---- contenders --------------------------------------------------------------------

    def endpoint_url(self, endpoint: str | None) -> str | None:
        try:
            return self.settings.endpoint(endpoint).base_url
        except ConfigError:
            return endpoint if endpoint and "://" in endpoint else None

    def contender_contract(self, row: Row) -> dict[str, Any]:
        data = contender_to_contract(row)
        data["provider"] = contract_provider(row["provider"], self.endpoint_url(row["endpoint"]))
        return data

    @cached_property
    def contender_rows(self) -> list[Row]:
        return self.store.list_contenders(self.org_id)

    def contenders(self) -> list[dict[str, Any]]:
        """``Contender[]``: models added to compare, and each workload's current model.

        A current model is stored once its first benchmark is built; until then it is described
        from the price catalogue, so a workload's current model always has a name and a price.
        """
        rows = {r["id"]: r for r in self.contender_rows}
        for workload in self.workload_rows:
            model = self.baseline_model(workload)
            if model and model not in rows:
                info = self.services.catalogue.lookup(model)
                rows[model] = {
                    "id": model, "role": "baseline", "label": model, "model_id": model,
                    "provider": info.provider or workload["baseline_provider"] or "unknown",
                    "endpoint": "default", "settings": {},
                    "input_price_per_m": info.input_price_per_m or 0.0,
                    "output_price_per_m": info.output_price_per_m or 0.0,
                    "price_source": (
                        "verified" if info.source in ("feed", "bundled") else "illustrative"
                    ),
                }  # fmt: skip
        ordered = sorted(rows.values(), key=lambda r: (r["role"] != "baseline", r["id"]))
        return [self.contender_contract(r) for r in ordered]

    def contender_row(self, contender_id: str) -> Row:
        for row in self.contender_rows:
            if row["id"] == contender_id:
                return row
        raise NotFound(f"No model called '{contender_id}' has been added. Add it first.")

    # ---- runs ---------------------------------------------------------------------------

    @cached_property
    def latest_runs(self) -> list[Row]:
        """The newest finished run per benchmark and model, on each workload's current benchmark."""
        current = {row["id"] for row in self.current_benches.values()}
        return [r for r in self.store.latest_results(self.org_id) if r["benchmark_id"] in current]

    def latest_run(self, bench_id: str, contender_id: str) -> Row | None:
        found = None
        for run in self.store.list_runs(self.org_id, bench_id=bench_id, states=["done"]):
            if run["contender_id"] == contender_id:
                found = run
        return found

    def provider_key_present(self) -> bool:
        """Whether some configured endpoint can be called: its key is set, or it needs none."""
        endpoints = self.settings.endpoints  # none configured: nothing can be called
        return any(not e.api_key_env or os.environ.get(e.api_key_env) for e in endpoints)


#: Org setting for cost terms saved in the app: ``cloud_commits``, ``provider_discounts_pct``.
COST_SETTING = "cost_terms"


def require(condition: bool, message: str) -> None:
    """Refuse a request whose input does not make sense, with a message saying what to enter."""
    if not condition:
        raise ActionError(message)


def finite(value: Any) -> TypeGuard[float]:
    return isinstance(value, int | float) and not isinstance(value, bool) and math.isfinite(value)
