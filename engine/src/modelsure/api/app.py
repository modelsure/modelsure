"""The server behind ``modelsure serve``: web app, app API, ingest and health in one process.

``create_app`` is the only entry point; ``MODELSURE_MODE`` decides what else runs beside it
(the CLI starts a worker thread in ``all`` mode). Ingest is mounted here in ``all`` mode so one
port is enough on a laptop; split deployments run ``modelsure ingest`` separately.
"""

from __future__ import annotations

import logging
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from modelsure import __version__
from modelsure.api.auth import Auth, SignInProvider
from modelsure.api.static import APP_DIR, app_available, create_static_router
from modelsure.api.v1 import capabilities, create_v1_router
from modelsure.config import Mode, Settings
from modelsure.health import create_health_router
from modelsure.ingest.router import create_ingest_router, quiet_telemetry
from modelsure.store import Store

log = logging.getLogger("modelsure.api")


def create_app(
    settings: Settings,
    store: Store,
    *,
    app_dir: Path = APP_DIR,
    sign_in: SignInProvider | None = None,
) -> FastAPI:
    """The FastAPI app for ``settings`` on an open ``store`` (the caller closes it)."""
    app = FastAPI(
        title="ModelSure",
        version=__version__,
        docs_url=None,
        redoc_url=None,
        openapi_url="/api/v1/openapi.json",
        **quiet_telemetry(),
    )
    auth = Auth(settings, sign_in)
    app.include_router(create_health_router(store))
    if settings.mode is Mode.ALL:
        app.include_router(create_ingest_router(store, settings))
    app.include_router(create_v1_router(settings, store, auth))
    app.include_router(
        create_static_router(
            app_dir,
            config={"data": "http", "capabilities": capabilities(settings)},
            before_page=auth.token_sign_in,
        )
    )
    install_error_handlers(app)
    if not app_available(app_dir):
        log.warning("The web app is not built into this package; serving the API only.")
    return app


def install_error_handlers(app: FastAPI) -> None:
    """Every error is ``{"ok": false, "error": "<one plain sentence>"}``, never a stack trace."""

    @app.exception_handler(HTTPException)
    async def plain_errors(_: Request, error: HTTPException) -> JSONResponse:
        return JSONResponse(
            {"ok": False, "error": error.detail},
            status_code=error.status_code,
            headers=error.headers,
        )

    @app.exception_handler(RequestValidationError)
    async def invalid_input(_: Request, error: RequestValidationError) -> JSONResponse:
        problems = "; ".join(
            f"{'.'.join(str(p) for p in item['loc'][1:]) or 'body'}: {item['msg']}"
            for item in error.errors()
        )
        return JSONResponse({"ok": False, "error": f"Invalid request ({problems})."}, 422)
