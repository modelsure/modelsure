"""The ``modelsure`` command.

Commands that need work done (building a benchmark, running a comparison) queue a job and then
run the worker in this process until the queue is empty, so the terminal waits for the answer.
A server and separate workers sharing the same database would pick up the same jobs.
"""

from __future__ import annotations

import asyncio
import importlib
import json
import sys
from collections.abc import Callable, Iterator
from functools import wraps
from pathlib import Path
from typing import Any, TypeVar

import click

from modelsure import __version__
from modelsure.config import ConfigError, Mode, Settings, load_settings

F = TypeVar("F", bound=Callable[..., Any])


class Context:
    """Settings and store, opened on first use so ``--help`` and ``version`` stay instant."""

    def __init__(self, config: Path | None, data_dir: Path | None) -> None:
        self._config = config
        self._data_dir = data_dir
        self._settings: Settings | None = None
        self._store: Any = None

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
    def org(self) -> str:
        from modelsure.store import DEFAULT_ORG

        return DEFAULT_ORG

    def drain(self) -> None:
        """Run queued jobs here until none are left."""
        from modelsure.worker import Worker

        asyncio.run(Worker(self.store, self.settings).run_until_idle())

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
    handle = start_in_background(settings, obj.store) if with_worker else None
    try:
        _uvicorn_run(app, settings, bind_host, bind_port)
    finally:
        if handle:
            handle.stop(settings.worker.shutdown_grace_s)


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
@click.argument("file", type=click.Path(path_type=Path, dir_okay=False))
@click.option(
    "--format",
    "format_name",
    default="auto",
    show_default=True,
    help="native, openai or litellm. 'auto' looks at the first line.",
)
@click.option("--workload", help="Put every request in this workload.")
@pass_ctx
@friendly
def import_(obj: Context, file: Path, format_name: str, workload: str | None) -> None:
    """Import past requests from a JSON or JSON Lines file."""
    from modelsure.actions import request_discovery
    from modelsure.importers import import_file
    from modelsure.ingest import IngestService

    service = IngestService(obj.store, obj.settings)
    result = import_file(service, obj.org, file, format_name=format_name, workload=workload)
    request_discovery(obj.store, obj.org)
    obj.drain()
    click.echo(
        f"Imported {result.accepted} requests from {file.name} "
        f"({result.bodies_kept} kept in full, {len(result.workloads)} workloads)."
    )
    if result.duplicates:
        click.echo(f"Skipped {result.duplicates} already imported.")
    if result.secrets_masked:
        click.echo(f"Masked {result.secrets_masked} secrets before saving.")
    if result.rejected:
        click.echo(
            f"Could not read {len(result.rejected)} items. First: {result.rejected[0]}", err=True
        )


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
    from modelsure.worker import JobQueue

    job_id = request_benchmark(obj.store, obj.org, workload, cases)
    obj.drain()
    job = JobQueue(obj.store).get(job_id) or {}
    if job.get("state") != "done":
        raise click.ClickException(job.get("error") or "The benchmark could not be built.")
    result = job["result"]
    click.echo(f"Built {result['bench_id']} with {result['cases']} cases.")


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
@click.option("--endpoint", help="Endpoint name from modelsure.yaml, or a base URL.")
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
    """Compare a model with the current one on a workload's benchmark."""
    from modelsure.actions import add_contender, current_benchmark, request_run
    from modelsure.providers import PriceCatalogue

    settings = obj.settings
    catalogue = PriceCatalogue(settings.prices, data_dir=settings.data_dir)
    bench_row = current_benchmark(obj.store, obj.org, workload)
    contender = add_contender(
        obj.store, settings, catalogue, obj.org, model_id,
        endpoint=endpoint, provider=provider,
        input_price_per_m=input_price, output_price_per_m=output_price,
    )  # fmt: skip
    run_id, _ = request_run(
        obj.store, obj.org, bench_row["id"], contender["id"],
        allow_over_budget=allow_over_budget, early_stop=False if no_early_stop else None,
        max_cases=max_cases, engine=settings.engine, engine_version=__version__,
    )  # fmt: skip
    click.echo(f"Testing {contender['id']} on {bench_row['id']} ({bench_row['case_count']} cases)…")
    obj.drain()
    _print_run(obj.store.get_run(obj.org, run_id) or {})


def _print_run(row: dict[str, Any]) -> None:
    from modelsure.report import ANSWERS, millis, percent

    if row.get("state") == "held":
        click.echo(f"Held: {row.get('error')}")
        sys.exit(2)
    if row.get("state") != "done":
        raise click.ClickException(row.get("error") or "The run did not finish.")
    result = row["result"]
    click.echo(f"\n{ANSWERS[result['verdict']]}. {result['reason']}")
    click.echo(f"  Cost:       {percent(result['cost_delta_pct'])} per request")
    click.echo(f"  Slowest 5%: {millis(result['latency']['total_p95_ms'])} for a full answer")
    if result.get("stopped_early"):
        click.echo(f"  Stopped after {result['n']} cases: the answer was already clear.")
    click.echo(f"  Testing cost ${row['cost_usd']:.4f}.")


@main.command()
@click.argument("workload", required=False)
@click.option("--json", "as_json", is_flag=True, help="Print the results as JSON (types.ts Run).")
@pass_ctx
@friendly
def results(obj: Context, workload: str | None, as_json: bool) -> None:
    """Show the latest answer for every model tested."""
    from modelsure.contract import run_to_contract
    from modelsure.report import RESULT_HEADERS, result_rows, table

    benches = {b["id"]: b for b in obj.store.list_benchmarks(obj.org, workload)}
    latest = [r for r in obj.store.latest_results(obj.org) if r["benchmark_id"] in benches]
    if as_json:
        click.echo(json.dumps([run_to_contract(r) for r in latest], indent=2))
        return
    if not latest:
        click.echo("No results yet. Compare a model with 'modelsure run <workload> --model <id>'.")
        return
    pairs = [
        (
            benches[r["benchmark_id"]]["workload_id"],
            {**r["result"], "contender_id": r["contender_id"]},
        )
        for r in sorted(latest, key=lambda r: (r["benchmark_id"], r["contender_id"]))
    ]
    click.echo(table(RESULT_HEADERS, result_rows(pairs), right=(6,)))


@main.command()
@click.option(
    "--config",
    "config_file",
    type=click.Path(path_type=Path, dir_okay=False, exists=True),
    help="Your LiteLLM config.yaml, to print a diff against it.",
)
@pass_ctx
@friendly
def export(obj: Context, config_file: Path | None) -> None:
    """Print a LiteLLM config change that moves each workload to its best safe model."""
    from modelsure.export import litellm_config_diff, litellm_model_list

    benches = {b["id"]: b for b in obj.store.list_benchmarks(obj.org)}
    best: dict[str, tuple[float, str, str]] = {}
    for row in obj.store.latest_results(obj.org):
        result = row["result"]
        if result["verdict"] != "switch" or result.get("cost_delta_pct") is None:
            continue
        current = benches[row["benchmark_id"]]["summary"]["baseline_model"]
        contender = obj.store.get_contender(obj.org, row["contender_id"]) or {}
        model = contender.get("model_id", row["contender_id"])
        if model != current and (
            current not in best or result["cost_delta_pct"] < best[current][0]
        ):
            best[current] = (result["cost_delta_pct"], model, row["benchmark_id"])
    moves = {old: new for old, (_, new, _) in best.items()}
    if not moves:
        click.echo("Nothing to change: no tested model is a clear switch yet.")
        return
    if config_file is None:
        click.echo(litellm_model_list(moves), nl=False)
        return
    diff = litellm_config_diff(config_file.read_text(encoding="utf-8"), moves, config_file.name)
    click.echo(diff or f"{config_file.name} does not mention {', '.join(moves)}.", nl=not diff)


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
