"""The `audit` and `migrate` click commands. The main CLI mounts both.

Exit codes follow the docs: 0 done, 1 an error the message explains, 2 (audit only) a model in the
repository retires or changes price within `--fail-within-days`.
"""

from __future__ import annotations

import json
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

import click

from modelsure.audit.migrate import (
    SOURCES,
    MigrateError,
    NothingFinished,
    cost_line,
    describe,
    plan_migration,
    run_with_engine,
)
from modelsure.audit.report import build_report, render
from modelsure.audit.scanner import scan
from modelsure.config import HOSTS, ConfigError, Settings
from modelsure.feed import load_feed
from modelsure.suggest import ONLY_CHOICES, Rules

EXIT_WITHIN_DAYS = 2


class _UsageError(click.UsageError):
    exit_code = 1


class _Command(click.Command):
    """A command whose usage errors exit with 1, so CI can trust that 2 always means "found"."""

    def parse_args(self, ctx: click.Context, args: list[str]) -> list[str]:
        try:
            return super().parse_args(ctx, args)
        except click.UsageError as exc:
            raise _UsageError(exc.message, exc.ctx) from None


@click.command(cls=_Command)
@click.argument("path", required=False, default=".", type=click.Path(path_type=Path))
@click.option(
    "--env",
    "include_env",
    is_flag=True,
    help="Also read model ids from MODEL*, OPENAI_*, AZURE_OPENAI_*, BEDROCK_*, VERTEX_* and "
    "GEMINI_* variables.",
)
@click.option(
    "--host",
    type=click.Choice(HOSTS),
    help="Where these models run when the code does not say (azure, bedrock, vertex, …), so "
    "that host's retirement dates are used.",
)
@click.option(
    "--json",
    "as_json",
    is_flag=True,
    help="Print a modelsure.audit/v1 object instead of the table.",
)
@click.option(
    "--offline",
    is_flag=True,
    help="No network call: use the bundled model feed, or a newer imported one.",
)
@click.option(
    "--fail-within-days",
    type=click.IntRange(min=0),
    metavar="N",
    help="Exit with code 2 if a model retires or changes price within N days.",
)
def audit(
    path: Path,
    include_env: bool,
    host: str | None,
    as_json: bool,
    offline: bool,
    fail_within_days: int | None,
) -> None:
    """List the models your code and config use, and when each retires or changes price.

    Reads files under PATH (default: this folder) and sends nothing anywhere. The only network call
    fetches the public model feed, and --offline skips it.
    """
    if not path.exists():
        raise click.ClickException(
            f"{path} does not exist. Run this from your repository, or pass its path."
        )
    feed = load_feed(offline=offline)
    report = build_report(scan(path, feed, include_env=include_env, host=host), feed)

    if as_json:
        click.echo(json.dumps(report.to_json(), indent=2))
    else:
        if feed.notice and feed.origin != "network":
            click.echo(click.style(feed.notice, dim=True), err=True)
        click.echo(render(report, fail_within_days=fail_within_days))

    if fail_within_days is not None and report.within(fail_within_days):
        sys.exit(EXIT_WITHIN_DAYS)


@click.command(cls=_Command)
@click.option(
    "--from", "from_model", required=True, metavar="MODEL", help="The model you are moving off."
)
@click.option(
    "--input",
    "input_path",
    type=click.Path(path_type=Path),
    help="A JSONL export of your requests. Without it, the traffic already stored is used.",
)
@click.option(
    "--source",
    type=click.Choice(SOURCES),
    help="Read history from Langfuse, LangSmith or LiteLLM logs in S3.",
)
@click.option(
    "--to",
    "to",
    metavar="A,B,C",
    help="The models to compare. Without it, ModelSure suggests them.",
)
@click.option("--detail", is_flag=True, help="Print the comparison in Detailed form.")
@click.option("--json", "as_json", is_flag=True, help="Print modelsure.matrix/v1 JSON.")
@click.option(
    "--yes",
    is_flag=True,
    help="Skip the cost confirmation. The run still stops at budget.max_run_usd.",
)
@click.option(
    "--offline",
    is_flag=True,
    help="No network call: use the bundled model feed, or a newer imported one.",
)
@click.option(
    "--endpoint",
    metavar="NAME",
    help="Endpoint from modelsure.yaml to call the models on (default: the first that serves "
    "each model). Use MODEL@NAME in --to for one model.",
)
@click.option(
    "--price",
    "price_args",
    multiple=True,
    metavar="MODEL=IN/OUT",
    help="USD per million input/output tokens for a model, e.g. qwen4-35b-a3b=0.2/0.8. Repeat "
    "for more models.",
)
@click.option(
    "--only",
    type=click.Choice(ONLY_CHOICES),
    help="Suggest only open-weight models.",
)
@click.option(
    "--host",
    type=click.Choice(HOSTS),
    help="Suggest only models available on this host, e.g. vertex or self_hosted.",
)
@click.pass_context
def migrate(
    ctx: click.Context,
    from_model: str,
    input_path: Path | None,
    source: str | None,
    to: str | None,
    detail: bool,
    as_json: bool,
    yes: bool,
    offline: bool,
    endpoint: str | None,
    price_args: tuple[str, ...],
    only: str | None,
    host: str | None,
) -> None:
    """Test replacements for one model on your own traffic, in one command.

    Finds the workloads that run the --from model, builds a benchmark of up to 150 test cases for
    each, suggests models to compare, asks before spending anything, runs them and prints the
    comparison. Without --input it uses the traffic already stored (from 'modelsure import' or a
    live connection) and each workload's current benchmark, and says so before anything runs.
    """
    if input_path is not None and source is not None:
        raise click.ClickException("Give --input FILE or --source KIND, not both.")
    if source is not None:
        raise click.ClickException(
            f"Reading from {source} directly is not in this version yet. Export the requests to "
            "a JSONL file and pass it with --input."
        )
    chosen = [m.strip() for m in (to or "").split(",") if m.strip()]
    prices = _prices(price_args)
    # With --json, stdout carries only the JSON; everything for people goes to stderr.
    say = _printer(err=as_json)
    app = _app(ctx)

    feed = load_feed(offline=offline)
    try:
        settings = app.settings if app is not None else None
        rules = Rules.from_settings(settings, only=only, host=host)
        plan = plan_migration(
            feed, from_model, input_path, to=chosen, rules=rules, prices=prices,
            store=app.store if app is not None and input_path is None else None,
            org_id=app.org if app is not None else None,
        )  # fmt: skip
        for line in describe(plan):
            say(line)
        question = cost_line(plan.estimate)
        if not yes:
            if not _interactive():
                raise MigrateError(f"{question} No terminal to confirm; add --yes to go ahead.")
            if not click.confirm(f"{question} Continue?", default=False, err=as_json):
                say("Stopped. Nothing was run.")
                return
        else:
            say(question)
        if prices:
            settings = _with_prices(settings, prices)
        output = run_with_engine(
            plan,
            detail=detail,
            as_json=as_json,
            settings=settings,
            owner=app.owner if app is not None else None,
            endpoint=endpoint,
        )
        click.echo(output)
    except NothingFinished as stopped:
        click.echo(stopped.output)
        raise click.ClickException(
            "No comparison finished. The notes above say why for each model."
        ) from None
    except (MigrateError, ConfigError) as exc:
        raise click.ClickException(str(exc)) from None


def _app(ctx: click.Context) -> Any:
    """The main command's context (settings from --config and --data-dir), when there is one."""
    obj = ctx.find_root().obj
    return obj if obj is not None and hasattr(obj, "settings") else None


def _prices(args: tuple[str, ...]) -> dict[str, tuple[float, float]]:
    """`model=0.2/0.8` → {model: (0.2, 0.8)}."""
    out: dict[str, tuple[float, float]] = {}
    for arg in args:
        model, _, pair = arg.partition("=")
        parts = pair.split("/")
        try:
            values = tuple(float(p) for p in parts)
        except ValueError:
            values = ()
        if not model.strip() or len(values) != 2 or min(values) < 0:
            raise click.ClickException(
                f"--price {arg}: write MODEL=INPUT/OUTPUT in USD per million tokens, "
                "for example --price qwen4-35b-a3b=0.2/0.8."
            )
        out[model.strip()] = (values[0], values[1])
    return out


def _with_prices(settings: Settings | None, prices: dict[str, tuple[float, float]]) -> Settings:
    """``settings`` with the --price values added to ``prices:``."""
    from modelsure.config import PriceOverride, load_settings

    base = settings if settings is not None else load_settings()
    merged = dict(base.prices)
    for model, (inp, out) in prices.items():
        merged[model] = PriceOverride(input=inp, output=out)
    return base.model_copy(update={"prices": merged})


def _interactive() -> bool:
    """Whether a person can answer the cost question."""
    return sys.stdin.isatty()


def _printer(*, err: bool) -> Callable[[str], None]:
    def say(line: str) -> None:
        click.echo(line, err=err)

    return say
