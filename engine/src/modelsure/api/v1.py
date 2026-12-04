"""``/api/v1``: one route per method of the app's ``DataSource`` (``app/src/data/DataSource.ts``).

Names are the method names in kebab case. Reads are ``GET`` with query parameters, writes are
``POST`` with a JSON body, and every answer has the shape ``fixtures/types.ts`` gives it, exactly
as ``app/src/data/HttpDataSource.ts`` calls them. Handlers are plain functions run in a thread,
so the store's blocking calls never hold up the event loop.

(No ``from __future__ import annotations`` here: FastAPI reads the route signatures, which use
types defined inside :func:`create_v1_router`.)
"""

from collections.abc import Callable
from typing import Annotated, Any

from fastapi import APIRouter, Body, Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool

from modelsure.actions import ActionError
from modelsure.api.auth import Auth, Principal
from modelsure.api.results import Results, sign_off_contract
from modelsure.api.review import Review
from modelsure.api.setup import Setup
from modelsure.api.workspace import NotFound, Services, Workspace
from modelsure.config import ConfigError, DeploymentMode, Settings
from modelsure.contract import activity_to_contract
from modelsure.importers import ImportFailed
from modelsure.store import Store
from modelsure.worker import JobError

JSON = Annotated[dict[str, Any], Body()]
MAX_IMPORT_BYTES = 256 * 1024 * 1024


def capabilities(settings: Settings) -> dict[str, bool]:
    """What this server really does, so the app hides what it does not.

    ``members`` is off because a self-hosted install has one local admin and Cloud sign-in is
    not built yet; ``saveSettings`` is off because ``modelsure.yaml`` is edited by hand.
    """
    cloud = settings.deployment is DeploymentMode.CLOUD
    return {
        "runs": True, "labels": True, "acceptBench": True, "saveSettings": False,
        "members": False, "saveCapture": True, "saveBudget": True, "review": True,
        "signOff": True, "account": cloud, "onboarding": True, "preferences": True,
        "importFile": True,
    }  # fmt: skip


def _ids(value: str | None) -> list[str]:
    return [v for v in (value or "").split(",") if v]


def create_v1_router(settings: Settings, store: Store, auth: Auth) -> APIRouter:
    services = Services(settings, store)

    def workspace(request: Request) -> Workspace:
        principal: Principal = auth.principal(request)
        # Browsers send cross-site form posts without asking first; JSON needs permission.
        if (
            request.method == "POST"
            and not request.url.path.endswith("/import-traffic")
            and "application/json" not in request.headers.get("content-type", "")
        ):
            raise HTTPException(
                415, "Send the request body as JSON (Content-Type: application/json)."
            )
        return Workspace(services, principal, base_url=str(request.base_url))

    WS = Annotated[Workspace, Depends(workspace)]
    router = APIRouter(prefix="/api/v1", tags=["app"])

    def call(fn: Callable[[], Any]) -> Any:
        try:
            return fn()
        except NotFound as error:
            raise HTTPException(404, str(error)) from None
        except (ActionError, ConfigError, ImportFailed, JobError) as error:
            raise HTTPException(400, str(error)) from None
        except KeyError as error:
            raise HTTPException(422, f"The request is missing '{error.args[0]}'.") from None

    def get(name: str) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        return router.get(f"/{name}", response_model=None)

    def post(name: str) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        return router.post(f"/{name}", response_model=None)

    @get("capabilities")
    def get_capabilities(ws: WS) -> Any:
        return capabilities(ws.settings)

    # ---- overview, traffic, models ------------------------------------------------------

    @get("get-overview")
    def get_overview(ws: WS) -> Any:
        return call(lambda: Setup(ws).overview())

    @get("get-sources")
    def get_sources(ws: WS) -> Any:
        return call(lambda: Setup(ws).sources())

    @get("get-workloads")
    def get_workloads(ws: WS) -> Any:
        return call(ws.workloads)

    @get("get-contenders")
    def get_contenders(ws: WS) -> Any:
        return call(ws.contenders)

    @get("get-models")
    def get_models(ws: WS) -> Any:
        return call(lambda: Setup(ws).models())

    @post("import-traffic")
    async def import_traffic(request: Request, ws: WS, name: str = "upload.jsonl") -> Any:
        content = bytearray()
        async for chunk in request.stream():
            content.extend(chunk)
            if len(content) > MAX_IMPORT_BYTES:
                raise HTTPException(
                    413,
                    "That file is larger than 256 MB. Import it with 'modelsure import' instead.",
                )
        return await run_in_threadpool(call, lambda: Setup(ws).import_traffic(name, bytes(content)))

    @post("create-ingest-key")
    def create_ingest_key(ws: WS, _: JSON) -> Any:
        return call(lambda: Setup(ws).create_ingest_key())

    # ---- results ------------------------------------------------------------------------

    @get("get-snapshot")
    def get_snapshot(ws: WS, id: str | None = None) -> Any:
        return call(lambda: Results(ws).snapshot(id))

    @get("get-dashboard")
    def get_dashboard(ws: WS) -> Any:
        return call(lambda: Results(ws).dashboard())

    @post("export-diff")
    def export_diff(ws: WS, i: JSON) -> Any:
        return call(lambda: Results(ws).export_diff(i["planId"], i.get("format", "litellm")))

    @get("list-sign-offs")
    def list_sign_offs(ws: WS) -> Any:
        return [sign_off_contract(r) for r in reversed(ws.store.list_sign_offs(ws.org_id))]

    @post("record-sign-off")
    def record_sign_off(ws: WS, i: JSON) -> Any:
        return call(
            lambda: Results(ws).record_sign_off(
                i["snapshotId"],
                i["planId"],
                str(i.get("note", "")),
                i.get("format", "litellm"),
                approver=i.get("approver"),
            )
        )

    @get("get-watches")
    def get_watches(ws: WS) -> Any:
        return []

    @get("get-watch-events")
    def get_watch_events(ws: WS) -> Any:
        return call(lambda: Results(ws).watch_events())

    @get("get-notifications")
    def get_notifications(ws: WS) -> Any:
        return []

    @get("get-activity")
    def get_activity(ws: WS) -> Any:
        return [activity_to_contract(r) for r in ws.store.list_audit(ws.org_id)]

    # ---- benchmarks and cases -----------------------------------------------------------

    @get("get-bench")
    def get_bench(ws: WS, benchId: str) -> Any:
        return call(lambda: Review(ws).bench(benchId))

    @get("list-benches")
    def list_benches(ws: WS, workloadId: str) -> Any:
        return call(lambda: Review(ws).list_benches(workloadId))

    @get("get-bench-diff")
    def get_bench_diff(ws: WS, fromId: str, toId: str) -> Any:
        return None

    @post("accept-bench")
    def accept_bench(ws: WS, i: JSON) -> Any:
        call(lambda: Review(ws).accept_bench(i["workloadId"], i["benchId"]))

    @get("list-cases")
    def list_cases(ws: WS, benchId: str, contenderId: str, filter: str = "all") -> Any:
        return call(lambda: Review(ws).list_cases(benchId, contenderId, filter))

    @get("get-case")
    def get_case(ws: WS, caseId: str) -> Any:
        return call(lambda: Review(ws).case(caseId))

    # ---- review -------------------------------------------------------------------------

    @get("get-label-state")
    def get_label_state(ws: WS, benchId: str, contenderId: str) -> Any:
        return call(lambda: Review(ws).label_state(benchId, contenderId))

    @post("submit-label")
    def submit_label(ws: WS, i: JSON) -> Any:
        return call(lambda: Review(ws).submit_label(i))

    @post("undo-label")
    def undo_label(ws: WS, i: JSON) -> Any:
        return call(lambda: Review(ws).undo_label(i["benchId"], i["contenderId"]))

    @get("get-rubric")
    def get_rubric(ws: WS, workloadId: str) -> Any:
        return call(lambda: Review(ws).rubric(workloadId))

    @post("save-rubric")
    def save_rubric(ws: WS, i: JSON) -> Any:
        return call(lambda: Review(ws).save_rubric(i))

    @get("list-assignments")
    def list_assignments(ws: WS, reviewer: str | None = None) -> Any:
        return call(lambda: Review(ws).assignments(reviewer))

    @post("assign")
    def assign(ws: WS, i: JSON) -> Any:
        return call(lambda: Review(ws).assign(i))

    @get("get-agreement")
    def get_agreement(ws: WS, benchId: str) -> Any:
        return call(lambda: Review(ws).agreement(benchId))

    @get("list-curation")
    def list_curation(ws: WS, benchId: str) -> Any:
        return call(lambda: Review(ws).curation(benchId))

    @post("curate")
    def curate(ws: WS, i: JSON) -> Any:
        return call(lambda: Review(ws).curate(i))

    # ---- session, members, account ------------------------------------------------------

    @get("get-session")
    def get_session(ws: WS) -> Any:
        return call(lambda: Setup(ws).session())

    @get("get-members")
    def get_members(ws: WS) -> Any:
        return call(lambda: [Setup(ws).member()])

    @post("invite")
    def invite(ws: WS, _: JSON) -> Any:
        raise HTTPException(
            400,
            "Inviting people needs sign-in, which this server does not have: everyone who can "
            "open it already uses it as the admin.",
        )

    @get("get-account")
    def get_account(ws: WS) -> Any:
        return call(lambda: Setup(ws).account())

    @post("create-org")
    def create_org(ws: WS, _: JSON) -> Any:
        raise HTTPException(
            400, "Organisations are part of ModelSure Cloud. A self-hosted install has one."
        )

    @post("switch-org")
    def switch_org(ws: WS, _: JSON) -> Any:
        raise HTTPException(
            400, "Organisations are part of ModelSure Cloud. A self-hosted install has one."
        )

    @post("request-sign-in")
    def request_sign_in(ws: WS, _: JSON) -> Any:
        raise HTTPException(
            400, "Sign-in is part of ModelSure Cloud. A self-hosted install needs none."
        )

    @get("get-preferences")
    def get_preferences(ws: WS) -> Any:
        return call(lambda: Setup(ws).preferences())

    @post("save-preferences")
    def save_preferences(ws: WS, i: JSON) -> Any:
        return call(lambda: Setup(ws).save_preferences(i))

    # ---- capture, budget, estimates -----------------------------------------------------

    @get("get-capture")
    def get_capture(ws: WS) -> Any:
        return call(lambda: Setup(ws).capture())

    @post("save-capture")
    def save_capture(ws: WS, i: JSON) -> Any:
        return call(lambda: Setup(ws).save_capture(i))

    @get("get-budget")
    def get_budget(ws: WS) -> Any:
        return call(lambda: Setup(ws).budget())

    @post("save-budget")
    def save_budget(ws: WS, i: JSON) -> Any:
        return call(lambda: Setup(ws).save_budget(i))

    @get("estimate-run")
    def estimate_run(ws: WS, benchIds: str = "", contenderIds: str = "") -> Any:
        return call(lambda: Setup(ws).estimate(_ids(benchIds), _ids(contenderIds)))

    @get("get-live")
    def get_live(ws: WS) -> Any:
        """Live figures (today's traffic against each benchmark) are not measured yet."""
        return None

    # ---- comparing models ---------------------------------------------------------------

    @post("add-contender")
    def add_contender(ws: WS, i: JSON) -> Any:
        return call(lambda: Setup(ws).add_contender(i))

    @post("discover-workloads")
    def discover_workloads(ws: WS, _: JSON) -> Any:
        return call(lambda: Setup(ws).discover())

    @post("build-bench")
    def build_bench(ws: WS, i: JSON) -> Any:
        return call(lambda: Setup(ws).build_bench(i["workloadId"], i.get("cases")))

    @get("get-job")
    def get_job(ws: WS, jobId: str) -> Any:
        return call(lambda: Setup(ws).job(jobId))

    @post("start-run")
    def start_run(ws: WS, i: JSON) -> Any:
        return call(
            lambda: Setup(ws).start_runs(
                list(i.get("benchIds") or []), list(i.get("contenderIds") or []),
                bool(i.get("allowOverBudget")),
            )
        )  # fmt: skip

    @get("list-runs")
    def list_runs(ws: WS, ids: str | None = None) -> Any:
        return call(lambda: Setup(ws).runs(_ids(ids) if ids is not None else None))

    # ---- first-run setup ----------------------------------------------------------------

    @get("get-onboarding")
    def get_onboarding(ws: WS) -> Any:
        return call(lambda: Setup(ws).onboarding())

    @post("save-onboarding")
    def save_onboarding(ws: WS, i: JSON) -> Any:
        return call(lambda: Setup(ws).save_onboarding(i))

    @get("suggest-models")
    def suggest_models(ws: WS, workloadIds: str = "") -> Any:
        return call(lambda: Setup(ws).suggest_models(_ids(workloadIds)))

    return router
