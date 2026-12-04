"""Where an import reads from: a file, a folder, a glob, or a bucket prefix.

Buckets are read with the same S3 and Google Cloud Storage clients the blob store uses, so the
credentials that let ModelSure store bodies (or the usual ``AWS_*`` variables and Application
Default Credentials) also let it read a log bucket.
"""

from __future__ import annotations

import glob
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from modelsure.config import ConfigError
from modelsure.importers.registry import ImportFailed

#: File endings an import reads; anything else in a folder or bucket is left alone.
READABLE = (".jsonl", ".json", ".ndjson", ".csv", ".log", ".txt")


@dataclass(frozen=True)
class Source:
    """One file or object. ``read`` fetches its bytes when the import reaches it."""

    name: str
    label: str
    read: Callable[[], bytes]

    @classmethod
    def local(cls, path: Path) -> Source:
        return cls(path.name, path.name, path.read_bytes)


def readable(name: str) -> bool:
    return name.removesuffix(".gz").lower().endswith(READABLE)


def find_sources(target: str, client: Any = None) -> list[Source]:
    """Every readable file under ``target``, in name order.

    ``client`` replaces the cloud SDK client, for tests. Raises :class:`ImportFailed` with what
    to change when nothing is found.
    """
    if target.startswith(("s3://", "gs://")):
        sources = _bucket_sources(target, client)
    elif any(char in target for char in "*?["):
        sources = [_relative(Path(p), Path(".")) for p in sorted(glob.glob(target, recursive=True))]
        sources = [s for s in sources if readable(s.name)]
    else:
        path = Path(target).expanduser()
        if path.is_file():
            return [Source.local(path)]
        if not path.is_dir():
            raise ImportFailed(
                f"{target} does not exist. Give a file, a folder, a glob such as "
                "'logs/*.jsonl.gz', or an s3:// or gs:// prefix."
            )
        files = sorted(p for p in path.rglob("*") if p.is_file() and readable(p.name))
        sources = [_relative(p, path) for p in files]
    if not sources:
        raise ImportFailed(
            f"No files to import in {target}. ModelSure reads {', '.join(READABLE)} files, "
            "gzipped or not."
        )
    return sources


def _relative(path: Path, root: Path) -> Source:
    try:
        label = str(path.relative_to(root))
    except ValueError:
        label = str(path)
    return Source(path.name, label, path.read_bytes)


def _bucket_sources(url: str, client: Any) -> list[Source]:
    scheme, _, rest = url.partition("://")
    bucket, _, prefix = rest.partition("/")
    if not bucket:
        raise ImportFailed(f"{url} has no bucket name. Use {scheme}://<bucket>/<prefix>.")
    try:
        if scheme == "s3":
            return _s3_sources(bucket, prefix, client)
        return _gcs_sources(bucket, prefix, client)
    except ConfigError as error:
        extra = "s3" if scheme == "s3" else "gcs"
        raise ImportFailed(
            f"Reading {scheme}:// needs the {extra} extra: pip install 'modelsure[{extra}]'."
        ) from error


def _s3_sources(bucket: str, prefix: str, client: Any) -> list[Source]:
    from modelsure.store.blobs import _s3_client

    s3 = client if client is not None else _s3_client()
    keys: list[str] = []
    for page in s3.get_paginator("list_objects_v2").paginate(Bucket=bucket, Prefix=prefix):
        keys.extend(item["Key"] for item in page.get("Contents", []) if readable(item["Key"]))

    def reader(key: str) -> Callable[[], bytes]:
        return lambda: bytes(s3.get_object(Bucket=bucket, Key=key)["Body"].read())

    return [Source(key.rsplit("/", 1)[-1], f"s3://{bucket}/{key}", reader(key)) for key in keys]


def _gcs_sources(bucket: str, prefix: str, client: Any) -> list[Source]:
    from modelsure.store.blobs import _gcs_client

    gcs = client if client is not None else _gcs_client()
    blobs = sorted(
        (blob for blob in gcs.list_blobs(bucket, prefix=prefix) if readable(blob.name)),
        key=lambda blob: str(blob.name),
    )

    def reader(blob: Any) -> Callable[[], bytes]:
        return lambda: bytes(blob.download_as_bytes())

    return [
        Source(str(b.name).rsplit("/", 1)[-1], f"gs://{bucket}/{b.name}", reader(b)) for b in blobs
    ]
