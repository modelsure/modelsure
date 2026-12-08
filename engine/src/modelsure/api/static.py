"""Serving the built web app from inside the Python package.

The React app in ``app/`` is built once and copied to ``modelsure/api/static/`` by
``node scripts/build-app.mjs``, so the wheel carries it and ``uvx modelsure`` needs no Node.
Files under ``assets/`` have content hashes in their names and are cached for a year; every
other path is the single page (``index.html``), never cached, so a new release shows at once.

The page learns where its data comes from through one small JSON block added here
(``<script id="modelsure-config">``): ``{"data": "http", "capabilities": {...}}`` reads this
server's API; ``{"data": "fixture"}`` plays the demo scenarios bundled in the app.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, Response

APP_DIR = Path(__file__).parent / "static"

IMMUTABLE = "public, max-age=31536000, immutable"
NO_CACHE = "no-cache"
# Paths that belong to the server, never to the single page: an unknown one is a plain 404.
_SERVER_PREFIXES = ("api/", "auth/", "ingest/", "healthz")

BUILD_HINT = (
    "The web app is not built into this copy of ModelSure. The API is running at /api/v1. "
    "From a clone of the repository, build it with:\n\n"
    "    pnpm install && node scripts/build-app.mjs\n\n"
    "then start 'modelsure serve' again."
)


def app_available(directory: Path = APP_DIR) -> bool:
    return (directory / "index.html").is_file()


def _index_html(directory: Path, config: dict[str, Any]) -> str:
    html = (directory / "index.html").read_text(encoding="utf-8")
    payload = json.dumps(config, separators=(",", ":")).replace("</", "<\\/")
    tag = f'<script id="modelsure-config" type="application/json">{payload}</script>'
    return html.replace("</head>", f"  {tag}\n  </head>", 1) if "</head>" in html else tag + html


def create_static_router(
    directory: Path = APP_DIR,
    *,
    config: dict[str, Any],
    before_page: Callable[[Request], Response | None] | None = None,
) -> APIRouter:
    """A catch-all ``GET`` route serving ``directory``, with the single-page fallback.

    ``config`` is handed to the page as JSON. Include this router after every other one.
    ``before_page`` may answer a page request itself (the admin token sign-in does this) by
    returning a response instead of ``None``.
    """
    router = APIRouter()
    root = directory.resolve()
    built = app_available(root)
    index = _index_html(root, config) if built else None

    def page(request: Request) -> Response:
        if before_page is not None:
            early = before_page(request)
            if early is not None:
                return early
        if index is None:
            return Response(
                BUILD_HINT, media_type="text/plain", headers={"Cache-Control": NO_CACHE}
            )
        return HTMLResponse(index, headers={"Cache-Control": NO_CACHE})

    @router.api_route("/{path:path}", methods=["GET", "HEAD"], include_in_schema=False)
    async def serve(path: str, request: Request) -> Response:
        if path.startswith(_SERVER_PREFIXES):
            raise HTTPException(404, f"Nothing at /{path}.")
        if built and path and path != "index.html":
            candidate = (root / path).resolve()
            if candidate.is_relative_to(root) and candidate.is_file():
                cache = IMMUTABLE if path.startswith("assets/") else NO_CACHE
                return FileResponse(candidate, headers={"Cache-Control": cache})
            if path.startswith("assets/"):
                raise HTTPException(
                    404, f"Nothing at /{path}. Reload the page to get the latest app."
                )
        return page(request)

    return router
