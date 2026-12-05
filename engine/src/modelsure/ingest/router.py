"""HTTP endpoints that receive copies of LLM traffic.

Mount :func:`create_ingest_router` in any FastAPI app, or run :func:`create_ingest_app` on its
own (``MODELSURE_MODE=ingest`` / ``modelsure ingest``) so a traffic spike can never slow down
the app. Every endpoint takes ``Authorization: Bearer <ingest key>`` (see
:func:`create_ingest_router` for the one exception). Every reply counts what happened:
``accepted``, ``kept_in_full``, ``skipped`` with ``skipped_reasons``, and ``rejected``.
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
from fastapi.responses import JSONResponse, Response

from modelsure import __version__
from modelsure.config import DeploymentMode, Settings
from modelsure.health import create_health_router
from modelsure.ingest.formats import (
    RecentCalls,
    decode_protobuf,
    parse_litellm_batch,
    parse_native,
    parse_otlp_batch,
)
from modelsure.ingest.formats.litellm import SKIPPED_NOT_A_CHAT
from modelsure.ingest.record import Parsed, RecordError
from modelsure.ingest.service import IngestResult, IngestService
from modelsure.store import DEFAULT_ORG, Store

_LOOPBACK = {"127.0.0.1", "::1", "localhost"}
OTLP_ALIASES = ("/v1/traces", "/otlp/v1/traces")
"""Where OpenTelemetry exporters post by default, served as well as ``/ingest/v1/traces``."""


def _unauthorised(detail: str) -> HTTPException:
    return HTTPException(status_code=401, detail=detail, headers={"WWW-Authenticate": "Bearer"})


async def _read_body(request: Request, limit: int) -> bytes:
    """Read a body, gunzipping if needed, without ever holding more than ``limit`` bytes."""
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
            decoder = zlib.decompressobj(wbits=47 if encoding == "gzip" else 15)
            data = decoder.decompress(data, limit + 1)
        except (zlib.error, gzip.BadGzipFile) as error:
            raise HTTPException(400, f"Body is not valid {encoding}.") from error
        if len(data) > limit:
            raise HTTPException(413, f"Decompressed body is larger than {limit} bytes.")
    return data


def _json(data: bytes) -> Any:
    try:
        return json.loads(data)
    except ValueError as error:
        raise HTTPException(400, "Body is not valid JSON.") from error


def _is_protobuf(request: Request) -> bool:
    return "protobuf" in request.headers.get("content-type", "").lower()


def _counts_headers(result: IngestResult) -> dict[str, str]:
    """The same counts as headers, on every ingest reply (an OTLP body must stay OTLP)."""
    return {
        "X-ModelSure-Accepted": str(result.accepted),
        "X-ModelSure-Kept-In-Full": str(result.bodies_kept),
        "X-ModelSure-Skipped": str(sum(result.skipped.values())),
        "X-ModelSure-Rejected": str(len(result.rejected)),
    }


def create_ingest_router(store: Store, settings: Settings) -> APIRouter:
    """The ``/ingest/v1`` routes, plus ``/v1/traces`` and ``/otlp/v1/traces``, bound to one store.

    Every route needs ``Authorization: Bearer <ingest key>``, except that a self-hosted install
    takes traffic from this machine (loopback) without one unless
    ``ingest.allow_keyless_localhost`` is off. Cloud always needs a key.
    """
    service = IngestService(store, settings)
    recent = RecentCalls()
    router = APIRouter(tags=["ingest"])
    limit = settings.ingest.max_request_bytes
    keyless_local = (
        settings.ingest.allow_keyless_localhost
        and settings.deployment is DeploymentMode.SELF_HOSTED
    )

    async def org_from_key(
        request: Request,
        authorization: Annotated[str | None, Header()] = None,
    ) -> str:
        if not authorization or not authorization.lower().startswith("bearer "):
            client = request.client.host if request.client else ""
            if keyless_local and client in _LOOPBACK:
                return DEFAULT_ORG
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
        request: Request, org_id: str, parsed: Parsed, kind: str, default_name: str
    ) -> IngestResult:
        name = request.headers.get("x-modelsure-source") or default_name
        result = await run_in_threadpool(service.ingest, org_id, kind, name, parsed.records)
        result.rejected = parsed.problems + result.rejected
        result.skipped.update(parsed.skipped)
        return result

    def parse(parser: Callable[[Any], Parsed], payload: Any) -> Parsed:
        try:
            return parser(payload)
        except RecordError as error:
            raise HTTPException(400, str(error)) from error

    @router.post("/ingest/v1/requests")
    async def ingest_requests(request: Request, org_id: str = org) -> JSONResponse:
        """ModelSure native format, as sent by the SDKs."""
        payload = _json(await _read_body(request, limit))
        parsed = parse(_native, payload)
        result = await accept(request, org_id, parsed, "sdk-init", "sdk")
        return JSONResponse({"ok": True, **result.as_dict()}, headers=_counts_headers(result))

    async def ingest_traces(request: Request, org_id: str = org) -> Response:
        """OTLP/HTTP, JSON or protobuf. Replies with an OTLP ``ExportTraceServiceResponse`` in
        the same encoding; JSON replies also carry ModelSure's counts, and both carry them as
        ``X-ModelSure-*`` headers."""
        data = await _read_body(request, limit)
        protobuf = _is_protobuf(request)
        payload = _protobuf(data) if protobuf else _json(data)
        parsed = parse(lambda body: parse_otlp_batch(body, recent), payload)
        result = await accept(request, org_id, parsed, "otlp", "otlp")
        headers = _counts_headers(result)
        if protobuf:
            return Response(
                _otlp_protobuf_reply(result),
                media_type="application/x-protobuf",
                headers=headers,
            )
        body: dict[str, Any] = {}
        if result.rejected:
            body["partialSuccess"] = {
                "rejectedSpans": len(result.rejected),
                "errorMessage": "; ".join(result.rejected[:5]),
            }
        return JSONResponse({**body, "modelsure": result.as_dict()}, headers=headers)

    for path in ("/ingest/v1/traces", *OTLP_ALIASES):
        router.add_api_route(path, ingest_traces, methods=["POST"], include_in_schema=False)

    @router.post("/ingest/v1/litellm")
    async def ingest_litellm(request: Request, org_id: str = org) -> JSONResponse:
        """A LiteLLM ``generic_api`` callback batch of ``StandardLoggingPayload`` objects."""
        payload = _json(await _read_body(request, limit))
        parsed = parse(_litellm, payload)
        result = await accept(request, org_id, parsed, "litellm-callback", "litellm")
        return JSONResponse({"ok": True, **result.as_dict()}, headers=_counts_headers(result))

    @router.get("/ingest/v1/ping")
    async def ping(org_id: str = org) -> dict[str, Any]:
        """Lets an installer check its key and endpoint before sending real traffic."""
        return {"ok": True, "org": org_id, "region": settings.region}

    return router


def _protobuf(data: bytes) -> dict[str, Any]:
    try:
        return decode_protobuf(data)
    except RecordError as error:
        raise HTTPException(400, str(error)) from error


def _native(payload: Any) -> Parsed:
    records, problems = parse_native(payload)
    return Parsed(records, problems)


def _litellm(payload: Any) -> Parsed:
    records, problems, skipped = parse_litellm_batch(payload)
    parsed = Parsed(records, problems)
    parsed.skip(SKIPPED_NOT_A_CHAT, skipped)
    return parsed


def _otlp_protobuf_reply(result: IngestResult) -> bytes:
    from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
        ExportTraceServiceResponse,
    )

    reply = ExportTraceServiceResponse()
    if result.rejected:
        reply.partial_success.rejected_spans = len(result.rejected)
        reply.partial_success.error_message = "; ".join(result.rejected[:5])
    encoded: bytes = reply.SerializeToString()
    return encoded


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
