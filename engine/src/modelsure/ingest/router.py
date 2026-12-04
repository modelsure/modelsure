"""HTTP endpoints that receive copies of LLM traffic.

Mount :func:`create_ingest_router` in any FastAPI app, or run :func:`create_ingest_app` on its
own (``MODELSURE_MODE=ingest`` / ``modelsure ingest``) so a traffic spike can never slow down
the app. Every endpoint takes ``Authorization: Bearer <ingest key>``.
"""

from __future__ import annotations

import gzip
import inspect
import json
import zlib
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from typing import Annotated, Any

from fastapi import APIRouter, Depends, FastAPI, Header, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

from modelsure import __version__
from modelsure.config import Settings
from modelsure.health import create_health_router
from modelsure.ingest.formats import parse_litellm, parse_native, parse_otlp
from modelsure.ingest.record import RecordError, RequestRecord
from modelsure.ingest.service import IngestResult, IngestService
from modelsure.store import DEFAULT_ORG, Store

Parser = Callable[[Any], tuple[list[RequestRecord], list[str]]]


def _unauthorised(detail: str) -> HTTPException:
    return HTTPException(status_code=401, detail=detail, headers={"WWW-Authenticate": "Bearer"})


async def _read_json(request: Request, limit: int) -> Any:
    """Read a JSON body, gunzipping if needed, without ever holding more than ``limit`` bytes."""
    raw = bytearray()
    async for chunk in request.stream():
        raw.extend(chunk)
        if len(raw) > limit:
            raise HTTPException(
                413, f"Request body is larger than {limit} bytes. Send smaller batches."
            )
    encoding = request.headers.get("content-encoding", "").lower()
    data = bytes(raw)
    if encoding in ("gzip", "deflate"):
        try:
            decoder = zlib.decompressobj(wbits=31 if encoding == "gzip" else 15)
            data = decoder.decompress(data, limit + 1)
        except (zlib.error, gzip.BadGzipFile) as error:
            raise HTTPException(400, f"Body is not valid {encoding}.") from error
        if len(data) > limit:
            raise HTTPException(413, f"Decompressed body is larger than {limit} bytes.")
    try:
        return json.loads(data)
    except ValueError as error:
        raise HTTPException(400, "Body is not valid JSON.") from error


def create_ingest_router(store: Store, settings: Settings) -> APIRouter:
    """The ``/ingest/v1`` routes, bound to one store."""
    service = IngestService(store, settings)
    router = APIRouter(prefix="/ingest/v1", tags=["ingest"])
    limit = settings.ingest.max_request_bytes

    async def org_from_key(
        authorization: Annotated[str | None, Header()] = None,
    ) -> str:
        if not authorization or not authorization.lower().startswith("bearer "):
            raise _unauthorised(
                "Missing ingest key. Send 'Authorization: Bearer <key>'; create one with "
                "'modelsure keys create'."
            )
        key = authorization.split(" ", 1)[1].strip()
        if settings.ingest_token and key == settings.ingest_token:
            return DEFAULT_ORG
        org_id = await run_in_threadpool(store.resolve_ingest_key, key)
        if org_id is None:
            raise _unauthorised("This ingest key is not valid or has been revoked.")
        return org_id

    org = Depends(org_from_key)

    async def accept(
        request: Request, org_id: str, parser: Parser, kind: str, default_name: str
    ) -> IngestResult:
        payload = await _read_json(request, limit)
        try:
            records, problems = parser(payload)
        except RecordError as error:
            raise HTTPException(400, str(error)) from error
        name = request.headers.get("x-modelsure-source") or default_name
        result = await run_in_threadpool(service.ingest, org_id, kind, name, records)
        result.rejected = problems + result.rejected
        return result

    @router.post("/requests")
    async def ingest_requests(request: Request, org_id: str = org) -> dict[str, Any]:
        """ModelSure native format, as sent by the SDKs."""
        result = await accept(request, org_id, parse_native, "sdk-init", "sdk")
        return {"ok": True, **result.as_dict()}

    @router.post("/traces")
    async def ingest_traces(request: Request, org_id: str = org) -> dict[str, Any]:
        """OTLP/HTTP JSON. Replies with an OTLP ``ExportTraceServiceResponse``."""
        content_type = request.headers.get("content-type", "")
        if "protobuf" in content_type:
            raise HTTPException(
                415,
                "Send OTLP as JSON: set OTEL_EXPORTER_OTLP_PROTOCOL=http/json on the exporter.",
            )
        result = await accept(request, org_id, parse_otlp, "otlp", "otlp")
        if not result.rejected:
            return {}
        return {
            "partialSuccess": {
                "rejectedSpans": len(result.rejected),
                "errorMessage": "; ".join(result.rejected[:5]),
            }
        }

    @router.post("/litellm")
    async def ingest_litellm(request: Request, org_id: str = org) -> dict[str, Any]:
        """A LiteLLM ``generic_api`` callback batch of ``StandardLoggingPayload`` objects."""
        result = await accept(request, org_id, parse_litellm, "litellm-callback", "litellm")
        return {"ok": True, **result.as_dict()}

    @router.get("/ping")
    async def ping(org_id: str = org) -> dict[str, Any]:
        """Lets an installer check its key and endpoint before sending real traffic."""
        return {"ok": True, "org": org_id, "region": settings.region}

    return router


def quiet_telemetry() -> dict[str, Any]:
    """FastAPI arguments that turn off its built-in OpenTelemetry instrumentation.

    ModelSure receives other people's traces; it should not add spans of its own to whatever
    tracer the process happens to have. Older FastAPI releases have no such option.
    """
    if "telemetry" not in inspect.signature(FastAPI.__init__).parameters:
        return {}
    return {"telemetry": {"tracing": False, "metrics": False, "logs": False}}


def create_ingest_app(settings: Settings, store: Store | None = None) -> FastAPI:
    """A small app with only the ingest routes and a health check."""
    owned = store is None
    active = store or Store.open(settings)

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        yield
        if owned:
            active.close()

    app = FastAPI(
        title="ModelSure ingest",
        version=__version__,
        docs_url=None,
        redoc_url=None,
        lifespan=lifespan,
        **quiet_telemetry(),
    )
    app.include_router(create_ingest_router(active, settings))
    app.include_router(create_health_router(active))

    @app.exception_handler(HTTPException)
    async def plain_errors(_: Request, error: HTTPException) -> JSONResponse:
        return JSONResponse(
            {"ok": False, "error": error.detail},
            status_code=error.status_code,
            headers=error.headers,
        )

    return app
