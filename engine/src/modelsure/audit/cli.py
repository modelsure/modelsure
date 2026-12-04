"""The `audit` and `migrate` click commands. The main CLI mounts both.

Exit codes follow the docs: 0 done, 1 an error the message explains, 2 (audit only) a model in the
repository retires or changes price within `--fail-within-days`.
"""

from __future__ import annotations

import json
import sys
from collections.abc import Callable
from pathlib import Path

import click

from modelsure.audit.migrate import (
    SOURCES,
    MigrateError,
    cost_line,
    describe,
    plan_migration,
    run_with_engine,
)
from modelsure.audit.report import build_report, render
from modelsure.audit.scanner import scan
from modelsure.feed import load_feed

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
    help="Also read model ids from MODEL*, OPENAI_* and BEDROCK_* variables.",
)
@click.option(
    "--json",
    "as_json",
    is_flag=True,
    help="Print a modelsure.audit/v1 object instead of the table.",
)
@click.option(
    "--offline", is_flag=True, help="Use the model feed bundled with this version; no network call."
)
@click.option(
    "--fail-within-days",
    type=click.IntRange(min=0),
    metavar="N",
    help="Exit with code 2 if a model retires or changes price within N days.",
)
def audit(
    path: Path, include_env: bool, as_json: bool, offline: bool, fail_within_days: int | None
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
    report = build_report(scan(path, feed, include_env=include_env), feed)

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
    help="A JSONL export of your requests.",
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
@click.option("--offline", is_flag=True, help="Use the model feed bundled with this version.")
def migrate(
    from_model: str,
    input_path: Path | None,
    source: str | None,
    to: str | None,
    detail: bool,
    as_json: bool,
    yes: bool,
    offline: bool,
) -> None:
    """Test replacements for one model on your own traffic, in one command.

    Finds the workloads that run the --from model, builds a benchmark of up to 150 test cases for
    each, suggests models to compare, asks before spending anything, runs them and prints the
    comparison.
    """
    if (input_path is None) == (source is None):
        raise click.ClickException("Give one of --input FILE or --source KIND.")
    if source is not None:
        raise click.ClickException(
            f"Reading from {source} directly is not in this version yet. Export the requests to "
            "a JSONL file and pass it with --input."
        )
    assert input_path is not None
    chosen = [m.strip() for m in (to or "").split(",") if m.strip()]
    # With --json, stdout carries only the JSON; everything for people goes to stderr.
    say = _printer(err=as_json)

    feed = load_feed(offline=offline)
    try:
        plan = plan_migration(feed, from_model, input_path, to=chosen)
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
        click.echo(run_with_engine(plan, detail=detail, as_json=as_json))
    except MigrateError as exc:
        raise click.ClickException(str(exc)) from None


def _interactive() -> bool:
    """Whether a person can answer the cost question."""
    return sys.stdin.isatty()


def _printer(*, err: bool) -> Callable[[str], None]:
    def say(line: str) -> None:
        click.echo(line, err=err)

    return say
