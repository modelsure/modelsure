"""Turn scan hits into dated findings, the terminal table and the `modelsure.audit/v1` JSON."""

from __future__ import annotations

import datetime as dt
from dataclasses import dataclass
from typing import Any

import click

from modelsure.audit.scanner import Hit, Scan
from modelsure.feed import Event, Feed

SCHEMA = "modelsure.audit/v1"
TRACES_HINT = "traces.jsonl"

_HOSTS = {
    "provider_api": "the API",
    "azure": "Azure",
    "bedrock": "Bedrock",
    "vertex": "Vertex AI",
    "vertex_preview": "Vertex AI preview",
}


@dataclass(frozen=True, slots=True)
class Finding:
    """A model found in the repository, and one dated change that affects it."""

    hit: Hit
    event: Event
    days_left: int

    @property
    def event_name(self) -> str:
        """`retires`, `retired` (already gone) or `price_change`, as in the JSON output."""
        if self.event.kind == "price_change":
            return "price_change"
        return "retires" if self.days_left >= 0 else "retired"

    @property
    def what_happens(self) -> str:
        """Plain words for the table: `retires`, `retires on Vertex AI`, `price changes`."""
        verb = {"price_change": "price changes", "retires": "retires", "retired": "retired"}
        where = [h for h in self.event.where if h != "provider_api"]
        if not where:
            return verb[self.event_name]
        hosts = [_HOSTS.get(h, h) for h in self.event.where]
        return f"{verb[self.event_name]} on {' and '.join(hosts)}"

    @property
    def replacements(self) -> list[str]:
        return list(self.event.replacements or self.hit.model.replacements)


@dataclass(frozen=True)
class AuditReport:
    """What `modelsure audit` found: dated findings, soonest first, and models with nothing due."""

    findings: list[Finding]
    also_found: list[Hit]
    files_scanned: int
    feed: Feed
    today: dt.date

    def within(self, days: int) -> list[Finding]:
        """Findings that happen within `days` days, including anything already retired."""
        return [f for f in self.findings if f.days_left <= days]

    @property
    def next_command(self) -> str | None:
        """The `migrate` command for the most urgent model, preferring one not yet retired."""
        if not self.findings:
            return None
        ahead = [f for f in self.findings if f.days_left >= 0]
        first = (ahead or self.findings)[0]
        return f"uvx modelsure migrate --from {first.hit.written} --input {TRACES_HINT}"

    def to_json(self) -> dict[str, Any]:
        return {
            "schema": SCHEMA,
            "feed_as_of": self.feed.as_of.isoformat(),
            "offline": self.feed.origin == "bundled",
            "files_scanned": self.files_scanned,
            "findings": [_finding_json(f, self.feed) for f in self.findings],
            "also_found": [
                {"model": h.written, "model_id": h.model.id, "file": h.file, "line": h.line}
                for h in self.also_found
            ],
            "next_command": self.next_command,
        }


def build_report(scan: Scan, feed: Feed, today: dt.date | None = None) -> AuditReport:
    """Pair each hit with the retirements and price changes that apply to the version it names.

    Past price changes are already in effect and are left out; past retirements are kept, because
    code that still names a retired model is the most urgent finding of all.
    """
    today = today or dt.date.today()
    findings: list[Finding] = []
    quiet: dict[str, Hit] = {}
    for hit in scan.hits:
        matched = False
        for event in feed.events_for(hit.model.id):
            days = (event.date - today).days
            relevant = event.kind == "retired" or (event.kind == "price_change" and days >= 0)
            if relevant and _applies_to(event, hit):
                findings.append(Finding(hit, event, days))
                matched = True
        if not matched:
            quiet.setdefault(hit.model.id, hit)
    findings.sort(key=lambda f: (f.days_left < 0, abs(f.days_left), f.hit.file, f.hit.line or 0))
    affected = {f.hit.model.id for f in findings}
    also = sorted((h for k, h in quiet.items() if k not in affected), key=lambda h: h.written)
    return AuditReport(findings, also, scan.files_scanned, feed, today)


def render(report: AuditReport, *, fail_within_days: int | None = None) -> str:
    """The terminal output: an aligned table, one summary line, then the next command."""
    out: list[str] = []
    if report.findings:
        rows = [
            (
                f.hit.written,
                f.hit.file if f.hit.line is None else f"{f.hit.file}:{f.hit.line}",
                f.what_happens,
                f.event.date.isoformat(),
                str(f.days_left) if f.days_left >= 0 else "gone",
                ", ".join(f.replacements[:2]) or "-",
            )
            for f in report.findings
        ]
        header = ("model", "where", "what happens", "when", "days left", "try instead")
        widths = [max(len(r[i]) for r in [header, *rows]) for i in range(len(header))]
        out.append(click.style(_row(header, widths), dim=True))
        for finding, row in zip(report.findings, rows, strict=True):
            out.append(_row(row, widths, urgency=_colour(finding.days_left)))
        out.append("")

    if report.also_found:
        names = ", ".join(dict.fromkeys(h.written for h in report.also_found))
        out.append(click.style(f"Also found, nothing scheduled: {names}", dim=True))
        out.append("")

    out.append(_summary(report))
    if fail_within_days is not None and report.within(fail_within_days):
        count = len({f.hit.written for f in report.within(fail_within_days)})
        noun = "model retires or changes" if count == 1 else "models retire or change"
        out.append(click.style(f"{count} {noun} price within {fail_within_days} days.", fg="red"))
    if report.next_command:
        out += ["", "Test replacements on your own traffic:", f"  {report.next_command}"]
    return "\n".join(out)


def _summary(report: AuditReport) -> str:
    files = f"{report.files_scanned} file{'s' if report.files_scanned != 1 else ''}"
    feed = f"the model feed of {report.feed.as_of.isoformat()}"
    if report.findings:
        return f"Checked {files} against {feed}."
    if report.also_found:
        return f"Nothing you use retires or changes price. Checked {files} against {feed}."
    return f"No known model ids found in {files}. Checked against {feed}."


def _row(cells: tuple[str, ...], widths: list[int], urgency: str | None = None) -> str:
    """Cells padded to their column; the days column is right-aligned and coloured by urgency."""
    padded = []
    for i, (cell, width) in enumerate(zip(cells, widths, strict=True)):
        if i == 4:
            text = cell.rjust(width)
            padded.append(click.style(text, fg=urgency) if urgency else text)
        else:
            padded.append(cell if i == len(cells) - 1 else cell.ljust(width))
    return "  ".join(padded)


def _colour(days_left: int) -> str | None:
    """Red within a month (or already gone), yellow within three months, plain after that."""
    if days_left <= 30:
        return "red"
    return "yellow" if days_left <= 90 else None


def _applies_to(event: Event, hit: Hit) -> bool:
    """An event limited to some versions applies to a dated id only if it names that version.

    `gpt-4o-2024-08-06` is not affected by an Azure retirement of version 2024-05-13; plain `gpt-4o`
    could resolve to any version, so every event for the model applies to it.
    """
    written = hit.written.lower()
    if not event.versions or written == hit.model.id.lower():
        return True
    return any(written == v.lower() or written.endswith(v.lower()) for v in event.versions)


def _families(ids: list[str], feed: Feed) -> list[str]:
    families = []
    for model_id in ids:
        model = feed.find(model_id)
        if model is not None and model.family:
            families.append(model.family.lower().replace(" ", "-"))
    return list(dict.fromkeys(families))


def _finding_json(f: Finding, feed: Feed) -> dict[str, Any]:
    event = f.event
    price = None
    if event.kind == "price_change" and event.price_from and event.price_to:
        price = {
            "from_input_per_m": event.price_from.input_per_m,
            "from_output_per_m": event.price_from.output_per_m,
            "to_input_per_m": event.price_to.input_per_m,
            "to_output_per_m": event.price_to.output_per_m,
        }
    return {
        "model": f.hit.written,
        "model_id": f.hit.model.id,
        "provider": f.hit.model.provider,
        "file": f.hit.file,
        "line": f.hit.line,
        "event": f.event_name,
        "on": event.date.isoformat(),
        "days_left": f.days_left,
        "where": list(event.where),
        "replacements": f.replacements,
        "replacement_families": _families(f.replacements, feed),
        "price": price,
        "source_url": event.source_url,
    }
