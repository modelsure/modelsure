"""Results as the app reads them: the comparison table (``Snapshot``), the cost plans built on it,
Home's ``Dashboard``, the config change a plan exports and the decisions recorded against it.

Everything is derived from finished runs on each workload's current benchmark, today's list prices
and the request rate seen so far. Nothing here calls a model.
"""

from __future__ import annotations

import datetime as dt
import hashlib
from collections import Counter
from typing import Any

from modelsure.actions import ActionError
from modelsure.api.workspace import NotFound, Workspace, now_iso, require, round_usd
from modelsure.config import ConfigError
from modelsure.contract import iso, run_to_contract
from modelsure.costs import RunCosts
from modelsure.eval.baseline.stats import benjamini_hochberg
from modelsure.export import Move, Moves, callers, render
from modelsure.feed import Event
from modelsure.report import too_slow, with_speed

CHEAPEST_SAFE = "cheapest-safe"
SNAPSHOT_ID = "current"
_VERDICT_ORDER = {"switch": 0, "not_enough_evidence": 1, "dont_switch": 2}
_FEED_CHANGE = {
    "release": "model_released",
    "price_change": "price_change",
    "retirement_announced": "retirement_announced",
    "retired": "retirement_announced",
}
_WATCH_KIND = {
    "release": "released",
    "price_change": "repriced",
    "retirement_announced": "retiring",
    "retired": "retiring",
}


def run_contract(row: dict[str, Any]) -> dict[str, Any]:
    """``Run``, with the figures a run may lack (no price known, no timing) set to zero."""
    data = run_to_contract(row)
    if data["cost_delta_pct"] is None:
        data["cost_delta_pct"] = 0.0
    if data["token_ratio_vs_baseline"] is None:
        data.pop("token_ratio_vs_baseline")
    if data["judge_tier"] is None:
        data.pop("judge_tier")
    latency = data["latency_ms"]
    data["latency_ms"] = {k: latency[k] or 0.0 for k in ("p50", "p95")}
    summary = data["latency"]
    data["latency"] = {
        "ttft_p50_ms": summary.get("ttft_p50_ms"),
        "ttft_p95_ms": summary.get("ttft_p95_ms"),
        "total_p50_ms": summary.get("total_p50_ms") or 0.0,
        "total_p95_ms": summary.get("total_p95_ms") or 0.0,
        "tps_p50": summary.get("tps_p50"),
        "delta_ttft_p95_ms": summary.get("delta_ttft_p95_ms"),
        "delta_total_p95_ms": summary.get("delta_total_p95_ms") or 0.0,
        "exceeds_slo": bool(summary.get("exceeds_slo")),
    }
    data["judge"] = {
        "model_id": data["judge"].get("model_id") or "",
        **{
            k: data["judge"].get(k) or 0
            for k in (
                "judged_cases",
                "rule_check_calls",
                "input_tokens",
                "output_tokens",
                "cost_usd",
            )
        },
    }
    return data


class Results:
    """The comparison table and everything priced from it, for one :class:`Workspace`."""

    def __init__(self, ws: Workspace) -> None:
        self.ws = ws
        costs = RunCosts(ws.store, ws.settings, ws.services.catalogue, ws.org_id)
        #: Runs whose cost change is unknown because a price is missing. They carry
        #: `price_known: false` and a placeholder 0%, never rank as cheaper and never enter a
        #: plan's total.
        self.unpriced: set[str] = set()
        #: Runs too slow for their workload's speed limit, as the limits read today. They are
        #: never recommended, never part of a cheapest plan and cannot be signed off.
        self.slow: set[str] = set()
        self.bench_workload = {b["id"]: wid for wid, b in ws.current_benches.items()}
        self.runs = []
        for row in ws.latest_runs:
            delta = costs.delta_pct(row)
            workload_id = self.bench_workload.get(row["benchmark_id"])
            result = with_speed(ws.settings, workload_id, row.get("result") or {})
            data = run_contract({**row, "result": {**result, "cost_delta_pct": delta}})
            if delta is None:
                self.unpriced.add(data["id"])
            if too_slow(result):
                self.slow.add(data["id"])
            self.runs.append(data)
        self.labels = {c["id"]: c["label"] for c in ws.contenders()}
        self.allowed = self._committed_contenders()

    def _committed_contenders(self) -> set[str] | None:
        """With ``cost.commitments_only``, the models billed through a cloud commitment."""
        settings = self.ws.settings
        terms = self.ws.cost_terms()
        hosts = terms.committed_hosts
        if not (terms.commitments_only and hosts):
            return None
        catalogue = self.ws.services.catalogue
        allowed = set()
        for row in self.ws.contender_rows:
            try:
                endpoint = settings.endpoint_for(row["model_id"], row["endpoint"])
            except ConfigError:
                continue
            if catalogue.lookup(row["model_id"], endpoint=endpoint).host in hosts:
                allowed.add(row["id"])
        return allowed

    def priced(self, run: dict[str, Any]) -> bool:
        return run["id"] not in self.unpriced

    def plannable(self, run: dict[str, Any]) -> bool:
        """Whether a run may be part of a plan: its cost is known and it is billed as allowed."""
        return self.priced(run) and (self.allowed is None or run["contender_id"] in self.allowed)

    def proven(self, run: dict[str, Any]) -> bool:
        """A Switch answer from a model fast enough for the workload: the only kind recommended."""
        return run["verdict"] == "switch" and run["id"] not in self.slow

    # ---- the table ---------------------------------------------------------------------

    def runs_for(self, workload_id: str) -> list[dict[str, Any]]:
        return [r for r in self.runs if self.bench_workload.get(r["bench_id"]) == workload_id]

    def ranked(self, workload_id: str) -> list[dict[str, Any]]:
        return sorted(
            self.runs_for(workload_id),
            key=lambda r: (
                _VERDICT_ORDER[r["verdict"]],
                r["id"] in self.slow,  # too slow ranks after every model fast enough
                not self.priced(r),  # an unknown cost never ranks as cheaper
                r["cost_delta_pct"],
                -r["quality_diff_pts"],
            ),
        )

    def recommended(self, workload_id: str) -> dict[str, Any] | None:
        """The cheapest model proven as good as the current one, if it is cheaper."""
        safe = [r for r in self.ranked(workload_id) if self.proven(r)]
        safe = [r for r in safe if self.plannable(r) and r["cost_delta_pct"] < 0]
        return min(safe, key=lambda r: r["cost_delta_pct"]) if safe else None

    def snapshot(self, snapshot_id: str | None = None) -> dict[str, Any]:
        """``Snapshot``. There is one, ``current``: the latest result for every model tested."""
        if snapshot_id not in (None, SNAPSHOT_ID):
            raise NotFound(f"Snapshot {snapshot_id} not found. Open the latest results instead.")
        stats = self.ws.settings.stats
        rejected = benjamini_hochberg([r["p_noninferior"] for r in self.runs], stats.fdr_q)
        finished = [r["finished_at"] for r in self.runs if r["finished_at"]]
        return {
            "id": SNAPSHOT_ID,
            "label": "Latest results" if self.runs else "No results yet",
            "as_of": max(finished) if finished else now_iso(),
            "bench_states": [self.bench_state(b) for b in self.ws.current_benches.values()],
            "runs": self.runs,
            "fdr": {
                "method": "BH+FCR",
                "q": stats.fdr_q,
                "cells": len(self.runs),
                "non_inferior_at_q": sum(rejected),
                "ci_level": stats.ci_level,
            },
            "rankings": [self.ranking(w) for w in self.workload_ids_with_runs()],
            "cost_projection": self.cost_projection(),
        }

    def workload_ids_with_runs(self) -> list[str]:
        return [w["id"] for w in self.ws.workload_rows if self.runs_for(w["id"])]

    def bench_state(self, bench: dict[str, Any]) -> dict[str, Any]:
        """Labels collected so far. The baseline engine judges alone: no calibration yet."""
        labels = [
            lb
            for lb in self.ws.store.list_labels(self.ws.org_id, bench["id"])
            if lb["human"] != "skip"
        ]
        agreed = sum(1 for lb in labels if lb["human"] == lb["judge"])
        return {
            "bench_id": bench["id"],
            "label_count": len(labels),
            "calibration": {
                "mode": "judge_only",
                "judge_human_agreement_pct": round(100 * agreed / len(labels), 1)
                if labels
                else None,
                "rectifier_mean": 0.0,
                "rectifier_var_over_k": 0.1,
            },
        }

    def ranking(self, workload_id: str) -> dict[str, Any]:
        ranked = self.ranked(workload_id)
        best = ranked[0]
        return {
            "workload_id": workload_id,
            "baseline_retires_on": self.retires_on(workload_id),
            "ranked": [
                {
                    "contender_id": r["contender_id"],
                    "rank": i + 1,
                    "verdict": r["verdict"],
                    "quality_diff_pts": r["quality_diff_pts"],
                    "ci_low": r["ci_low"],
                    "ci_high": r["ci_high"],
                    "cost_delta_pct": r["cost_delta_pct"],
                }
                for i, r in enumerate(ranked)
            ],
            "best_contender_id": best["contender_id"],
            "clean_switch": self.proven(best),
            "what_breaks": self.what_breaks(best),
        }

    def what_breaks(self, run: dict[str, Any]) -> list[dict[str, Any]]:
        """Checks the model fails, most often first, with up to three example cases each."""
        counts: Counter[str] = Counter()
        breakdown = run["check_breakdown"]
        counts.update(breakdown.get("failed_checks") or {})
        counts.update(breakdown.get("rule_failures") or {})
        if not counts:
            return []
        examples: dict[str, list[str]] = {}
        for row in self.ws.store.case_results(run["id"]):
            for check_id in row["failed_checks"] or []:
                examples.setdefault(check_id, [])
                if len(examples[check_id]) < 3:
                    examples[check_id].append(row["case_id"])
        n = max(run["n"], 1)
        return [
            {
                "check_id": check_id,
                "cases": cases,
                "rate_pct": round(100 * cases / n, 1),
                "example_case_ids": examples.get(check_id, []),
            }
            for check_id, cases in counts.most_common()
        ]

    # ---- the model feed ----------------------------------------------------------------

    def retires_on(self, workload_id: str) -> str | None:
        return self.ws.retires_on(self.ws.workload(workload_id))

    def models_in_use(self) -> list[str]:
        models = {self.ws.baseline_model(w) for w in self.ws.workload_rows}
        models |= {r["model_id"] for r in self.ws.contender_rows}
        return sorted(m for m in models if m)

    def feed_events(self, *, back_days: int = 90, ahead_days: int = 365) -> list[tuple[str, Event]]:
        """``(model in use, event)`` for every feed event about a model in use, newest first."""
        feed = self.ws.services.feed
        if feed is None:
            return []
        today = dt.datetime.now(dt.UTC).date()
        window = (today - dt.timedelta(days=back_days), today + dt.timedelta(days=ahead_days))
        found = []
        for name in self.models_in_use():
            model = feed.find(name)
            if model is None:
                continue
            for event in feed.events_for(model.id):
                if window[0] <= event.date <= window[1] and event.kind in _FEED_CHANGE:
                    found.append((name, event))
        return sorted(found, key=lambda pair: pair[1].date, reverse=True)

    def watch_events(self) -> list[dict[str, Any]]:
        """``WatchEvent[]`` from the model feed. Watches are not run yet, so none is triggered."""
        return [
            {
                "id": f"feed-{event.kind}-{event.model}-{event.date.isoformat()}",
                "kind": _WATCH_KIND[event.kind],
                "model_ids": [name],
                "detected_at": f"{event.date.isoformat()}T00:00:00Z",
                "effective_on": (event.retires_on or event.date).isoformat(),
                "detail": event.note or _event_sentence(name, event),
                "watch_id": None,
                "runs_triggered": 0,
                "run_ids": [],
                "cases_run": 0,
                "cases_from_cache": 0,
                "spend_usd": 0.0,
                "notification_ids": [],
            }
            for name, event in self.feed_events()
        ]

    # ---- cost --------------------------------------------------------------------------

    def per_contender_monthly(self, workload_id: str) -> dict[str, float]:
        now = self.ws.monthly_cost[workload_id]
        return {
            r["contender_id"]: round_usd(now * (1 + r["cost_delta_pct"] / 100))
            for r in self.runs_for(workload_id)
            if self.priced(r)
        }

    def scheduled(self) -> list[dict[str, Any]]:
        """Known future price changes of a current model, at today's volume."""
        today = dt.datetime.now(dt.UTC).date()
        out = []
        for workload in self.ws.workload_rows:
            model = self.ws.baseline_model(workload)
            for name, event in self.feed_events(back_days=0):
                if name != model or event.kind != "price_change" or event.date <= today:
                    continue
                if event.price_to is None:
                    continue
                t = self.ws.traffic[workload["id"]]
                volume = self.ws.monthly_volume(workload["id"])
                requests = max(int(t["requests"]), 1)
                per_request = (
                    (
                        int(t["input_tokens"]) * event.price_to.input_per_m
                        + int(t["output_tokens"]) * event.price_to.output_per_m
                    )
                    / 1e6
                    / requests
                )
                out.append(
                    {
                        "model_id": name,
                        "effective_on": event.date.isoformat(),
                        "monthly_usd": round_usd(per_request * volume),
                    }
                )
        return out

    def plans(self) -> list[dict[str, Any]]:
        """The cheapest proven switch per workload, then one "what if" plan per model tested."""
        costs = self.ws.monthly_cost
        current = sum(costs.values())
        plans = []
        moves = {w: r for w in costs if (r := self.recommended(w)) is not None}
        if moves:
            total = current + sum(costs[w] * r["cost_delta_pct"] / 100 for w, r in moves.items())
            plans.append(
                self._plan(CHEAPEST_SAFE, "Cheapest proven switch per workload", None, total,
                           current, list(moves), kind="cheapest_safe", not_switch=0)
            )  # fmt: skip
        for contender_id in sorted({r["contender_id"] for r in self.runs}):
            moved = [r for r in self.runs if r["contender_id"] == contender_id]
            if not all(self.plannable(r) for r in moved):
                continue  # no projection without a price, or off the committed clouds
            workloads = [self.bench_workload[r["bench_id"]] for r in moved]
            total = current + sum(
                costs[self.bench_workload[r["bench_id"]]] * r["cost_delta_pct"] / 100 for r in moved
            )
            plans.append(
                self._plan(
                    f"all-{contender_id}",
                    f"Every tested workload on {self.labels.get(contender_id, contender_id)}",
                    contender_id, total, current, workloads, kind="what_if",
                    not_switch=sum(1 for r in moved if not self.proven(r)),
                )
            )  # fmt: skip
        return plans

    @staticmethod
    def _plan(
        plan_id: str, label: str, contender_id: str | None, monthly: float, current: float,
        moved: list[str], *, kind: str, not_switch: int,
    ) -> dict[str, Any]:  # fmt: skip
        savings = round_usd(current - monthly)
        return {
            "id": plan_id, "label": label, "contender_id": contender_id,
            "monthly_usd": round_usd(monthly), "savings_usd": savings,
            "savings_low_usd": savings, "savings_high_usd": savings, "range_pct": 0.0,
            "workloads_moved": moved, "kind": kind, "workloads_not_switch": not_switch,
            "best_available": [],
        }  # fmt: skip

    def cost_projection(self) -> dict[str, Any]:
        costs = self.ws.monthly_cost
        return {
            "as_of": now_iso(),
            "basis": "Today's list prices × the request rate seen so far, for each workload.",
            "current_monthly_usd": round_usd(sum(costs.values())),
            "scheduled": self.scheduled(),
            "plans": self.plans(),
            "by_workload": [
                {
                    "workload_id": w,
                    "baseline_monthly_usd": round_usd(cost),
                    "per_contender_monthly_usd": self.per_contender_monthly(w),
                    "recommended_contender_id": (r := self.recommended(w)) and r["contender_id"],
                }
                for w, cost in costs.items()
            ],
            "caching": {"system_prompt_share_of_input_pct": 0.0, "note": ""},
            "reasoning": [],
            "notes": self.cost_notes(),
            "cloud_commits": list(self.ws.cost_terms().cloud_commits) or ["none"],
        }

    def cost_notes(self) -> list[str]:
        notes = []
        if self.unpriced:
            notes.append(
                "Some models have no price yet, so their cost change is unknown and they are left "
                "out of plans. Add prices under 'prices:' in modelsure.yaml, or 'self_hosting:' "
                "for your own servers."
            )
        if self.allowed is not None:
            notes.append("Plans use only models billed through your cloud commitments.")
        return notes

    def plan(self, plan_id: str) -> dict[str, Any]:
        for plan in self.plans():
            if plan["id"] == plan_id:
                return plan
        raise NotFound(f"Plan {plan_id} not found in the latest results. Open Cost again.")

    # ---- moves, the config change and decisions ----------------------------------------

    def moves(self, plan: dict[str, Any]) -> list[dict[str, Any]]:
        """``SignOff.moves`` for a plan: each workload it moves, from and to which model."""
        out = []
        for workload_id in plan["workloads_moved"]:
            runs = self.runs_for(workload_id)
            target = plan["contender_id"] or (self.recommended(workload_id) or {}).get(
                "contender_id"
            )
            run = next((r for r in runs if r["contender_id"] == target), None)
            if run is None:
                continue
            workload = self.ws.workload(workload_id)
            out.append(
                {
                    "workload_id": workload_id,
                    "from_contender_id": self.ws.baseline_model(workload) or "",
                    "to_contender_id": run["contender_id"],
                    "run_id": run["id"],
                    "verdict": run["verdict"],
                    "least_bad": False,
                }
            )
        return out

    def export_diff(self, plan_id: str, fmt: str) -> str:
        """The config change for a plan, from :func:`modelsure.export.render` (the CLI's too)."""
        plan = self.plan(plan_id)
        rows = []
        for move in self.moves(plan):
            to = self.ws.contender_row(move["to_contender_id"])
            workload = self.ws.workload(move["workload_id"])
            saving = self.ws.monthly_cost[workload["id"]] - self.per_contender_monthly(
                workload["id"]
            ).get(to["id"], 0.0)
            rows.append((workload, move["from_contender_id"], to, saving))
        rows.sort(key=lambda r: (bool(r[0]["critical"]), -r[3], r[0]["id"]))
        total = len(self.ws.workload_rows)
        head = [
            f"# ModelSure export ({fmt}), plan {plan['id']}",
            f"# {plan['label']}",
            f"# {len(rows)} of {total} workloads move · projected ${plan['monthly_usd']:,.2f} per "
            f"month · prices as of {dt.datetime.now(dt.UTC).date().isoformat()}",
            "# ModelSure does not apply this change. Review it and merge it in your repository.",
        ]
        unproven = []
        for move in self.moves(plan):
            if move["run_id"] in self.slow:
                unproven.append(f"{move['workload_id']} (too slow)")
            elif move["verdict"] != "switch":
                unproven.append(move["workload_id"])
        if unproven:
            head.append(
                "# A what-if, not a recommendation: not a proven switch for "
                + ", ".join(unproven)
                + "."
            )
        users, alias_users, aliases = callers(
            self.ws.store, self.ws.org_id, self.ws.workload_rows, self.ws.baseline_model
        )
        moves = Moves(
            [
                Move(
                    w["id"], old, to["model_id"], to.get("endpoint"), bool(w["critical"]),
                    aliases.get(w["id"]),
                )
                for w, old, to, _ in rows
            ],
            "plan",
            users,
            alias_users,
        )  # fmt: skip
        return render(moves, self.ws.settings, fmt=fmt, header=head)

    def record_sign_off(
        self, snapshot_id: str, plan_id: str, note: str, fmt: str, *, approver: Any = None
    ) -> dict[str, Any]:
        """Record a decision on a plan. Only proven switches may be recorded.

        ``approver`` names who approved it (a person's name or role); without it, the signed-in
        member is recorded.
        """
        if snapshot_id != SNAPSHOT_ID:
            raise NotFound(f"Snapshot {snapshot_id} not found. Open the latest results instead.")
        if not note.strip():
            raise ActionError(
                "Write a note for the audit trail, for example "
                '"Before the 2027-01-01 price change."'
            )
        if fmt not in ("litellm", "patch"):
            raise ActionError("Choose the litellm or patch format for the config change.")
        plan = self.plan(plan_id)
        moves = self.moves(plan)
        if not moves:
            raise ActionError("This plan moves no workload, so there is nothing to record.")
        unproven = [m["workload_id"] for m in moves if m["verdict"] != "switch"]
        if unproven:
            raise ActionError(
                f"Only proven switches can be recorded; {', '.join(unproven)} "
                "would move to a model that is not shown to be as good."
            )
        slow = [m["workload_id"] for m in moves if m["run_id"] in self.slow]
        if slow:
            raise ActionError(
                f"Only models fast enough can be recorded; the model is too slow for "
                f"{', '.join(slow)} (see the speed limits under 'workloads:' in modelsure.yaml)."
            )
        named = str(approver).strip() if approver is not None else self.ws.principal.handle
        require(bool(named) and len(named) <= 128, "Name who approves this, in 128 characters.")
        diff = self.export_diff(plan_id, fmt)
        row = self.ws.store.record_sign_off(
            self.ws.org_id,
            {
                "snapshot_id": snapshot_id,
                "plan_id": plan_id,
                "approver": named,
                "note": note.strip(),
                "moves": moves,
                "diff_format": fmt,
                "diff_sha256": hashlib.sha256(diff.encode()).hexdigest(),
            },
        )
        count = len(moves)
        self.ws.audit(
            "signoff.recorded",
            f'Decision recorded on "{plan["label"]}": {count} workload{"s" if count != 1 else ""}',
            [plan_id, *(m["workload_id"] for m in moves)],
        )
        return sign_off_contract(row)

    # ---- Home --------------------------------------------------------------------------

    def dashboard(self) -> dict[str, Any] | None:
        """``Dashboard``, or ``None`` before the first finished run."""
        if not self.runs:
            return None
        decided = self.decided_moves()
        statuses = [self.workload_status(w, decided.get(w["id"])) for w in self.ws.workload_rows]
        plans = {p["id"]: p for p in self.plans()}
        best = plans.get(CHEAPEST_SAFE)
        scheduled = self.scheduled()
        now = sum(self.ws.monthly_cost.values())
        return {
            "as_of": now_iso(),
            "workloads": statuses,
            "spend": {
                "now_usd": round_usd(now),
                "scheduled": {
                    "model_id": scheduled[0]["model_id"],
                    "effective_on": scheduled[0]["effective_on"],
                    "usd": scheduled[0]["monthly_usd"],
                }
                if scheduled
                else None,
                "best_plan_id": best["id"] if best else None,
                "best_usd": best["monthly_usd"] if best else None,
                "best_low_usd": best["monthly_usd"] if best else None,
                "best_high_usd": best["monthly_usd"] if best else None,
                "decided_saving_usd": round_usd(
                    sum(
                        self.ws.monthly_cost[w]
                        - self.per_contender_monthly(w).get(m["to"], self.ws.monthly_cost[w])
                        for w, m in decided.items()
                    )
                ),
            },
            "needs_you": self.needs_you(statuses),
            "changes": self.changes(),
            "series": None,
        }

    def decided_moves(self) -> dict[str, dict[str, Any]]:
        """Workload id to the latest recorded decision that moved it."""
        out: dict[str, dict[str, Any]] = {}
        for row in self.ws.store.list_sign_offs(self.ws.org_id):
            for move in row["moves"]:
                out[move["workload_id"]] = {
                    "to": move["to_contender_id"],
                    "sign_off": row,
                    "verdict": move["verdict"],
                }
        return out

    def workload_status(
        self, workload: dict[str, Any], decided: dict[str, Any] | None
    ) -> dict[str, Any]:
        wid = workload["id"]
        current = self.ws.baseline_model(workload) or ""
        ranked = self.ranked(wid)
        best = self.recommended(wid)
        unsettled = next((r for r in ranked if r["verdict"] == "not_enough_evidence"), None)
        retires = self.retires_on(wid)
        days_left = (
            (dt.date.fromisoformat(retires) - dt.datetime.now(dt.UTC).date()).days
            if retires
            else None
        )
        per = self.per_contender_monthly(wid)
        if decided:
            kind, pick = "decided", decided["to"]
        elif retires and days_left is not None:  # retiring, or already retired
            kind, pick = "retiring", (best or (ranked[0] if ranked else {})).get("contender_id")
        elif best:
            kind, pick = "better_option", best["contender_id"]
        elif ranked:
            kind, pick = "right_model", None
        else:
            kind, pick = "no_results", None
        run = next((r for r in ranked if r["contender_id"] == pick), None)
        model_id = self.ws.contender_row(pick)["model_id"] if pick else None
        traffic_model = self.ws.traffic[wid]["model"]
        sign_off = decided["sign_off"] if decided else None
        return {
            "workload_id": wid,
            "kind": kind,
            "current_contender_id": current,
            "model_id": model_id,
            "model_verdict": run["verdict"] if run else (decided or {}).get("verdict"),
            "tag": None,
            "monthly_now_usd": round_usd(self.ws.monthly_cost[wid]),
            "monthly_model_usd": per.get(pick) if pick else None,
            "retires_on": retires,
            "days_left": days_left,
            "unsettled_model_id": unsettled["contender_id"] if unsettled else None,
            "unsettled_saving_usd": round_usd(
                self.ws.monthly_cost[wid] - per[unsettled["contender_id"]]
            )
            if unsettled
            else None,
            "reviews_left": None,
            "review_model_id": None,
            "assignment_id": None,
            "sign_off_id": sign_off["id"] if sign_off else None,
            "approver": sign_off["approver"] if sign_off else None,
            "decided_on": iso(sign_off["recorded_at"]) if sign_off else None,
            "traffic_still_on_current": (traffic_model == current) if decided else None,
        }

    def needs_you(self, statuses: list[dict[str, Any]]) -> list[dict[str, Any]]:
        items = []
        now = now_iso()
        for s in statuses:
            if s["kind"] == "better_option":
                items.append(
                    self._need("decision", [s["workload_id"]], s["model_id"], CHEAPEST_SAFE, now)
                )
            if s["kind"] == "decided" and s["traffic_still_on_current"]:
                items.append(
                    self._need(
                        "apply_decision", [s["workload_id"]], s["current_contender_id"],
                        s["sign_off_id"], now,
                    )
                )  # fmt: skip
        held = self.ws.store.list_runs(self.ws.org_id, states=["held"])
        if held:
            item = self._need("budget", [], None, None, now)
            item["count"] = len(held)
            items.append(item)
        if not self.ws.provider_key_present():
            items.append(self._need("add_key", [], None, None, now))
        return items

    @staticmethod
    def _need(
        kind: str, workloads: list[str], model: str | None, ref: str | None, at: str
    ) -> dict[str, Any]:
        return {
            "id": f"{kind}-{'-'.join(workloads) or 'all'}",
            "kind": kind, "workload_ids": workloads, "model_id": model, "ref": ref, "at": at,
            "due_on": None, "count": None, "total": None, "pct": None,
        }  # fmt: skip

    def changes(self) -> list[dict[str, Any]]:
        """What changed lately: tests run, decisions, workloads found and model feed news."""
        items: list[dict[str, Any]] = []
        by_model: dict[str, list[dict[str, Any]]] = {}
        for run in self.runs:
            by_model.setdefault(run["contender_id"], []).append(run)
        for contender_id, runs in by_model.items():
            items.append(
                self._change(
                    "tested", max(r["finished_at"] for r in runs), [contender_id],
                    [self.bench_workload[r["bench_id"]] for r in runs], None,
                    {"usd": round_usd(sum(r["run_cost_usd"] for r in runs))},
                )
            )  # fmt: skip
        for row in self.ws.store.list_sign_offs(self.ws.org_id):
            items.append(
                self._change(
                    "decision_recorded", iso(row["recorded_at"]) or "",
                    sorted({m["to_contender_id"] for m in row["moves"]}),
                    [m["workload_id"] for m in row["moves"]], row["id"], {},
                )
            )  # fmt: skip
        for workload in self.ws.workload_rows:
            items.append(
                self._change(
                    "workload_found", iso(workload["first_seen_at"]) or "", [],
                    [workload["id"]], workload["name"], {},
                )
            )  # fmt: skip
        for name, event in self.feed_events(ahead_days=0):
            ratio = None
            if (
                event.kind == "price_change"
                and event.price_from
                and event.price_to
                and event.price_from.input_per_m
            ):
                ratio = round(event.price_to.input_per_m / event.price_from.input_per_m, 2)
            items.append(
                self._change(
                    _FEED_CHANGE[event.kind], f"{event.date.isoformat()}T00:00:00Z", [name], [],
                    None, {"ratio": ratio} if ratio is not None else {},
                )
            )  # fmt: skip
        items.sort(key=lambda i: i["at"], reverse=True)
        return items[:20]

    @staticmethod
    def _change(
        kind: str, at: str, models: list[str], workloads: list[str], ref: str | None,
        figures: dict[str, Any],
    ) -> dict[str, Any]:  # fmt: skip
        return {
            "id": f"{kind}-{at}-{'-'.join(models + workloads)}",
            "kind": kind, "at": at, "model_ids": models, "workload_ids": workloads, "ref": ref,
            "figures": figures,
        }  # fmt: skip


def sign_off_contract(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": row["id"],
        "snapshot_id": row["snapshot_id"],
        "plan_id": row["plan_id"],
        "approver": row["approver"],
        "recorded_at": iso(row["recorded_at"]),
        "note": row["note"],
        "moves": row["moves"],
        "diff_format": row["diff_format"],
        "diff_sha256": row["diff_sha256"],
    }


def _event_sentence(model: str, event: Event) -> str:
    on = event.date.isoformat()
    if event.kind == "release":
        return f"{model} was released on {on}."
    if event.kind == "price_change":
        return f"{model} changes price on {on}."
    return f"{model} retires on {(event.retires_on or event.date).isoformat()}."
