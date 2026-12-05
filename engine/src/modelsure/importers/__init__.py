"""Importers: load past traffic so the first comparison does not wait for new traffic.

``modelsure import`` takes a file, a folder, a glob or a bucket prefix (``s3://…``, ``gs://…``),
reads JSON Lines, JSON documents and CSV, gzipped or not, and works out the shape from the first
item. Each shape is one :class:`~modelsure.importers.registry.Importer`; the built-in ones are
listed with ``modelsure import --help``.

Importing twice is harmless, whatever the files are called: a request is stored once, found by
its id, or by a hash of its content when it has none, across every file and live connection.
"""

from __future__ import annotations

import csv
import gzip
import io
import json
from collections.abc import Iterator
from importlib import import_module
from pathlib import Path
from typing import Any

from modelsure import own_calls
from modelsure.importers.registry import (
    Importer,
    ImportFailed,
    Located,
    get_importer,
    importers,
    register,
    sniff_item,
)
from modelsure.importers.sources import Source, find_sources
from modelsure.ingest.formats import (
    is_openai_call,
    is_spend_log_row,
    parse_litellm_item,
    parse_native_item,
    parse_openai_pair,
    parse_spend_log_row,
)
from modelsure.ingest.formats.litellm import SKIPPED_NOT_A_CHAT
from modelsure.ingest.record import RecordError, RequestRecord
from modelsure.ingest.service import IngestResult, IngestService
from modelsure.store.ids import canonical_json, sha256_hex

register(
    Importer(
        name="native",
        description="ModelSure native requests (what the SDKs send)",
        sniff=lambda item: "model" in item and ("usage" in item or "latency" in item),
        parse_item=parse_native_item,
    )
)
register(
    Importer(
        name="openai",
        description="OpenAI chat calls: {model, messages, response} or {request, response}",
        sniff=is_openai_call,
        parse_item=parse_openai_pair,
    )
)
register(
    Importer(
        name="litellm",
        description="LiteLLM StandardLoggingPayload (generic_api, s3 and gcs_bucket logging)",
        sniff=lambda item: "call_type" in item or "model_parameters" in item,
        parse_item=parse_litellm_item,
    )
)
register(
    Importer(
        name="litellm-spend-logs",
        description="LiteLLM_SpendLogs table rows, exported as CSV or JSON",
        sniff=is_spend_log_row,
        parse_item=parse_spend_log_row,
    )
)

# Importers for other vendors' log exports, each in its own module, registered on import.
_VENDOR_MODULES: tuple[str, ...] = ("bedrock", "azure_apim", "vertex", "langfuse", "langsmith")
for _module in _VENDOR_MODULES:
    import_module(f"modelsure.importers.{_module}")

_PREVIEW = 160
# A JSON document whose items sit under one of these keys, as exports and APIs wrap them.
_LIST_KEYS = ("requests", "data", "runs", "observations", "records")


def _items_from_text(source: str, text: str, kind: str) -> Iterator[Located]:
    """Items from CSV rows (``kind="csv"``), JSON Lines (``"jsonl"``), or either JSON shape."""
    csv_rows = kind == "csv"
    if csv_rows:
        for number, row in enumerate(csv.DictReader(io.StringIO(text)), start=2):
            yield f"{source} row {number}", {k: v for k, v in row.items() if k is not None}
        return
    stripped = text.lstrip()
    if kind != "jsonl" and stripped[:1] in ("[", "{"):
        try:
            document = json.loads(text)
        except ValueError:
            document = None
        if document is not None:
            if isinstance(document, dict):
                wrapped = next(
                    (document[k] for k in _LIST_KEYS if isinstance(document.get(k), list)), None
                )
                items = wrapped if wrapped is not None else [document]
            else:
                items = document if isinstance(document, list) else [document]
            for index, item in enumerate(items, start=1):
                yield f"{source} item {index}", item
            return
    for number, line in enumerate(text.splitlines(), start=1):
        if not line.strip():
            continue
        try:
            yield f"{source} line {number}", json.loads(line)
        except ValueError:
            preview = line.strip()[:_PREVIEW]
            yield f"{source} line {number}", RecordError(f"not valid JSON: {preview}")


def iter_source_items(source: Source) -> Iterator[Located]:
    """Every item in one file or object, located for error messages."""
    try:
        data = source.read()
    except OSError as error:
        raise ImportFailed(f"Could not read {source.name}: {error}.") from None
    if source.name.endswith(".gz") or data[:2] == b"\x1f\x8b":
        try:
            data = gzip.decompress(data)
        except (OSError, EOFError) as error:
            raise ImportFailed(f"{source.name} is not valid gzip: {error}.") from None
    text = data.decode("utf-8-sig", errors="replace")
    plain = source.name.removesuffix(".gz")
    kind = (
        "csv"
        if plain.endswith(".csv")
        else "jsonl"
        if plain.endswith((".jsonl", ".ndjson"))
        else "json"
    )
    yield from _items_from_text(source.label, text, kind)


def iter_items(path: Path) -> Iterator[Located]:
    """Yield ``(location, item)`` from one local file (JSON Lines, JSON or CSV, maybe gzipped)."""
    yield from iter_source_items(Source.local(path))


def detect(path: Path) -> Importer:
    """Pick the importer whose ``sniff`` accepts the first item in ``path``."""
    return _detect([Source.local(path)], path.name)


def _detect(sources: list[Source], name: str) -> Importer:
    for source in sources:
        for _, item in iter_source_items(source):
            importer = sniff_item(item)
            if importer is not None:
                return importer
            if isinstance(item, dict):
                keys = ", ".join(sorted(item)[:8])
                raise ImportFailed(
                    f"Could not tell the format of {name}: the first item has the fields {keys}. "
                    f"Pass --format ({_names()})."
                )
            break
    raise ImportFailed(f"Could not tell the format of {name}. Pass --format ({_names()}).")


def _names() -> str:
    return ", ".join(i.name for i in importers())


def stable_id(record: RequestRecord) -> str:
    """An id for a request that came without one, so importing it again finds the first copy."""
    content = [
        record.ts.isoformat(),
        record.model,
        record.messages,
        record.response_content,
        record.response_tool_calls,
        record.input_tokens,
        record.output_tokens,
    ]
    return "sha256:" + sha256_hex(canonical_json(content))[:40]


def import_file(
    service: IngestService,
    org_id: str,
    path: Path | str,
    *,
    format_name: str = "auto",
    workload: str | None = None,
    batch_size: int = 500,
    client: Any = None,
) -> IngestResult:
    """Import every request in ``path`` into the store, in batches.

    ``path`` is a file, a folder (read recursively), a glob or an ``s3://`` / ``gs://`` prefix.
    Raises :class:`ImportFailed` when nothing could be imported, quoting the first problem.
    ``client`` replaces the S3 or GCS client, for tests.
    """
    target = str(path)
    sources = find_sources(target, client)
    name = Path(target.rstrip("/")).name or target
    importer = _detect(sources, name) if format_name == "auto" else get_importer(format_name)
    total = IngestResult(source_format=importer.name)
    batch: list[RequestRecord] = []

    def flush() -> None:
        total.merge(service.ingest(org_id, "file", name, batch, share_gate=False))
        batch.clear()

    def items() -> Iterator[Located]:
        for source in sources:
            yield from iter_source_items(source)

    stream = importer.combine(items()) if importer.combine else items()
    for location, item in stream:
        try:
            if isinstance(item, RecordError):
                raise item
            record = importer.parse_item(item)
        except RecordError as error:
            total.rejected.append(f"{location}: {error}")
            continue
        if record is None:
            total.skipped[SKIPPED_NOT_A_CHAT] += 1
            continue
        record.own_call = record.own_call or own_calls.is_own(item)
        if workload:
            record.workload = workload
        record.external_id = record.external_id or stable_id(record)
        batch.append(record)
        if len(batch) >= batch_size:
            flush()
    if batch:
        flush()
    if not total.accepted and not total.duplicates:
        first = f" First problem: {total.rejected[0].rstrip('.')}." if total.rejected else ""
        raise ImportFailed(
            f"Nothing in {name} could be imported as {importer.name}.{first} "
            f"If the format is wrong, pass --format ({_names()})."
        )
    return total


def nothing_kept_reason(result: IngestResult) -> str | None:
    """Why an import that stored requests still gave nothing to test, or ``None`` if it did.

    A request can only be tested if its prompt and answer were kept.
    """
    if result.bodies_kept or not result.accepted:
        return None
    reasons = ", ".join(f"{why} ({count:,})" for why, count in result.metadata_only.most_common())
    return (
        f"{'The request' if result.accepted == 1 else f'None of the {result.accepted:,} requests'}"
        f" kept {'no' if result.accepted == 1 else 'their'} prompt and answer, so none can be "
        f"tested ({reasons or 'no reason recorded'}). Export the requests with their messages "
        "and responses, then import again."
    )


__all__ = [
    "ImportFailed",
    "Importer",
    "detect",
    "find_sources",
    "get_importer",
    "import_file",
    "importers",
    "iter_items",
    "nothing_kept_reason",
    "register",
    "stable_id",
]
