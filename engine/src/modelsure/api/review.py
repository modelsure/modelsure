"""Cases and human review: case text with each model's answer, labels, rubrics, assignments and
benchmark curation.

Labels are stored and shown, and the judge's agreement with them is reported. The baseline engine
does not use them to adjust its answer yet (every result is "judge only"), and curation notes are
kept for the next benchmark version without changing the current one.
"""

from __future__ import annotations

from typing import Any

from modelsure.actions import ActionError
from modelsure.api.workspace import NotFound, Workspace, finite, now_iso, require
from modelsure.contract import bench_to_contract, case_to_contract, label_to_contract
from modelsure.eval.types import BenchCase, Output

CASE_FILTERS = ("all", "worse", "disagreements", "failed_checks")
_WORST_FIRST = {"check_fail": 0, "rule_fail": 1, "worse": 2, "tie": 3, "better": 4, "agree": 5}
_HUMAN = ("contender", "baseline", "tie", "skip")
EXAMPLE_PREFIX = "example:"


def _keep(outcome: str, case_filter: str) -> bool:
    if case_filter == "worse":
        return outcome in ("worse", "check_fail", "rule_fail")
    if case_filter == "disagreements":
        return outcome != "agree"
    if case_filter == "failed_checks":
        return outcome in ("check_fail", "rule_fail")
    return True


class Review:
    def __init__(self, ws: Workspace) -> None:
        self.ws = ws
        self.store = ws.store

    # ---- benchmarks --------------------------------------------------------------------

    def labels(self, bench_id: str) -> list[dict[str, Any]]:
        return [
            lb for lb in self.store.list_labels(self.ws.org_id, bench_id) if lb["human"] != "skip"
        ]

    def bench(self, bench_id: str) -> dict[str, Any]:
        row = self.ws.bench_row(bench_id)
        data = bench_to_contract(row, self.ws.benchmark(row), self.labels(bench_id))
        info = self.ws.services.catalogue.lookup(data["baseline_contender_id"])
        tokens = data["baseline_tokens"]
        if row["case_count"]:
            data["baseline_cost_per_case_usd"] = round(
                info.cost(tokens["input_total"], tokens["output_total"]) / row["case_count"], 6
            )
        return data

    def list_benches(self, workload_id: str) -> list[dict[str, Any]]:
        self.ws.workload(workload_id)
        rows = self.store.list_benchmarks(self.ws.org_id, workload_id)
        return [self.bench(r["id"]) for r in sorted(rows, key=lambda r: -r["version"])]

    def accept_bench(self, workload_id: str, bench_id: str) -> None:
        row = self.ws.bench_row(bench_id)
        if row["workload_id"] != workload_id:
            raise ActionError(f"Benchmark {bench_id} does not belong to {workload_id}.")
        self.store.update_workload(self.ws.org_id, workload_id, current_bench_id=bench_id)
        self.ws.audit(
            "bench.refreshed",
            f"{workload_id} now uses benchmark {bench_id}.",
            [bench_id, workload_id],
        )

    # ---- cases -------------------------------------------------------------------------

    def _results(self, bench_id: str, contender_ids: list[str] | None = None) -> dict[str, Any]:
        """Contender id to ``(case id → case_results row, outputs by case id)`` of its last run."""
        out = {}
        runs = self.store.list_runs(self.ws.org_id, bench_id=bench_id, states=["done"])
        latest = {r["contender_id"]: r for r in runs}
        for contender_id, run in latest.items():
            if contender_ids is not None and contender_id not in contender_ids:
                continue
            rows = {row["case_id"]: row for row in self.store.case_results(run["id"])}
            out[contender_id] = (rows, self.store.run_outputs(run) or {})
        return out

    def _human_labels(self, bench_id: str) -> dict[str, dict[str, Any]]:
        return {lb["case_id"]: label_to_contract(lb) for lb in self.labels(bench_id)}

    def _case(
        self, case: BenchCase, bench_id: str, results: dict[str, Any], labels: dict[str, Any]
    ) -> dict[str, Any]:
        per = {
            cid: (rows[case.id], outputs.get(case.id))
            for cid, (rows, outputs) in results.items()
            if case.id in rows
        }
        data = case_to_contract(case, bench_id, per)
        data["human_label"] = labels.get(case.id)
        return data

    def list_cases(
        self, bench_id: str, contender_id: str, case_filter: str
    ) -> list[dict[str, Any]]:
        """Cases where the model was tested, worst first, then in benchmark order."""
        require(
            case_filter in CASE_FILTERS,
            f"Unknown filter '{case_filter}'. Use one of: {', '.join(CASE_FILTERS)}.",
        )
        bench = self.ws.benchmark(self.ws.bench_row(bench_id))
        results = self._results(bench_id, [contender_id])
        if contender_id not in results:
            return []
        rows = results[contender_id][0]
        labels = self._human_labels(bench_id)
        cases = [
            self._case(c, bench_id, results, labels)
            for c in bench.cases
            if c.id in rows and _keep(rows[c.id]["outcome"], case_filter)
        ]
        return sorted(
            cases,
            key=lambda c: (
                _WORST_FIRST.get(c["contenders"][contender_id]["outcome"], 9),
                c["index"],
            ),
        )

    def case(self, case_id: str) -> dict[str, Any]:
        if case_id.startswith(EXAMPLE_PREFIX):
            return self.example(case_id.removeprefix(EXAMPLE_PREFIX))
        bench_id = case_id.rsplit(":", 1)[0]
        bench = self.ws.benchmark(self.ws.bench_row(bench_id))
        for case in bench.cases:
            if case.id == case_id:
                return self._case(
                    case, bench_id, self._results(bench_id), self._human_labels(bench_id)
                )
        raise NotFound(f"Case {case_id} not found. Open a case from the list.")

    def example(self, workload_id: str) -> dict[str, Any]:
        """One stored request of a workload shown as a case, before any benchmark exists."""
        self.ws.workload(workload_id)
        stored = self.store.bodied_requests(self.ws.org_id, workload_id, limit=1)
        if not stored:
            raise NotFound(
                f"No request of {workload_id} was kept in full yet, so there is no example to show."
            )
        row = stored[0]
        body = self.store.request_body(row)
        response = body.get("response") or {}
        case = BenchCase(
            id=f"{EXAMPLE_PREFIX}{workload_id}", index=0, stratum="example",
            messages=[m for m in body.get("messages") or [] if m.get("role") != "system"],
            tools=body.get("tools"), params={},
            baseline=Output(
                content=response.get("content") or "",
                input_tokens=row["input_tokens"], output_tokens=row["output_tokens"],
                reasoning_tokens=row["reasoning_tokens"],
            ),
            source_request_id=row["id"], input_hash=row["input_hash"] or "",
        )  # fmt: skip
        data = case_to_contract(case, "", {})
        data["messages"] = [
            {
                **m,
                "content": m["content"]
                if isinstance(m.get("content"), str)
                else str(m.get("content") or ""),
            }
            for m in data["messages"]
            if m["role"] in ("user", "assistant", "tool")
        ]
        return data

    # ---- labels ------------------------------------------------------------------------

    def label_state(self, bench_id: str, contender_id: str) -> dict[str, Any]:
        """Progress towards the label target, and the latest result for this model."""
        bench = self.ws.bench_row(bench_id)
        stored = self.store.list_labels(self.ws.org_id, bench_id)
        done = sum(1 for lb in stored if lb["human"] != "skip")
        skipped = sum(1 for lb in stored if lb["human"] == "skip")
        judged = 0
        for rows, _ in self._results(bench_id).values():
            judged += sum(1 for row in rows.values() if row["judge"])
        wanted = 50 if (bench["summary"] or {}).get("critical") else 30
        run = self.ws.latest_run(bench_id, contender_id)
        result = (run or {}).get("result") or {}
        return {
            "benchId": bench_id,
            "contenderId": contender_id,
            "done": done,
            "target": max(0, min(wanted, judged - skipped)),
            "ci_low": result.get("ci_low", 0.0),
            "ci_high": result.get("ci_high", 0.0),
            "quality_diff_pts": result.get("quality_diff_pts", 0.0),
            "verdict": result.get("verdict", "not_enough_evidence"),
        }

    def submit_label(self, i: dict[str, Any]) -> dict[str, Any]:
        bench_id, contender_id, case_id = i["benchId"], i["contenderId"], i["caseId"]
        human = i["human"]
        require(human in _HUMAN, "Pick the better answer, a tie, or skip.")
        results = self._results(bench_id, [contender_id])
        row = results.get(contender_id, ({}, {}))[0].get(case_id)
        if row is None:
            raise NotFound(
                f"{contender_id} has no answer for case {case_id}. Run it on this benchmark first."
            )
        judge = (row["judge"] or {}).get("winner", "tie")
        self.store.add_label(
            self.ws.org_id,
            {
                "benchmark_id": bench_id, "case_id": case_id, "contender_id": contender_id,
                "human": human, "judge": judge, "reviewer": self.ws.principal.handle,
                "criteria": list(i.get("criteria") or []),
            },
        )  # fmt: skip
        if human != "skip":
            self.ws.audit("labels.added", f"Label added on {case_id}.", [bench_id, case_id])
        return self.label_state(bench_id, contender_id)

    def undo_label(self, bench_id: str, contender_id: str) -> dict[str, Any]:
        mine = [
            lb
            for lb in self.store.list_labels(self.ws.org_id, bench_id)
            if lb["reviewer"] == self.ws.principal.handle
        ]
        if mine:
            self.store.delete_label(self.ws.org_id, mine[-1]["id"])
        return self.label_state(bench_id, contender_id)

    def agreement(self, bench_id: str) -> None:
        """Two reviewers on the same case are not collected yet, so there is nothing to compare."""
        self.ws.bench_row(bench_id)

    # ---- rubrics, assignments, curation (kept as organisation settings) ----------------

    def rubric(self, workload_id: str) -> dict[str, Any] | None:
        self.ws.workload(workload_id)
        found: dict[str, Any] | None = self.ws.setting(f"rubric:{workload_id}")
        return found

    def save_rubric(self, r: dict[str, Any]) -> dict[str, Any]:
        workload_id = r["workload_id"]
        self.ws.workload(workload_id)
        share = r.get("double_review_share")
        require(
            finite(share) and 0 <= share <= 1, "Enter a double-review share between 0 and 100%."
        )
        previous = self.rubric(workload_id)
        rubric = {
            "workload_id": workload_id,
            "version": (previous or {}).get("version", 0) + 1,
            "updated_at": now_iso(),
            "updated_by": self.ws.principal.handle,
            "guidance": str(r.get("guidance") or ""),
            "criteria": [
                {
                    "id": str(c["id"]),
                    "question": str(c["question"]),
                    "from_check_id": c.get("from_check_id"),
                }
                for c in r.get("criteria") or []
            ],
            "double_review_share": share,
        }
        self.store.put_setting(self.ws.org_id, f"rubric:{workload_id}", rubric)
        self.ws.audit(
            "rubric.updated",
            f"Rubric for {workload_id} saved as v{rubric['version']}",
            [workload_id],
        )
        return rubric

    def assignments(self, reviewer: str | None = None) -> list[dict[str, Any]]:
        stored: list[dict[str, Any]] = self.ws.setting("review_assignments", [])
        out = []
        for a in stored:
            if reviewer and a["reviewer"] != reviewer:
                continue
            labelled = {
                lb["case_id"]
                for lb in self.labels(a["bench_id"])
                if lb["reviewer"] == a["reviewer"] and lb["case_id"] in a["case_ids"]
            }
            done = len(labelled)
            out.append(
                {**a, "done": done, "status": "done" if done >= len(a["case_ids"]) else "open"}
            )
        return out

    def assign(self, i: dict[str, Any]) -> dict[str, Any]:
        bench_id, contender_id, reviewer = i["benchId"], i["contenderId"], i["reviewer"]
        row = self.ws.bench_row(bench_id)
        self.ws.contender_row(contender_id)
        require(
            reviewer == self.ws.principal.handle, f"{reviewer} is not a member. Invite them first."
        )
        cases = i.get("cases")
        require(
            isinstance(cases, int) and 1 <= cases <= row["case_count"],
            f"Enter a number of cases between 1 and {row['case_count']}.",
        )
        rows = self._results(bench_id, [contender_id]).get(contender_id, ({}, {}))[0]
        judged = sorted(rows.values(), key=lambda r: (r["judge"] is None, r["idx"]))
        case_ids = [r["case_id"] for r in judged][:cases]
        stored: list[dict[str, Any]] = self.ws.setting("review_assignments", [])
        assignment = {
            "id": f"asg-{bench_id}-{len(stored) + 1}", "bench_id": bench_id,
            "contender_id": contender_id, "reviewer": reviewer, "case_ids": case_ids, "done": 0,
            "double_reviewed": 0, "assigned_by": self.ws.principal.handle,
            "assigned_at": now_iso(), "due_on": i.get("dueOn"),
            "status": "open",
        }  # fmt: skip
        self.store.put_setting(self.ws.org_id, "review_assignments", [*stored, assignment])
        self.ws.audit(
            "review.assigned",
            f"{len(case_ids)} cases of {bench_id} assigned to {reviewer}",
            [bench_id, reviewer],
        )
        return assignment

    def curation(self, bench_id: str) -> list[dict[str, Any]]:
        stored: list[dict[str, Any]] = self.ws.setting("curation", [])
        return [c for c in stored if c["bench_id"] == bench_id]

    def curate(self, i: dict[str, Any]) -> dict[str, Any]:
        row = self.ws.bench_row(i["bench_id"])
        require(
            i.get("action") in ("approve", "remove", "baseline_wrong"),
            "Choose approve, remove or baseline wrong.",
        )
        note = str(i.get("note") or "").strip()
        require(bool(note), "Write a note: what is wrong with this case, in one sentence.")
        stored: list[dict[str, Any]] = self.ws.setting("curation", [])
        action = {
            "id": f"cur-{row['id']}-{len(stored) + 1}", "bench_id": row["id"],
            "case_id": i["case_id"],
            "action": i["action"], "note": note, "by": self.ws.principal.handle, "at": now_iso(),
            "applies_to_version": row["version"] + 1,
        }  # fmt: skip
        self.store.put_setting(self.ws.org_id, "curation", [*stored, action])
        self.ws.audit(
            "case.curated",
            f"{i['case_id']}: {i['action'].replace('_', ' ')}",
            [row["id"], i["case_id"]],
        )
        return action
