"""Blob storage for request bodies, frozen benchmarks and run outputs.

Database rows hold only a ``blob_ref``: an opaque key the configured store understands. Keeping
text out of the database means the bodies can live somewhere else entirely (a customer's own
bucket, in the in-VPC worker mode) without changing a single table.
"""

from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path, PurePosixPath
from typing import Any, Protocol, runtime_checkable

from modelsure.config import ConfigError


class BlobNotFoundError(KeyError):
    """The blob a row points at is missing, usually because retention removed it."""


@runtime_checkable
class BlobStore(Protocol):
    """Where bodies are kept. Implementations must make ``put`` atomic."""

    def put(self, key: str, data: bytes) -> str:
        """Store ``data`` under ``key`` and return the ``blob_ref`` to save in the database."""
        ...

    def get(self, ref: str) -> bytes:
        """Return the bytes for ``ref``, or raise :class:`BlobNotFoundError`."""
        ...

    def delete(self, ref: str) -> None:
        """Remove ``ref``. Deleting something already gone is not an error."""
        ...

    def exists(self, ref: str) -> bool: ...


class LocalBlobStore:
    """Blobs as files under one folder. Writes go to a temporary file first, then rename."""

    def __init__(self, root: Path | str) -> None:
        self.root = Path(root).expanduser().resolve()
        self.root.mkdir(parents=True, exist_ok=True)

    def _path(self, ref: str) -> Path:
        _check_ref(ref)
        return self.root.joinpath(*PurePosixPath(ref).parts)

    def put(self, key: str, data: bytes) -> str:
        path = self._path(key)
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".tmp-")
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(data)
            os.replace(tmp, path)
        except BaseException:
            Path(tmp).unlink(missing_ok=True)
            raise
        return key

    def get(self, ref: str) -> bytes:
        try:
            return self._path(ref).read_bytes()
        except FileNotFoundError as error:
            raise BlobNotFoundError(ref) from error

    def delete(self, ref: str) -> None:
        self._path(ref).unlink(missing_ok=True)

    def exists(self, ref: str) -> bool:
        return self._path(ref).is_file()


def put_json(store: BlobStore, key: str, value: Any) -> str:
    """Store a JSON document. Keys are sorted so equal content gives equal bytes."""
    data = json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return store.put(key, data.encode("utf-8"))


def get_json(store: BlobStore, ref: str) -> Any:
    return json.loads(store.get(ref).decode("utf-8"))


# -- key layout -----------------------------------------------------------------------------
#
# The same in a folder and in a bucket, so lifecycle rules and access policies can be written
# against prefixes:
#
#   requests/retain-<n>d/<org>/<workload>/<day>/<request>.json   request text, kept n days
#   benchmarks/<org>/<workload>/v<version>.json                    frozen benchmarks
#   benchmarks/<org>/runs/<run>.json                               model answers from a run

RETENTION_STEPS = (0, 1, 7, 14, 30, 60, 90)


def snap_retention(days: int) -> int:
    """Round a retention period up to the nearest storage tier: 0, 1, 7, 14, 30, 60 or 90 days."""
    if days < 0:
        raise ValueError("Retention cannot be negative.")
    for step in RETENTION_STEPS:
        if days <= step:
            return step
    return RETENTION_STEPS[-1]


def request_key(
    org_id: str, retention_days: int, workload_id: str, day: str, request_id: str
) -> str:
    return (
        f"requests/retain-{snap_retention(retention_days)}d/{org_id}/{workload_id}/{day}/"
        f"{request_id}.json"
    )


def retention_from_ref(ref: str) -> int | None:
    """The retention a request body was stored under, read back from its key."""
    parts = ref.split("/", 2)
    if len(parts) < 2 or parts[0] != "requests" or not parts[1].startswith("retain-"):
        return None
    try:
        return int(parts[1].removeprefix("retain-").removesuffix("d"))
    except ValueError:
        return None


def benchmark_key(org_id: str, workload_id: str, version: int) -> str:
    return f"benchmarks/{org_id}/{workload_id}/v{version}.json"


def run_key(org_id: str, run_id: str) -> str:
    return f"benchmarks/{org_id}/runs/{run_id}.json"


# -- object storage ---------------------------------------------------------------------------


class S3BlobStore:
    """Blobs as objects in an S3 bucket (or anything that speaks the S3 API).

    Credentials come from the standard AWS chain (environment, shared config, instance or task
    role). ``AWS_ENDPOINT_URL_S3`` points it at another S3-compatible service. A ``blob_ref`` is
    the key without the configured prefix, so the same database works with a folder or a bucket.
    """

    def __init__(self, bucket: str, prefix: str = "", client: Any = None) -> None:
        if not bucket:
            raise ConfigError("MODELSURE_BLOB_URL needs a bucket name, for example s3://my-bucket.")
        self.bucket = bucket
        self.prefix = prefix.strip("/")
        self._client = client if client is not None else _s3_client()

    def _key(self, ref: str) -> str:
        _check_ref(ref)
        return f"{self.prefix}/{ref}" if self.prefix else ref

    def put(self, key: str, data: bytes) -> str:
        # A single PUT is atomic in S3: readers see the old object or the new one, never half.
        self._client.put_object(
            Bucket=self.bucket, Key=self._key(key), Body=data, ContentType="application/json"
        )
        return key

    def get(self, ref: str) -> bytes:
        try:
            response = self._client.get_object(Bucket=self.bucket, Key=self._key(ref))
        except Exception as error:
            if _is_missing(error):
                raise BlobNotFoundError(ref) from error
            raise
        body: bytes = response["Body"].read()
        return body

    def delete(self, ref: str) -> None:
        # S3 deletes are idempotent: deleting a missing key succeeds.
        self._client.delete_object(Bucket=self.bucket, Key=self._key(ref))

    def exists(self, ref: str) -> bool:
        try:
            self._client.head_object(Bucket=self.bucket, Key=self._key(ref))
        except Exception as error:
            if _is_missing(error):
                return False
            raise
        return True


def _s3_client() -> Any:
    try:
        import boto3  # type: ignore[import-not-found, import-untyped, unused-ignore]
    except ModuleNotFoundError:
        raise ConfigError(
            "MODELSURE_BLOB_URL is an s3:// address, but S3 support is not installed. "
            "Install it with: pip install 'modelsure[s3]'"
        ) from None
    endpoint = os.environ.get("AWS_ENDPOINT_URL_S3") or None
    return boto3.client("s3", endpoint_url=endpoint)


class GCSBlobStore:
    """Blobs as objects in a Google Cloud Storage bucket.

    Credentials come from Application Default Credentials, which covers Workload Identity on GKE,
    a service account on Cloud Run or Compute Engine, and ``gcloud auth application-default
    login`` on a laptop. A ``blob_ref`` is the key without the configured prefix.
    """

    def __init__(self, bucket: str, prefix: str = "", client: Any = None) -> None:
        if not bucket:
            raise ConfigError("MODELSURE_BLOB_URL needs a bucket name, for example gs://my-bucket.")
        self.prefix = prefix.strip("/")
        self._bucket = (client if client is not None else _gcs_client()).bucket(bucket)

    def _blob(self, ref: str) -> Any:
        _check_ref(ref)
        return self._bucket.blob(f"{self.prefix}/{ref}" if self.prefix else ref)

    def put(self, key: str, data: bytes) -> str:
        # A single upload is atomic in GCS: readers see the old object or the new one.
        self._blob(key).upload_from_string(data, content_type="application/json")
        return key

    def get(self, ref: str) -> bytes:
        try:
            data: bytes = self._blob(ref).download_as_bytes()
        except Exception as error:
            if _is_missing(error):
                raise BlobNotFoundError(ref) from error
            raise
        return data

    def delete(self, ref: str) -> None:
        try:
            self._blob(ref).delete()
        except Exception as error:
            if not _is_missing(error):
                raise

    def exists(self, ref: str) -> bool:
        return bool(self._blob(ref).exists())


def _check_ref(ref: str) -> None:
    relative = PurePosixPath(ref)
    if relative.is_absolute() or ".." in relative.parts or not relative.parts:
        raise ValueError(f"Invalid blob reference: {ref!r}")


def _is_missing(error: Exception) -> bool:
    """True for "no such object" from either cloud SDK, without importing them."""
    if getattr(error, "code", None) == 404 or type(error).__name__ == "NotFound":
        return True
    response = getattr(error, "response", None)
    if not isinstance(response, dict):
        return False
    code = str((response.get("Error") or {}).get("Code", ""))
    return code in {"404", "NoSuchKey", "NotFound"}


def _gcs_client() -> Any:
    try:
        from google.cloud import storage  # type: ignore[import-not-found, import-untyped, unused-ignore]
    except ModuleNotFoundError:
        raise ConfigError(
            "MODELSURE_BLOB_URL is a gs:// address, but Google Cloud Storage support is not "
            "installed. Install it with: pip install 'modelsure[gcs]'"
        ) from None
    return storage.Client()


def open_blob_store(url: str, client: Any = None) -> BlobStore:
    """Open the store named by ``MODELSURE_BLOB_URL``.

    A folder path or ``file://`` URL keeps blobs on disk. ``s3://bucket[/prefix]`` uses Amazon S3
    or any S3-compatible store (the ``s3`` extra); ``gs://bucket[/prefix]`` uses Google Cloud
    Storage (the ``gcs`` extra). ``client`` replaces the cloud SDK client, for tests.
    """
    if url.startswith("file://"):
        return LocalBlobStore(url.removeprefix("file://"))
    if url.startswith("s3://"):
        bucket, _, prefix = url.removeprefix("s3://").partition("/")
        return S3BlobStore(bucket, prefix, client=client)
    if url.startswith("gs://"):
        bucket, _, prefix = url.removeprefix("gs://").partition("/")
        return GCSBlobStore(bucket, prefix, client=client)
    if "://" in url:
        scheme = url.split("://", 1)[0]
        raise ConfigError(
            f"Blob storage '{scheme}://' is not supported. Set MODELSURE_BLOB_URL to a folder "
            "path, an s3:// address or a gs:// address."
        )
    return LocalBlobStore(url)
