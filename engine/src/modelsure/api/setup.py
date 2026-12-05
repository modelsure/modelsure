"""Setting up and running comparisons: who is looking, traffic sources and imports, capture
settings, the testing budget, models to compare, runs and their progress, and the first-run setup
steps (``OnboardingState``) that tie these together.
"""

from __future__ import annotations

import datetime as dt
import math
import tempfile
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from pydantic import ValidationError

from modelsure import __version__
from modelsure.actions import (
    ActionError,
    add_contender,
    request_benchmark,
    request_discovery,
    request_run,
)
from modelsure.api.workspace import (
    CONTRACT_PROVIDERS,
    COST_SETTING,
    NotFound,
    Workspace,
    contract_provider,
    finite,
    now_iso,
    require,
    round_usd,
)
from modelsure.config import CostSettings, DeploymentMode, Mode
from modelsure.contract import iso, source_to_contract
from modelsure.importers import ImportFailed, import_file
from modelsure.ingest import IngestService
from modelsure.ingest.service import CAPTURE_SETTING
from modelsure.store.blobs import RETENTION_STEPS
from modelsure.suggest import Rules, key_present, suggest
from modelsure.worker import Budget, JobError, JobQueue, estimate_run, load_budget, save_budget
from modelsure.worker.budget import month_start

ONBOARDING = "onboarding"
ALLOCATION = "budget_allocation"
FIRST_REQUESTS_NEEDED = 100
_STEPS = ("org", "connect", "workloads", "models", "budget", "results", "done")
_VIA = ("litellm", "otel", "sdk", "file")
_RUN_STATES = ("queued", "running", "done", "held", "failed")
ZERO_ESTIMATE = {
    "calls": 0, "usd": 0.0, "usd_low": 0.0, "usd_high": 0.0, "minutes": 0.0,
    "budget_left_usd": None, "over_budget_usd": 0.0,
}  # fmt: skip


class Setup:
    def __init__(self, ws: Workspace) -> None:
        self.ws = ws
        self.store = ws.store
        self.settings = ws.settings

    # ---- who is looking ----------------------------------------------------------------

    @property
    def cloud(self) -> bool:
        return self.settings.deployment is DeploymentMode.CLOUD

    def member(self) -> dict[str, Any]:
        p = self.ws.principal
        joined = iso(self.ws.org["created_at"])
        return {
            "handle": p.handle, "name": p.name, "email": p.email, "role": p.role,
            "access": "account", "workload_ids": None, "languages": [],
            "invited_by": p.handle, "invited_at": joined, "joined_at": joined,
            "preferences": self.preferences(),
        }  # fmt: skip

    def ingest_base(self) -> str:
        """Where SDKs and collectors send traffic (``MODELSURE_ENDPOINT``).

        On this machine, and wherever ingest runs as its own process (``MODELSURE_MODE=ingest``),
        that is the OpenTelemetry port (``server.ingest_port``, 4318), as the docs and the SDKs'
        default say. Behind a proxy or on Cloud it is the address the app was opened at, which
        serves ingest too.
        """
        base = self.ws.base_url
        server = self.settings.server
        parts = urlsplit(base)
        local = parts.hostname in ("localhost", "127.0.0.1", "::1")
        if self.cloud and base:
            return base
        if not base or local or self.settings.mode is not Mode.ALL:
            host = parts.hostname or server.host
            shown = f"[{host}]" if ":" in host else host
            return f"{parts.scheme or 'http'}://{shown}:{server.ingest_port}"
        return base

    def deployment(self) -> dict[str, Any]:
        base = self.ws.base_url
        ingest = f"{self.ingest_base()}/ingest/v1/traces"
        added = iso(self.ws.org["created_at"])
        endpoints = self.settings.endpoints
        return {
            "mode": self.settings.deployment.value,
            "version": __version__,
            "app_url": base,
            "ingest_url": ingest,
            "region": self.settings.region,
            "license": None if self.cloud else "community",
            "provider_keys": [
                {
                    "id": e.name,
                    "endpoint": e.base_url,
                    "provider": "gateway"
                    if (p := contract_provider(None, e.base_url)) == "self_hosted"
                    else p,
                    "storage": "env",
                    "env_var": e.api_key_env,
                    "last4": None,
                    "added_at": added,
                    "added_by": "modelsure.yaml",
                }
                for e in endpoints
            ],
        }

    def session(self) -> dict[str, Any]:
        return {"deployment": self.deployment(), "member": self.member()}

    def account(self) -> dict[str, Any] | None:
        """``AccountStub`` in Cloud; ``None`` self-hosted, where there are no accounts."""
        if not self.cloud:
            return None
        p = self.ws.principal
        counts = self.store.count_requests(self.ws.org_id)
        return {
            "user": {"name": p.name, "email": p.email or "", "handle": p.handle},
            "orgs": [{"id": self.ws.org_id, "name": self.ws.org["name"], "role": p.role}],
            "current_org_id": self.ws.org_id,
            "usage": {
                "month": dt.datetime.now(dt.UTC).strftime("%Y-%m"),
                "workloads_watched": len(self.ws.workload_rows),
                "requests_captured": counts["requests"],
                "members": 1,
                "testing_usd": round_usd(self.budget()["spent_usd"]),
            },
            "billing": {"connected": False, "plan": None},
        }

    def preferences(self) -> dict[str, Any]:
        saved = self.ws.setting(f"preferences:{self.ws.principal.handle}", {})
        return {"detail": saved.get("detail", "simple")}

    def save_preferences(self, p: dict[str, Any]) -> dict[str, Any]:
        require(p.get("detail") in ("simple", "detailed"), "Choose Simple or Detailed.")
        value = {"detail": p["detail"]}
        self.store.put_setting(self.ws.org_id, f"preferences:{self.ws.principal.handle}", value)
        return value

    def overview(self) -> dict[str, Any]:
        from modelsure.api.results import SNAPSHOT_ID, Results

        results = Results(self.ws)
        snapshot = results.snapshot() if results.runs else None
        org = self.ws.org
        return {
            "org": {
                "id": org["id"],
                "name": org["name"],
                "deployment": "ModelSure Cloud" if self.cloud else "self-hosted · modelsure serve",
                "monthly_llm_spend_usd": round_usd(sum(self.ws.monthly_cost.values())),
                "teams": [{"id": "default", "name": org["name"], "stack": ""}],
            },
            "as_of": now_iso(),
            "snapshots": [
                {"id": SNAPSHOT_ID, "label": snapshot["label"], "as_of": snapshot["as_of"]}
            ]
            if snapshot
            else [],
        }

    # ---- traffic -----------------------------------------------------------------------

    def sources(self) -> list[dict[str, Any]]:
        out = []
        for row in self.store.list_sources(self.ws.org_id):
            data = source_to_contract(row)
            if row["kind"] == "file":
                data["status"] = "imported"
            out.append(data)
        return out

    def import_traffic(self, name: str, content: bytes) -> dict[str, Any]:
        """Import a JSON or JSON Lines file sent by the browser, then look for workloads."""
        safe = Path(name or "upload.jsonl").name
        require(
            bool(content.strip()), f"{safe} is empty. Choose a JSON Lines file with requests in it."
        )
        folder = self.settings.data_dir / "imports"
        folder.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=folder) as tmp:
            path = Path(tmp) / safe
            path.write_bytes(content)
            try:
                result = import_file(IngestService(self.store, self.settings), self.ws.org_id, path)
            except ImportFailed as error:
                if "Pass --format" not in str(error):
                    raise
                raise ImportFailed(
                    f"Could not tell the format of {safe}. Each line should be one request: "
                    "ModelSure's own format, an OpenAI request log, or a LiteLLM log."
                ) from None
        request_discovery(self.store, self.ws.org_id)
        if result.accepted:
            self.ws.audit(
                "source.imported", f"Imported {result.accepted} requests from {safe}.", [safe]
            )
            self._save_onboarding({"via": "file"})
        return {**result.as_dict(), "workloads": sorted(result.workloads), "file": safe}

    def create_ingest_key(self) -> dict[str, Any]:
        plain, _ = self.store.create_ingest_key(self.ws.org_id, "app")
        self.ws.audit("key.added", "Created a connection key in the app.", [])
        last4 = plain[-4:]
        self._save_onboarding({"key_last4": last4})
        return {"key": plain, "last4": last4}

    # ---- capture -----------------------------------------------------------------------

    def capture(self) -> dict[str, Any]:
        policy = IngestService(self.store, self.settings).capture_policy(self.ws.org_id)
        counts = self.store.count_requests(self.ws.org_id)
        return {
            "default_sample_rate": policy.body_sample_rate,
            "workloads": [
                {
                    "workload_id": w["id"],
                    "sample_rate": policy.workload_rates.get(w["id"], policy.body_sample_rate),
                    "paused": w["id"] in policy.paused_workloads,
                    "records_per_day": round(self.ws.monthly_volume(w["id"]) / 30),
                }
                for w in self.ws.workload_rows
            ],
            "max_stored_bodies": None,
            "stored_bodies": counts["bodies"],
            "retention_days": self.store.body_retention_days(self.ws.org_id),
            "redact": True,
            "max_bodies_per_workload_per_day": policy.max_bodies_per_workload_per_day,
            "edge_sampling": self.settings.ingest.edge_sampling,
            "max_body_bytes": policy.max_body_bytes,
        }

    def save_capture(self, c: dict[str, Any]) -> dict[str, Any]:
        def rate_ok(r: Any) -> bool:
            return finite(r) and 0 <= r <= 1

        require(rate_ok(c.get("default_sample_rate")), "Enter a rate between 0 and 100%.")
        workloads = c.get("workloads") or []
        require(
            all(rate_ok(w.get("sample_rate")) for w in workloads),
            "Enter a rate between 0 and 100%.",
        )
        retention = c.get("retention_days")
        require(
            isinstance(retention, int) and 0 <= retention <= RETENTION_STEPS[-1],
            f"Enter retention as a whole number of days up to {RETENTION_STEPS[-1]}, "
            "for example 30.",
        )
        saved = dict(self.ws.setting(CAPTURE_SETTING, {}))
        saved["default_sample_rate"] = float(c["default_sample_rate"])
        cap = c.get("max_bodies_per_workload_per_day")
        if cap is not None:
            require(
                isinstance(cap, int) and cap >= 0,
                "Enter the daily cap as a whole number, for example 200.",
            )
            saved["max_bodies_per_workload_per_day"] = cap
        size = c.get("max_body_bytes")
        if size is not None:
            require(
                isinstance(size, int) and size >= 1024,
                "Enter the largest body in bytes, at least 1024.",
            )
            saved["max_body_bytes"] = size
        saved["workloads"] = {
            w["workload_id"]: {
                "sample_rate": float(w["sample_rate"]),
                "paused": bool(w.get("paused")),
            }
            for w in workloads
        }
        self.store.put_setting(self.ws.org_id, CAPTURE_SETTING, saved)
        self.store.set_body_retention_days(self.ws.org_id, int(retention or 0))
        self.ws.audit(
            "capture.changed", "Capture settings changed", [w["workload_id"] for w in workloads]
        )
        return self.capture()

    # ---- testing budget ----------------------------------------------------------------

    def _spend_by_workload(self) -> dict[str, float]:
        start = month_start()
        benches = {b["id"]: b["workload_id"] for b in self.store.list_benchmarks(self.ws.org_id)}
        spent: dict[str, float] = {}
        for run in self.store.list_runs(self.ws.org_id, states=["done"]):
            if run["started_at"] and run["started_at"] >= start:
                workload = benches.get(run["benchmark_id"])
                if workload:
                    spent[workload] = spent.get(workload, 0.0) + float(run["cost_usd"])
        return spent

    def budget(self) -> dict[str, Any]:
        """``EvalBudget``: this month's limit, spend so far and runs held for lack of budget."""
        budget = load_budget(self.store, self.settings, self.ws.org_id)
        spend = self.store.testing_spend(self.ws.org_id, month_start())
        allocation = self.ws.setting(ALLOCATION, {"mode": "share_of_spend", "pins": {}})
        pins: dict[str, float] = allocation.get("pins", {})
        by_workload = self._spend_by_workload()
        workloads = self.ws.workloads()
        free = (budget.monthly_usd or 0.0) - sum(pins.values())
        unpinned = [w for w in workloads if w["id"] not in pins]
        share_total = sum(w["share_of_spend_pct"] for w in unpinned)
        return {
            "month": dt.datetime.now(dt.UTC).strftime("%Y-%m"),
            "monthly_usd": budget.monthly_usd,
            "max_run_usd": budget.max_run_usd,
            "allocation": allocation.get("mode", "share_of_spend"),
            "early_stop": budget.early_stop,
            "spent_usd": round_usd(spend["spent_usd"]),
            "committed_usd": round_usd(spend["committed_usd"]),
            "saved_by_early_stop_usd": 0.0,
            "workloads": [
                {
                    "workload_id": w["id"],
                    "allocated_usd": round_usd(
                        pins[w["id"]]
                        if w["id"] in pins
                        else max(free, 0.0)
                        * (
                            w["share_of_spend_pct"] / share_total
                            if share_total
                            else 1 / max(len(unpinned), 1)
                        )
                    )
                    if budget.monthly_usd is not None
                    else 0.0,
                    "spent_usd": round_usd(by_workload.get(w["id"], 0.0)),
                    "pinned": w["id"] in pins,
                }
                for w in workloads
            ],
            "held_runs": [
                {
                    "bench_id": run["benchmark_id"],
                    "contender_id": run["contender_id"],
                    "estimate_usd": float((run["estimate"] or {}).get("usd", 0.0)),
                    "held_at": iso(run["created_at"]),
                    "reason": "budget_reached",
                }
                for run in self.store.list_runs(self.ws.org_id, states=["held"])
            ],
        }

    def _save_cost_terms(self, b: dict[str, Any]) -> None:
        """Keep ``cloud_commits`` and ``provider_discounts_pct`` when the app sends them; a save
        that leaves them out keeps what was there.
        """
        terms = dict(self.ws.setting(COST_SETTING, {}))
        if "cloud_commits" in b:
            commits = [c for c in b.get("cloud_commits") or [] if c != "none"]
            terms["cloud_commits"] = commits
        if "provider_discounts_pct" in b:
            terms["provider_discounts_pct"] = b.get("provider_discounts_pct") or {}
        if terms == self.ws.setting(COST_SETTING, {}):
            return
        try:
            CostSettings.model_validate({**self.settings.cost.model_dump(), **terms})
        except ValidationError as error:
            first = error.errors()[0]
            raise ActionError(
                f"Cloud terms not saved: {first['msg']}. Commitments are aws_edp, azure_macc or "
                "gcp_cud; discounts are a percent from 0 to 99."
            ) from None
        self.store.put_setting(self.ws.org_id, COST_SETTING, terms)

    def save_budget(self, b: dict[str, Any]) -> dict[str, Any]:
        monthly = b.get("monthly_usd")
        require(
            monthly is None or (finite(monthly) and monthly >= 0),
            "Enter a monthly amount in dollars, for example 600.",
        )
        mode = b.get("allocation", "share_of_spend")
        require(mode in ("share_of_spend", "manual"), "Choose share of spend or manual allocation.")
        pins = {
            w["workload_id"]: float(w["allocated_usd"])
            for w in b.get("workloads") or []
            if (w.get("pinned") or mode == "manual") and finite(w.get("allocated_usd"))
        }
        if monthly is not None and sum(pins.values()) > monthly:
            raise ActionError(
                "Pinned amounts add up to more than the monthly budget. Lower a pin or raise "
                f"the budget above ${math.ceil(sum(pins.values())):,}."
            )
        current = load_budget(self.store, self.settings, self.ws.org_id)
        save_budget(
            self.store,
            self.ws.org_id,
            Budget(
                monthly_usd=None if monthly is None else float(monthly),
                max_run_usd=current.max_run_usd,
                early_stop=bool(b.get("early_stop", current.early_stop)),
            ),
        )
        self.store.put_setting(self.ws.org_id, ALLOCATION, {"mode": mode, "pins": pins})
        self._save_cost_terms(b)
        self.ws.audit(
            "budget.changed",
            "Monthly testing budget removed"
            if monthly is None
            else f"Monthly testing budget set to ${monthly:,.0f}",
        )
        return self.budget()

    def estimate(self, bench_ids: list[str], contender_ids: list[str]) -> dict[str, Any]:
        """``RunEstimate`` for every benchmark × model pair, with what is left of the budget."""
        if not bench_ids or not contender_ids:
            return dict(ZERO_ESTIMATE)
        ctx = self.ws.services.job_context()
        total = {"calls": 0, "usd": 0.0, "usd_low": 0.0, "usd_high": 0.0, "minutes": 0.0}
        for bench_id in bench_ids:
            self.ws.bench_row(bench_id)
            for contender_id in contender_ids:
                self.ws.contender_row(contender_id)
                try:
                    one = estimate_run(ctx, self.ws.org_id, bench_id, contender_id)
                except JobError as error:
                    raise ActionError(str(error)) from error
                for key in total:
                    total[key] += one[key]
        budget = load_budget(self.store, self.settings, self.ws.org_id)
        spend = self.store.testing_spend(self.ws.org_id, month_start())
        left = (
            None
            if budget.monthly_usd is None
            else budget.monthly_usd - spend["spent_usd"] - spend["committed_usd"]
        )
        return {
            "calls": int(total["calls"]),
            "usd": round(total["usd"], 4),
            "usd_low": round(total["usd_low"], 4),
            "usd_high": round(total["usd_high"], 4),
            "minutes": round(total["minutes"], 1),
            "budget_left_usd": None if left is None else round(left, 2),
            "over_budget_usd": round(max(total["usd"] - left, 0.0), 2) if left is not None else 0.0,
        }

    # ---- models ------------------------------------------------------------------------

    def models(self) -> list[dict[str, Any]]:
        """``Model[]`` from the signed model feed: models with a list price that can be called."""
        feed = self.ws.services.feed
        if feed is None:
            return []
        today = dt.datetime.now(dt.UTC).date()
        out = []
        for model in feed.models:
            if (
                model.prices is None
                or model.status == "retired"
                or model.provider not in CONTRACT_PROVIDERS
            ):
                continue
            upcoming = [
                e
                for e in feed.events_for(model.id)
                if e.kind == "price_change" and e.date > today and e.price_to is not None
            ]
            change = min(upcoming, key=lambda e: e.date) if upcoming else None
            out.append(
                {
                    "id": model.id,
                    "provider": model.provider,
                    "family": model.family or model.id,
                    "open_weight": bool(model.open_weight),
                    "input_price_per_m": model.prices.input_per_m,
                    "output_price_per_m": model.prices.output_per_m,
                    "price_source": "verified" if model.prices.confirmed else "illustrative",
                    "released_on": model.released_on.isoformat() if model.released_on else None,
                    "retires_on": model.retires_on.isoformat() if model.retires_on else None,
                    "scheduled_price": {
                        "effective_on": change.date.isoformat(),
                        "input_price_per_m": change.price_to.input_per_m,
                        "output_price_per_m": change.price_to.output_per_m,
                        "price_source": "verified" if change.confirmed else "illustrative",
                    }
                    if change and change.price_to
                    else None,
                    "context_tokens": model.context_tokens or 0,
                }
            )
        return out

    def suggest_models(self, workload_ids: list[str]) -> list[dict[str, Any]]:
        """Models worth testing, from :func:`modelsure.suggest.suggest` (the same rules as
        ``modelsure migrate``), within the hosts and kinds of model modelsure.yaml allows.

        Cost differences are at list price, weighted by the workloads' own mix of input and
        output tokens. A model with no known price says so and never counts as cheaper. Whether
        a key is present is checked for the endpoint each model would be called on.
        """
        rows = [w for w in self.ws.workload_rows if not workload_ids or w["id"] in workload_ids]
        feed = self.ws.services.feed
        if feed is None:
            return []
        input_tokens = sum(int(self.ws.traffic[w["id"]]["input_tokens"]) for w in rows)
        output_tokens = sum(int(self.ws.traffic[w["id"]]["output_tokens"]) for w in rows)
        current = sorted({m for m in (self.ws.baseline_model(w) for w in rows) if m})
        if not current or not (input_tokens or output_tokens):
            return []
        catalogue = self.ws.services.catalogue
        infos = [catalogue.lookup(m) for m in current]
        priced = [i for i in infos if i.priced]
        now_cost = (
            sum(i.cost(input_tokens, output_tokens) for i in priced) / len(priced)
            if priced
            else 0.0
        )
        picks = suggest(
            feed,
            current,
            rules=Rules.from_settings(self.settings),
            limit=6,
            per_group=2,
            token_mix=(float(input_tokens), float(output_tokens)),
        )
        out: list[dict[str, Any]] = []
        for pick in picks:
            delta = 0.0
            reason = pick.reason
            if pick.price is not None and now_cost:
                cost = pick.price.cost(input_tokens, output_tokens)
                delta = round(100 * (cost / now_cost - 1), 1)
            elif pick.price is None:
                reason = f"{reason} (cost change unknown)" if "unknown" not in reason else reason
            out.append(
                {
                    "model_id": pick.model,
                    "group": "newer" if pick.group == "replacement" else pick.group,
                    "reason": reason,
                    "est_cost_delta_pct": delta,
                    "preselected": False,
                    "provider_key_present": key_present(self.settings, pick.model),
                }
            )
        if out:
            out[0]["preselected"] = True
        return out

    def add_contender(self, i: dict[str, Any]) -> dict[str, Any]:
        model_id = str(i.get("modelId") or "").strip()
        require(bool(model_id), "Enter a model id, for example gpt-5-mini.")
        row = add_contender(
            self.store, self.settings, self.ws.services.catalogue, self.ws.org_id, model_id,
            endpoint=i.get("endpoint") or None, provider=i.get("provider") or None,
            input_price_per_m=i.get("inputPricePerM"), output_price_per_m=i.get("outputPricePerM"),
        )  # fmt: skip
        self.ws.__dict__.pop("contender_rows", None)
        return self.ws.contender_contract(row)

    # ---- jobs and runs -----------------------------------------------------------------

    def discover(self) -> dict[str, Any]:
        return {"jobId": request_discovery(self.store, self.ws.org_id)}

    def build_bench(self, workload_id: str, cases: int | None) -> dict[str, Any]:
        self.ws.workload(workload_id)
        require(
            cases is None or (isinstance(cases, int) and cases >= 1),
            "Enter a number of cases, for example 250.",
        )
        request_discovery(self.store, self.ws.org_id)
        return {"jobId": request_benchmark(self.store, self.ws.org_id, workload_id, cases)}

    def job(self, job_id: str) -> dict[str, Any]:
        row = JobQueue(self.store).get(job_id)
        if row is None or row["org_id"] != self.ws.org_id:
            raise NotFound(f"Job {job_id} not found.")
        return {
            "id": row["id"], "kind": row["kind"], "state": row["state"],
            "progress": row["progress"], "result": row["result"], "error": row["error"],
        }  # fmt: skip

    def start_runs(
        self, bench_ids: list[str], contender_ids: list[str], allow_over: bool
    ) -> dict[str, Any]:
        require(
            bool(bench_ids) and bool(contender_ids),
            "Pick at least one workload and one model to test.",
        )
        run_ids = []
        for bench_id in bench_ids:
            self.ws.bench_row(bench_id)
            for contender_id in contender_ids:
                run_id, _ = request_run(
                    self.store, self.ws.org_id, bench_id, contender_id,
                    allow_over_budget=allow_over, trigger="manual",
                    engine=self.settings.engine, engine_version=__version__,
                )  # fmt: skip
                run_ids.append(run_id)
        return {"runs": self.runs(run_ids)}

    def runs(self, run_ids: list[str] | None = None) -> list[dict[str, Any]]:
        """``RunProgress[]`` for these runs, or every run not finished yet plus today's."""
        queue = JobQueue(self.store)
        rows = self.store.list_runs(self.ws.org_id)
        if run_ids is not None:
            wanted = set(run_ids)
            rows = [r for r in rows if r["id"] in wanted]
        out = []
        for row in rows:
            job = queue.latest(f"{self.ws.org_id}:run:{row['id']}") or {}
            progress = job.get("progress") or {}
            result = row["result"] or {}
            out.append(
                {
                    "id": row["id"],
                    "bench_id": row["benchmark_id"],
                    "contender_id": row["contender_id"],
                    "state": row["state"] if row["state"] in _RUN_STATES else "queued",
                    "done": int(progress.get("done", result.get("n", 0))),
                    "total": int(progress.get("total", result.get("n", 0))),
                    "verdict": row["verdict"],
                    "error": row["error"]
                    or (job.get("error") if job.get("state") == "failed" else None),
                    "created_at": iso(row["created_at"]),
                }
            )
        return out

    # ---- first-run setup ---------------------------------------------------------------

    def _saved(self) -> dict[str, Any]:
        saved: dict[str, Any] = self.ws.setting(ONBOARDING, {})
        return saved

    def _save_onboarding(self, changes: dict[str, Any]) -> dict[str, Any]:
        saved = {**self._saved(), **changes}
        self.store.put_setting(self.ws.org_id, ONBOARDING, saved)
        return saved

    def onboarding(self) -> dict[str, Any] | None:
        """``OnboardingState``, or ``None`` once setup is done (or results came another way)."""
        saved = self._saved()
        if not saved and self.ws.latest_runs:
            return None
        step = saved.get("step") or ("org" if self.cloud else "connect")
        if step == "done":
            return None
        if saved.get("pending"):
            saved = self._start_first_runs(saved)
        return self._onboarding_view(step, saved)

    def _onboarding_view(self, step: str, saved: dict[str, Any]) -> dict[str, Any]:
        found = []
        first, last, total = None, None, 0
        for w in self.ws.workload_rows:
            t = self.ws.traffic[w["id"]]
            total += int(t["requests"])
            first = min(filter(None, [first, t["first_ts"]]), default=None)
            last = max(filter(None, [last, t["last_ts"]]), default=None)
            if t["bodies"]:
                found.append(
                    {
                        "workload_id": w["id"],
                        "requests": int(t["requests"]),
                        "example_case_id": f"example:{w['id']}",
                    }
                )
        arrivals = []
        if total and first is not None and last is not None:
            arrivals = [{"at": iso(first), "requests": 1}] if total > 1 else []
            arrivals.append({"at": iso(last), "requests": total})
        chosen = list(saved.get("chosen_model_ids", []))
        estimate = self._first_run_estimate(chosen)
        budget = load_budget(self.store, self.settings, self.ws.org_id)
        suggested = budget.monthly_usd or max(25, 5 * math.ceil(estimate["usd"] * 4 / 5))
        return {
            "step": step,
            "org_name": saved.get("org_name") or self.ws.org["name"],
            "email": self.ws.principal.email or "",
            "connect": {
                "via": saved.get("via"),
                "key_last4": saved.get("key_last4"),
                "first_request_at": iso(first) if total else None,
                "arrivals": arrivals,
            },
            "workloads_found": found,
            "suggestions": self.suggest_models([f["workload_id"] for f in found]),
            "chosen_model_ids": chosen,
            "suggested_monthly_usd": suggested,
            "first_run": {"estimate": estimate, "run_ids": list(saved.get("run_ids", []))},
        }

    def _chosen_contenders(self, chosen: list[str]) -> list[str]:
        ids = {
            r["model_id"]: r["id"]
            for r in self.store.list_contenders(self.ws.org_id)
            if r["role"] == "contender"
        }
        return [ids[m] for m in chosen if m in ids]

    def _first_run_estimate(self, chosen: list[str]) -> dict[str, Any]:
        benches = [b["id"] for b in self.ws.current_benches.values()]
        try:
            return self.estimate(benches, self._chosen_contenders(chosen))
        except (ActionError, NotFound):
            return dict(ZERO_ESTIMATE)

    def save_onboarding(self, p: dict[str, Any]) -> dict[str, Any]:
        """Apply one setup step's answers. Moving forward starts the work each step implies."""
        saved = self._saved()
        if saved.get("step") == "done":
            raise ActionError("Setup is already finished for this organisation. Open Home.")
        changes: dict[str, Any] = {}
        if "org_name" in p:
            name = str(p["org_name"] or "").strip()
            require(bool(name), "Enter a name, for example Halden Payments.")
            changes["org_name"] = name
        if "via" in p:
            require(p["via"] in _VIA, "Choose how your traffic reaches ModelSure.")
            changes["via"] = p["via"]
        if "chosen_model_ids" in p:
            chosen = [str(m) for m in p["chosen_model_ids"] or []]
            require(bool(chosen), "Choose at least one model.")
            for model in chosen:
                self.add_contender({"modelId": model})
            changes["chosen_model_ids"] = chosen
        if "monthlyUsd" in p:
            monthly = p["monthlyUsd"]
            require(
                finite(monthly) and monthly > 0,
                "Enter a monthly amount in dollars, for example 100.",
            )
            current = load_budget(self.store, self.settings, self.ws.org_id)
            save_budget(
                self.store,
                self.ws.org_id,
                Budget(float(monthly), current.max_run_usd, current.early_stop),
            )
        if "sampleRate" in p:
            rate = p["sampleRate"]
            require(finite(rate) and 0 < rate <= 1, "Enter a sampling rate between 1 and 100%.")
            capture = dict(self.ws.setting(CAPTURE_SETTING, {}))
            capture["default_sample_rate"] = float(rate)
            self.store.put_setting(self.ws.org_id, CAPTURE_SETTING, capture)
        step = p.get("step")
        if step is not None:
            require(step in _STEPS, f"Unknown setup step '{step}'.")
            changes["step"] = step
        saved = self._save_onboarding(changes)
        if step == "workloads":
            request_discovery(self.store, self.ws.org_id)
        if step == "budget":
            self._request_benchmarks()
        if step == "results":
            saved = self._start_first_runs({**saved, "pending": True})
        return self._onboarding_view(saved.get("step") or "connect", saved)

    def _request_benchmarks(self) -> None:
        """Queue a benchmark for every workload with kept requests that has none yet."""
        request_discovery(self.store, self.ws.org_id)
        for w in self.ws.workload_rows:
            if not w["current_bench_id"] and self.ws.traffic[w["id"]]["bodies"]:
                request_benchmark(self.store, self.ws.org_id, w["id"])

    def _start_first_runs(self, saved: dict[str, Any]) -> dict[str, Any]:
        """Start the first runs on every benchmark that is ready; the rest start once built."""
        self.ws.__dict__.pop("current_benches", None)
        contenders = self._chosen_contenders(saved.get("chosen_model_ids", []))
        started = {
            (r["benchmark_id"], r["contender_id"]) for r in self.store.list_runs(self.ws.org_id)
        }
        run_ids = list(saved.get("run_ids", []))
        queue = JobQueue(self.store)
        waiting = False
        for w in self.ws.workload_rows:
            bench = self.ws.current_benches.get(w["id"])
            if bench is None:
                job = queue.latest(f"{self.ws.org_id}:freeze:{w['id']}") or {}
                waiting = waiting or job.get("state") in ("queued", "running")
                continue
            for contender_id in contenders:
                if (bench["id"], contender_id) in started:
                    continue
                run_id, _ = request_run(
                    self.store, self.ws.org_id, bench["id"], contender_id, trigger="manual",
                    engine=self.settings.engine, engine_version=__version__,
                )  # fmt: skip
                run_ids.append(run_id)
        return self._save_onboarding({"run_ids": run_ids, "pending": waiting})
