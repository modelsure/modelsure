"""``GET /healthz``: is this process up and can it reach its database?

Every mode that serves HTTP mounts this router (the ingest app does, and the API app should), so
load balancers and container platforms can use one path everywhere.
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from sqlalchemy import text

from modelsure import __version__
from modelsure.store import Store

log = logging.getLogger("modelsure.health")


def create_health_router(store: Store) -> APIRouter:
    """A router with ``GET /healthz``: 200 when the database answers, 503 when it does not."""
    router = APIRouter()

    def database_ok() -> bool:
        try:
            with store.engine.connect() as conn:
                conn.execute(text("SELECT 1"))
        except Exception:
            log.warning("health check: database unreachable", exc_info=True)
            return False
        return True

    @router.get("/healthz", include_in_schema=False)
    async def healthz() -> Any:
        ok = await asyncio.to_thread(database_ok)
        body = {"ok": ok, "version": __version__, "database": "ok" if ok else "unreachable"}
        return JSONResponse(body, status_code=200 if ok else 503)

    return router
