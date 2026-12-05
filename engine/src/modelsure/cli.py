"""The ``modelsure`` command.

Commands that need work done (building a benchmark, running a comparison) queue a job and run it
in this process, with this command's settings, so the terminal waits for the answer. The job is
marked as this process's own: a server sharing the same data folder never picks it up.
"""

from __future__ import annotations

import asyncio
import importlib
import json
import os
import socket
import sys
import uuid
from collections.abc import Callable, Iterator
from functools import wraps
from pathlib import Path
from typing import Any, TypeVar

import click

from modelsure import __version__
from modelsure.config import ConfigError, Mode, Settings, load_settings
from modelsure.report import plural

F = TypeVar("F", bound=Callable[..., Any])


class Context:
    """Settings and store, opened on first use so ``--help`` and ``version`` stay instant."""

    def __init__(self, config: Path | None, data_dir: Path | None) -> None:
        self._config = config
        self._data_dir = data_dir
        self._settings: Settings | None = None
        self._store: Any = None
        self._catalogue: Any = None
        #: Jobs this command queues belong to it alone (see the module docstring).
        self.owner = f"cli:{socket.gethostname()}:{os.getpid()}:{uuid.uuid4().hex[:8]}"

    @property
    def settings(self) -> Settings:
        if self._settings is None:
            settings = load_settings(self._config)
            if self._data_dir is not None:
                settings = settings.model_copy(update={"data_dir": self._data_dir.expanduser()})
            self._settings = settings
        return self._settings

    @property
    def store(self) -> Any:
        if self._store is None:
            from modelsure.store import Store

            self._store = Store.open(self.settings)
        return self._store

    @property
    def catalogue(self) -> Any:
        if self._catalogue is None:
            from modelsure.providers import PriceCatalogue

            self._catalogue = PriceCatalogue.for_settings(self.settings)
        return self._catalogue

    @property
    def org(self) -> str:
        from modelsure.store import DEFAULT_ORG

        return DEFAULT_ORG

    def drain(self) -> None:
        """Run this command's queued jobs here until none are left."""
        from modelsure.worker import Worker

        worker = Worker(self.store, self.settings, catalogue=self.catalogue, owner=self.owner)
        asyncio.run(worker.run_until_idle())

    def job(self, job_id: str) -> dict[str, Any]:
        """A job as stored, after :meth:`drain`."""
        from modelsure.worker import JobQueue

        return JobQueue(self.store).get(job_id) or {}

    def close(self) -> None:
        if self._store is not None:
            self._store.close()


def friendly(func: F) -> F:
    """Turn expected failures into one clear line instead of a stack trace."""

    @wraps(func)
    def wrapper(*args: Any, **kwargs: Any) -> Any:
        from modelsure.actions import ActionError
        from modelsure.importers import ImportFailed
        from modelsure.worker import JobError

        try:
            return func(*args, **kwargs)
        except (ConfigError, ActionError, ImportFailed, JobError) as error:
            raise click.ClickException(str(error)) from None

    return wrapper  # type: ignore[return-value]


pass_ctx = click.make_pass_decorator(Context)


@click.group(context_settings={"help_option_names": ["-h", "--help"], "max_content_width": 100})
@click.option(
    "--config",
    type=click.Path(path_type=Path, dir_okay=False),
    help="Settings file (default: ./modelsure.yaml if present).",
)
@click.option(
    "--data-dir",
    type=click.Path(path_type=Path, file_okay=False),
    help="Where ModelSure keeps its data (default: ~/.modelsure).",
)
@click.version_option(__version__, "-V", "--version", prog_name="modelsure")
@click.pass_context
def main(ctx: click.Context, config: Path | None, data_dir: Path | None) -> None:
    """Find out whether a cheaper or newer model is safe to switch to, on your own traffic."""
    ctx.obj = Context(config, data_dir)
    ctx.call_on_close(ctx.obj.close)


@main.command()
def version() -> None:
    """Show the installed version."""
    click.echo(f"modelsure {__version__}")


# ---- servers ---------------------------------------------------------------------------


def _uvicorn_run(app: Any, settings: Settings, host: str, port: int) -> None:
    """Serve ``app`` until SIGINT or SIGTERM, letting in-flight requests finish first."""
    import contextlib

    import uvicorn

    class Server(uvicorn.Server):
        @contextlib.contextmanager
        def capture_signals(self) -> Iterator[None]:
            with super().capture_signals():
                yield
                # Shutdown finished cleanly: exit 0 rather than re-raising the signal, so
                # container platforms record a normal stop.
                getattr(self, "_captured_signals", []).clear()

    config = uvicorn.Config(
        app,
        host=host,
        port=port,
        log_level="warning",
        proxy_headers=True,
        timeout_graceful_shutdown=max(1, int(settings.worker.shutdown_grace_s)),
    )
    Server(config).run()


def _display_url(host: str, port: int) -> str:
    """The address to open in a browser for a server bound to ``host``."""
    if host in ("127.0.0.1", "::1", "0.0.0.0", "::", ""):
        host = "localhost"
    elif ":" in host:
        host = f"[{host}]"
    return f"http://{host}:{port}"


def _run_ingest(obj: Context, host: str | None, port: int | None) -> None:
    from modelsure.ingest import create_ingest_app

    settings = obj.settings
    bind_host = host or settings.server.host
    bind_port = port or settings.server.ingest_port
    click.echo(f"Receiving traffic on http://{bind_host}:{bind_port}/ingest/v1")
    _uvicorn_run(create_ingest_app(settings, obj.store), settings, bind_host, bind_port)


def _run_worker(obj: Context) -> None:
    from modelsure.worker import run_worker

    click.echo("Worker started. Press Ctrl-C to stop; running jobs finish first.")
    run_worker(obj.settings, obj.store)


@main.command()
@click.option("--host", help="Address to listen on (default 127.0.0.1).")
@click.option("--port", type=int, help="Port for the app and API (default 4000).")
@click.option("--no-worker", is_flag=True, help="Do not run jobs in this process.")
@pass_ctx
@friendly
def serve(obj: Context, host: str | None, port: int | None, no_worker: bool) -> None:
    """Run the app, API and ingest together, with a worker beside them.

    MODELSURE_MODE picks the role in a split deployment: 'all' (the default) runs everything,
    'api' runs the app and API without a worker, 'ingest' only receives traffic and 'worker'
    only runs jobs.
    """
    settings = obj.settings
    if settings.mode is Mode.INGEST:
        _run_ingest(obj, host, port)
        return
    if settings.mode is Mode.WORKER:
        _run_worker(obj)
        return
    try:
        module = importlib.import_module("modelsure.api.app")
    except ModuleNotFoundError as error:
        if not error.name or not error.name.startswith("modelsure.api"):
            raise
        raise click.ClickException(
            "The app server is not included in this build. Use 'modelsure ingest' to receive "
            "traffic and 'modelsure worker' to run jobs."
        ) from None

    from modelsure.worker import start_in_background

    app = module.create_app(settings, obj.store)
    with_worker = not no_worker and settings.mode is Mode.ALL
    bind_host = host or settings.server.host
    bind_port = port or settings.server.port
    click.echo(f"ModelSure on {_display_url(bind_host, bind_port)}  (press Ctrl-C to stop)")
    ingest = None
    if settings.mode is Mode.ALL and settings.server.ingest_port != bind_port:
        ingest = _start_ingest_listener(obj, bind_host, settings.server.ingest_port, bind_port)
    handle = start_in_background(settings, obj.store) if with_worker else None
    try:
        _uvicorn_run(app, settings, bind_host, bind_port)
    finally:
        if ingest is not None:
            ingest.stop()
        if handle:
            handle.stop(settings.worker.shutdown_grace_s)


class _Listener:
    """A uvicorn server on a background thread (no signal handlers: the main server owns them)."""

    def __init__(self, server: Any) -> None:
        import threading

        self.server = server
        self.thread = threading.Thread(target=server.run, name="modelsure-ingest", daemon=True)
        self.thread.start()

    def stop(self) -> None:
        self.server.should_exit = True
        self.thread.join(5)


def _start_ingest_listener(obj: Context, host: str, port: int, app_port: int) -> _Listener | None:
    """Also receive traffic on ``server.ingest_port`` (4318, the OpenTelemetry port), so
    collectors and SDKs pointed at it work against a single ``modelsure serve``.
    """
    import uvicorn

    from modelsure.ingest import create_ingest_app

    probe = socket.socket(socket.AF_INET6 if ":" in host else socket.AF_INET)
    try:
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        probe.bind((host, port))
    except OSError:
        click.echo(
            f"Port {port} is in use, so traffic is received only at "
            f"{_display_url(host, app_port)}/ingest/v1. Set MODELSURE_SERVER__INGEST_PORT to use "
            "another port.",
            err=True,
        )
        return None
    finally:
        probe.close()
    config = uvicorn.Config(
        create_ingest_app(obj.settings, obj.store),
        host=host,
        port=port,
        log_level="warning",
        proxy_headers=True,
        timeout_graceful_shutdown=max(1, int(obj.settings.worker.shutdown_grace_s)),
    )
    click.echo(f"Receiving traffic on http://{host}:{port}/ingest/v1 as well")
    return _Listener(uvicorn.Server(config))


@main.command()
@click.option("--host", help="Address to listen on (default 127.0.0.1).")
@click.option("--port", type=int, help="Port to listen on (default 4318).")
@pass_ctx
@friendly
def ingest(obj: Context, host: str | None, port: int | None) -> None:
    """Receive traffic only: /ingest/v1/requests, /traces, /litellm and /ping."""
    _run_ingest(obj, host, port)


@main.command()
@pass_ctx
@friendly
def worker(obj: Context) -> None:
    """Run queued jobs until stopped (Ctrl-C finishes the current jobs first)."""
    _run_worker(obj)


# ---- database --------------------------------------------------------------------------


@main.group()
def db() -> None:
    """Look after the database schema."""


@db.command("upgrade")
@pass_ctx
@friendly
def db_upgrade(obj: Context) -> None:
    """Bring the database schema up to date. Safe to run again, or from several places at once."""
    from modelsure.store.migrations import upgrade
    from modelsure.store.repo import create_db_engine

    settings = obj.settings
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    engine = create_db_engine(settings.resolved_database_url)
    try:
        version = upgrade(engine)
    finally:
        engine.dispose()
    click.echo(f"Database schema is up to date (version {version}).")


# ---- traffic ---------------------------------------------------------------------------


@main.command("import")
@click.argument("source", metavar="FILE|FOLDER|GLOB|s3://…|gs://…")
@click.option(
    "--format",
    "format_name",
    default="auto",
    show_default=True,
    help=(
        "native, openai, litellm, litellm-spend-logs, bedrock, azure-apim (beta), vertex (beta), "
        "langfuse (beta) or langsmith (beta). 'auto' looks at the first item."
    ),
)
@click.option("--workload", help="Put every request in this workload.")
@pass_ctx
@friendly
def import_(obj: Context, source: str, format_name: str, workload: str | None) -> None:
    """Import past requests from files: JSON Lines, JSON or CSV, gzipped or not.

    SOURCE is a file, a folder (read recursively), a glob such as 'logs/*.jsonl.gz', or a
    bucket prefix such as s3://my-bucket/litellm/ or gs://my-bucket/vertex-logs/. Importing the
    same source again skips what is already there.
    """
    from modelsure.actions import request_discovery
    from modelsure.importers import get_importer, import_file, nothing_kept_reason
    from modelsure.ingest import IngestService

    service = IngestService(obj.store, obj.settings)
    result = import_file(service, obj.org, source, format_name=format_name, workload=workload)
    name = Path(source.rstrip("/")).name or source
    obj.store.audit(
        obj.org,
        "source.imported",
        f"Imported {plural(result.accepted, 'request')} from {name} on the command line.",
        actor="cli",
        refs=sorted(result.workloads),
    )
    request_discovery(obj.store, obj.org, owner=obj.owner)
    obj.drain()
    click.echo(
        f"Imported {plural(result.accepted, 'request')} from {name} "
        f"({result.bodies_kept:,} kept in full, {plural(len(result.workloads), 'workload')})."
    )
    if result.source_format and get_importer(result.source_format).beta:
        click.echo(
            f"The {result.source_format} format is in beta: it follows the vendor's documented "
            "shape. If anything looks wrong, open an issue with a redacted line of your file."
        )
    for why, count in sorted(result.skipped.items()):
        click.echo(f"Skipped {count:,}: {why}.")
    if result.secrets_masked:
        click.echo(
            "Masked "
            + plural(
                result.secrets_masked, "secret or personal detail", "secrets and personal details"
            )
            + " before saving."
        )
    if result.non_text_workloads:
        click.echo(
            f"{plural(len(result.non_text_workloads), 'workload')} make or take images, audio or "
            "video; "
            "ModelSure tests text only, so they will not be tested."
        )
    if result.rejected:
        click.echo(
            f"Could not read {plural(len(result.rejected), 'item')}. First: {result.rejected[0]}",
            err=True,
        )
    untestable = nothing_kept_reason(result)
    if untestable:
        raise click.ClickException(untestable)


@main.command()
@pass_ctx
@friendly
def workloads(obj: Context) -> None:
    """List the workloads found in your traffic."""
    from modelsure.report import table

    rows = obj.store.list_workloads(obj.org)
    if not rows:
        click.echo("No workloads yet. Send traffic, or import a file with 'modelsure import'.")
        return
    lines = []
    for row in rows:
        traffic = obj.store.workload_traffic(obj.org, row["id"])
        lines.append(
            [
                row["id"],
                row["baseline_model"] or "–",
                row["task_type"],
                traffic["requests"],
                traffic["bodies"],
                row["current_bench_id"] or "–",
            ]
        )
    click.echo(
        table(
            ["Workload", "Current model", "Kind", "Requests", "Kept in full", "Benchmark"],
            lines,
            right=(3, 4),
        )
    )


# ---- benchmarks ------------------------------------------------------------------------


@main.group()
def bench() -> None:
    """Build and list frozen benchmarks."""


@bench.command("build")
@click.argument("workload")
@click.option("--cases", type=int, help="How many cases to freeze (default 250).")
@pass_ctx
@friendly
def bench_build(obj: Context, workload: str, cases: int | None) -> None:
    """Freeze a new benchmark version from a workload's stored requests."""
    from modelsure.actions import request_benchmark

    job_id = request_benchmark(obj.store, obj.org, workload, cases, owner=obj.owner)
    obj.drain()
    job = obj.job(job_id)
    if job.get("state") != "done":
        raise click.ClickException(job.get("error") or "The benchmark could not be built.")
    result = job["result"]
    click.echo(f"Built {result['bench_id']} with {plural(result['cases'], 'case')}.")


@bench.command("list")
@click.option("--workload", help="Only this workload.")
@pass_ctx
@friendly
def bench_list(obj: Context, workload: str | None) -> None:
    """List benchmark versions."""
    from modelsure.report import table

    rows = obj.store.list_benchmarks(obj.org, workload)
    if not rows:
        click.echo("No benchmarks yet. Build one with 'modelsure bench build <workload>'.")
        return
    click.echo(
        table(
            ["Benchmark", "Workload", "Cases", "Margin", "Built", "Lock hash"],
            [
                [
                    r["id"],
                    r["workload_id"],
                    r["case_count"],
                    f"{r['summary'].get('margin_pts', 0):g} points",
                    r["created_at"].strftime("%Y-%m-%d %H:%M"),
                    r["lock_hash"][:12],
                ]
                for r in rows
            ],
            right=(2,),
        )
    )


# ---- runs and results ------------------------------------------------------------------


@main.command()
@click.argument("workload")
@click.option(
    "--model", "model_id", required=True, help="The model to compare with the current one."
)
@click.option(
    "--endpoint",
    help="Endpoint name from modelsure.yaml, or a base URL (default: the one that serves it).",
)
@click.option("--provider", help="Who makes the model, if ModelSure does not know it.")
@click.option("--input-price", type=float, help="USD per million input tokens.")
@click.option("--output-price", type=float, help="USD per million output tokens.")
@click.option("--max-cases", type=int, help="Test at most this many cases.")
@click.option("--allow-over-budget", is_flag=True, help="Start even if over the testing budget.")
@click.option(
    "--no-early-stop", is_flag=True, help="Test every case even when the answer is clear."
)
@pass_ctx
@friendly
def run(
    obj: Context,
    workload: str,
    model_id: str,
    endpoint: str | None,
    provider: str | None,
    input_price: float | None,
    output_price: float | None,
    max_cases: int | None,
    allow_over_budget: bool,
    no_early_stop: bool,
) -> None:
    """Compare a model with the current one on a workload's benchmark.

    Exit codes: 0 when there is an answer, 1 when the run failed (the reason is printed), 2 when
    it was held because of the testing budget.
    """
    from modelsure.actions import add_contender, current_benchmark, model_notes, request_run

    settings = obj.settings
    bench_row = current_benchmark(obj.store, obj.org, workload)
    contender = add_contender(
        obj.store, settings, obj.catalogue, obj.org, model_id,
        endpoint=endpoint, provider=provider,
        input_price_per_m=input_price, output_price_per_m=output_price,
    )  # fmt: skip
    if input_price is None:
        for note in model_notes(settings, obj.catalogue, model_id, endpoint):
            click.echo(f"Note: {note}", err=True)
    run_id, job_id = request_run(
        obj.store, obj.org, bench_row["id"], contender["id"],
        allow_over_budget=allow_over_budget, early_stop=False if no_early_stop else None,
        max_cases=max_cases, engine=settings.engine, engine_version=__version__, owner=obj.owner,
    )  # fmt: skip
    target = settings.endpoint_for(model_id, endpoint)
    click.echo(
        f"Testing {contender['id']} on {bench_row['id']} "
        f"({plural(bench_row['case_count'], 'case')}) through {target.name} ({target.base_url})…"
    )
    obj.drain()
    row = obj.store.get_run(obj.org, run_id) or {}
    _print_run(obj, row, obj.job(job_id), bench_row)


def _print_run(
    obj: Context, row: dict[str, Any], job: dict[str, Any], bench: dict[str, Any]
) -> None:
    """The answer and what sits beside it: why, cost, speed, judge. Exits non-zero on failure."""
    from modelsure.costs import RunCosts
    from modelsure.report import headline, judged_by, millis, percent, speed_change, why, with_speed

    if row.get("state") == "held":
        click.echo(f"Held: {row.get('error') or job.get('error')}")
        sys.exit(2)
    if row.get("state") != "done":
        reason = row.get("error") or job.get("error") or "the job stopped without saying why"
        raise click.ClickException(f"The run did not finish: {reason}")
    result = with_speed(obj.settings, bench.get("workload_id"), row["result"])
    costs = RunCosts(obj.store, obj.settings, obj.catalogue, obj.org)
    delta = costs.delta_pct(row)
    checks = {c["id"]: c.get("plain_name") or c["id"] for c in bench["summary"].get("checks", [])}
    latency = result.get("latency") or {}
    click.echo(f"\n{headline(result)}")
    reason = why(result, checks)
    if reason:
        click.echo(f"  Why:        {reason}")
    info: Any = None
    if delta is None:
        contender = obj.store.get_contender(obj.org, row["contender_id"]) or {}
        info = obj.catalogue.lookup(
            contender.get("model_id", ""),
            endpoint=obj.settings.endpoint_for(
                contender.get("model_id", ""), contender.get("endpoint")
            ),
        )
        if info.priced:
            hint = "The current model has no price: add it under 'prices:' in modelsure.yaml."
        else:
            used = obj.settings.endpoint_for(
                contender.get("model_id", ""), contender.get("endpoint")
            )
            hint = info.unpriced_hint(used.name, gateway=used.kind == "litellm")
        click.echo(f"  Cost:       unknown. {hint}")
    else:
        click.echo(f"  Cost:       {percent(delta)} per request")
    speed = f"{millis(latency.get('total_p95_ms'))} for a full answer"
    if latency.get("delta_total_p95_ms") is not None:
        speed += f", {speed_change(latency['delta_total_p95_ms'])}"
    click.echo(f"  Slowest 5%: {speed}")
    for flag in result.get("speed_flags") or []:
        click.echo(f"  Too slow:   {flag}")
    click.echo(f"  Judged by:  {judged_by(result)}")
    if result.get("stopped_early"):
        click.echo(f"  Stopped after {plural(result['n'], 'case')}: the answer was already clear.")
    unpriced = delta is None and not info.priced
    click.echo(
        f"  Testing cost ${row['cost_usd']:.4f}"
        + (", not counting the tested model's own calls, which have no price." if unpriced else ".")
    )


@main.command()
@click.argument("workload", required=False)
@click.option("--json", "as_json", is_flag=True, help="Print the results as JSON (types.ts Run).")
@pass_ctx
@friendly
def results(obj: Context, workload: str | None, as_json: bool) -> None:
    """Show the latest answer for every model tested."""
    from modelsure.contract import run_to_contract
    from modelsure.costs import RunCosts
    from modelsure.report import RESULT_HEADERS, RESULT_RIGHT, result_rows, table, with_speed

    benches = {b["id"]: b for b in obj.store.list_benchmarks(obj.org, workload)}
    latest = [r for r in obj.store.latest_results(obj.org) if r["benchmark_id"] in benches]
    costs = RunCosts(obj.store, obj.settings, obj.catalogue, obj.org)
    if as_json:
        out = []
        for row in latest:
            workload_id = benches[row["benchmark_id"]]["workload_id"]
            data = run_to_contract(
                {**row, "result": with_speed(obj.settings, workload_id, row["result"] or {})}
            )
            data["cost_delta_pct"] = costs.delta_pct(row)
            out.append(data)
        click.echo(json.dumps(out, indent=2))
        return
    if not latest:
        click.echo("No results yet. Compare a model with 'modelsure run <workload> --model <id>'.")
        return
    pairs = []
    for r in sorted(latest, key=lambda r: (r["benchmark_id"], r["contender_id"])):
        workload_id = benches[r["benchmark_id"]]["workload_id"]
        shown = {
            **with_speed(obj.settings, workload_id, r["result"]),
            "contender_id": r["contender_id"],
        }
        shown["cost_delta_pct"] = costs.delta_pct(r)
        pairs.append((benches[r["benchmark_id"]]["workload_id"], shown))
    click.echo(table(RESULT_HEADERS, result_rows(pairs), right=RESULT_RIGHT))
    if any(p[1]["cost_delta_pct"] is None for p in pairs):
        click.echo(
            "Cost is unknown where a model has no price yet: add it under 'prices:' in "
            "modelsure.yaml, or 'self_hosting:' on a self-hosted endpoint."
        )


@main.command()
@click.option(
    "--config",
    "config_file",
    type=click.Path(path_type=Path, dir_okay=False, exists=True),
    help="Your LiteLLM config.yaml, to print a diff against it.",
)
@click.option(
    "--format",
    "fmt",
    type=click.Choice(["litellm", "patch"]),
    default="litellm",
    show_default=True,
    help="litellm: a config.yaml change. patch: one hunk per workload for model names in code.",
)
@pass_ctx
@friendly
def export(obj: Context, config_file: Path | None, fmt: str) -> None:
    """Print the config change that moves each workload whose answer is Switch.

    Uses your recorded decisions when there are any, otherwise each workload's latest answers.
    Only the workloads that move are changed: when two workloads share a model and only one
    passes, the other keeps it.
    """
    from modelsure.export import moves_from_store, render

    moves = moves_from_store(obj.store, obj.org, obj.settings)
    if not moves.moves:
        click.echo(
            "Nothing to change: no recorded decision moves a workload."
            if moves.source == "decisions"
            else "Nothing to change: no tested model is a clear switch for any workload yet."
        )
        return
    text = config_file.read_text(encoding="utf-8") if config_file else None
    filename = config_file.name if config_file else "config.yaml"
    click.echo(render(moves, obj.settings, fmt=fmt, config_text=text, filename=filename), nl=False)


# ---- keys ------------------------------------------------------------------------------


@main.group()
def keys() -> None:
    """Create and list ingest keys."""


@keys.command("create")
@click.option(
    "--name", default="default", show_default=True, help="A label to recognise the key by."
)
@pass_ctx
@friendly
def keys_create(obj: Context, name: str) -> None:
    """Create an ingest key. It is shown once; only a hash is stored."""
    plain, _ = obj.store.create_ingest_key(obj.org, name)
    obj.store.audit(obj.org, "key.added", f"Created ingest key '{name}'.", actor="cli")
    click.echo(plain)
    click.echo("Keep this key now: it cannot be shown again.", err=True)


@keys.command("list")
@pass_ctx
@friendly
def keys_list(obj: Context) -> None:
    """List ingest keys (prefixes only)."""
    from modelsure.report import table

    rows = obj.store.list_ingest_keys(obj.org)
    if not rows:
        click.echo("No ingest keys yet. Create one with 'modelsure keys create'.")
        return
    click.echo(
        table(
            ["Name", "Starts with", "Created", "Last used", "Status"],
            [
                [
                    r["name"],
                    r["prefix"] + "…",
                    r["created_at"].strftime("%Y-%m-%d"),
                    r["last_used_at"].strftime("%Y-%m-%d %H:%M") if r["last_used_at"] else "never",
                    "revoked" if r["revoked_at"] else "active",
                ]
                for r in rows
            ],
        )
    )


# ---- sources, decisions and deletion -----------------------------------------------------


@main.command()
@pass_ctx
@friendly
def sources(obj: Context) -> None:
    """List where requests came from: imports, gateways and SDKs."""
    from modelsure.report import table

    rows = obj.store.list_sources(obj.org)
    if not rows:
        click.echo("No sources yet. Import a file with 'modelsure import <file>'.")
        return
    click.echo(
        table(
            ["Source", "Kind", "Requests", "Kept in full", "First seen", "Last seen"],
            [
                [
                    r["name"],
                    r["kind"],
                    f"{r['records_ingested']:,}",
                    f"{r['bodies_captured']:,}",
                    r["connected_at"].strftime("%Y-%m-%d"),
                    r["last_seen_at"].strftime("%Y-%m-%d %H:%M"),
                ]
                for r in rows
            ],
            right=(2, 3),
        )
    )


@main.command("sign-off")
@click.argument("workload")
@click.option("--model", "model_id", required=True, help="The model the workload moves to.")
@click.option("--by", "approver", required=True, help="Who approves the move, for the record.")
@click.option("--note", required=True, help="Why, for the audit trail.")
@pass_ctx
@friendly
def sign_off(obj: Context, workload: str, model_id: str, approver: str, note: str) -> None:
    """Record a decision to move a workload to a model whose answer is Switch.

    'modelsure export' then uses recorded decisions instead of the latest answers.
    """
    import hashlib

    from modelsure.actions import ActionError
    from modelsure.export import Move, Moves, moves_from_store, render
    from modelsure.report import too_slow, with_speed

    row = obj.store.get_workload(obj.org, workload)
    if row is None:
        raise ActionError(f"No workload called '{workload}'. Run 'modelsure workloads'.")
    if not approver.strip() or not note.strip():
        raise ActionError("Give a name with --by and a reason with --note.")
    bench = row.get("current_bench_id")
    runs = [
        r
        for r in obj.store.latest_results(obj.org)
        if r["benchmark_id"] == bench
        and (r["contender_id"] == model_id or r["contender_id"].split("@")[0] == model_id)
    ]
    if not runs:
        raise ActionError(
            f"{model_id} has no finished comparison on {workload}. Run "
            f"'modelsure run {workload} --model {model_id}' first."
        )
    run = runs[-1]
    result = with_speed(obj.settings, workload, run.get("result") or {})
    verdict = result.get("verdict")
    if verdict != "switch":
        raise ActionError(
            f"Only a Switch answer can be signed off; {model_id} on {workload} is not one."
        )
    if too_slow(result):
        raise ActionError(
            f"{model_id} is too slow for {workload}, so it cannot be signed off. "
            + " ".join(result["speed_flags"])
        )
    current = moves_from_store(obj.store, obj.org, obj.settings)
    baseline = (
        ((obj.store.get_benchmark(obj.org, bench) or {}).get("summary") or {}).get("baseline_model")
        or row.get("baseline_model")
        or ""
    )
    move = {
        "workload_id": workload,
        "from_contender_id": baseline,
        "to_contender_id": run["contender_id"],
        "run_id": run["id"],
        "verdict": verdict,
        "least_bad": False,
    }
    contender = obj.store.get_contender(obj.org, run["contender_id"]) or {}
    planned = Move(
        workload,
        baseline,
        contender.get("model_id", model_id),
        contender.get("endpoint"),
        bool(row.get("critical")),
        next(iter(obj.store.workload_model_groups(obj.org).get(workload, set())), None),
    )
    diff = render(Moves([planned], "decisions", current.users, current.alias_users), obj.settings)
    obj.store.record_sign_off(
        obj.org,
        {
            "snapshot_id": "current",
            "plan_id": None,
            "approver": approver.strip(),
            "note": note.strip(),
            "moves": [move],
            "diff_format": "litellm",
            "diff_sha256": hashlib.sha256(diff.encode()).hexdigest(),
        },
    )
    obj.store.audit(
        obj.org,
        "signoff.recorded",
        f"{approver.strip()} approved moving {workload} to {model_id}: {note.strip()}",
        actor="cli",
        refs=[workload],
    )
    click.echo(f"Recorded: {workload} moves to {model_id}, approved by {approver.strip()}.")
    click.echo("Print the config change with 'modelsure export'.")


@main.command()
@click.argument("workload")
@click.option("--yes", is_flag=True, help="Do not ask for confirmation.")
@pass_ctx
@friendly
def purge(obj: Context, workload: str, yes: bool) -> None:
    """Delete one workload with its requests, test cases, runs and files. Cannot be undone."""
    from modelsure.actions import ActionError

    if obj.store.get_workload(obj.org, workload) is None:
        raise ActionError(f"No workload called '{workload}'. Run 'modelsure workloads'.")
    _confirm(
        yes,
        f"This deletes {workload}, its stored requests (with their text), test cases, runs and "
        "files. It cannot be undone.",
    )
    counts = obj.store.purge_workload(obj.org, workload)
    obj.store.audit(
        obj.org,
        "workload.purged",
        f"Deleted workload {workload} and {plural(counts['requests'], 'request')} "
        "on the command line.",
        actor="cli",
        refs=[workload],
    )
    click.echo(_purged(counts))


@main.group()
def org() -> None:
    """Manage the organisation's data."""


@org.command("purge")
@click.option("--yes", is_flag=True, help="Do not ask for confirmation.")
@pass_ctx
@friendly
def org_purge(obj: Context, yes: bool) -> None:
    """Delete everything stored for this organisation. Cannot be undone.

    Requests, workloads, test cases, runs, decisions, keys, sources and settings go; the audit log
    stays, so the deletion is on record.
    """
    _confirm(
        yes,
        "This deletes every request, workload, test case, run, decision, ingest key, source and "
        f"setting in {obj.settings.data_dir}. It cannot be undone.",
    )
    counts = obj.store.purge_org(obj.org)
    obj.store.audit(
        obj.org,
        "org.purged",
        f"Deleted all data ({plural(counts['requests'], 'request')}) on the command line.",
        actor="cli",
    )
    click.echo(_purged(counts))


def _confirm(yes: bool, warning: str) -> None:
    if yes:
        return
    if not sys.stdin.isatty():
        raise click.ClickException(f"{warning} No terminal to confirm; add --yes to go ahead.")
    if not click.confirm(f"{warning} Continue?", default=False):
        raise click.ClickException("Stopped. Nothing was deleted.")


def _purged(counts: dict[str, Any]) -> str:
    return (
        f"Deleted {plural(counts['workloads'], 'workload')}, "
        f"{plural(counts['requests'], 'request')}, {plural(counts['benchmarks'], 'benchmark')} "
        f"and {plural(counts['runs'], 'run')}."
    )


# ---- model feed ------------------------------------------------------------------------


@main.group()
def feed() -> None:
    """Check or update the model feed (models, prices and retirement dates)."""


@feed.command("status")
@pass_ctx
def feed_status_cmd(obj: Context) -> None:
    """Show which copy of the model feed commands use. Makes no network call."""
    from modelsure.feed import feed_status

    status = feed_status(data_dir=obj.settings.data_dir)
    cached = status["cached_as_of"]
    click.echo(f"Source:        {status['source']}")
    click.echo(f"Bundled copy:  {status['bundled_as_of']}")
    click.echo(
        f"Cached copy:   {cached} ({status['cached_hours_ago']} hours ago) in {status['cache']}"
        if cached
        else f"Cached copy:   none yet (would be in {status['cache']})"
    )
    click.echo(f"Pinned keys:   {status['pinned_keys']}")


@feed.command("import")
@click.argument("file", type=click.Path(path_type=Path, dir_okay=False))
@click.option(
    "--sig",
    "sig_file",
    type=click.Path(path_type=Path, dir_okay=False),
    help="The signature file (default: FILE.sig beside it).",
)
@pass_ctx
def feed_import_cmd(obj: Context, file: Path, sig_file: Path | None) -> None:
    """Use a signed models.json copied from another machine, for installs with no internet.

    The signature is checked against the keys pinned in this version; a file that fails is
    refused.
    """
    from modelsure.feed import FeedImportError, import_feed

    try:
        imported = import_feed(file, sig_file, data_dir=obj.settings.data_dir)
    except FeedImportError as error:
        raise click.ClickException(str(error)) from None
    click.echo(
        f"Imported the model feed from {imported.as_of} ({plural(len(imported.models), 'model')}). "
        "Set MODELSURE_FEED=off to stop commands trying the network."
    )


# ---- commands owned by other packages --------------------------------------------------


def _mount(module_name: str, attribute: str) -> None:
    """Add a click command from another part of the package, when that part is installed."""
    try:
        module = importlib.import_module(module_name)
    except ModuleNotFoundError as error:
        if error.name and module_name.startswith(error.name):
            return
        raise
    command = getattr(module, attribute, None)
    if isinstance(command, click.Command):
        main.add_command(command)


for _module, _attribute in (
    ("modelsure.audit.cli", "audit"),
    ("modelsure.audit.cli", "migrate"),
    ("modelsure.api.demo", "demo"),
):
    _mount(_module, _attribute)
