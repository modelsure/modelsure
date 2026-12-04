"""``modelsure demo``: the app on its bundled demo scenarios, with no setup and no network.

The demo is the same built app ``modelsure serve`` ships, told to play the scenarios it carries
instead of calling the API. Nothing is read from or written to a data folder, and nothing leaves
the machine.
"""

from __future__ import annotations

import errno
import socket
import threading
import webbrowser

import click
from fastapi import FastAPI

from modelsure import __version__
from modelsure.api.app import install_error_handlers
from modelsure.api.static import APP_DIR, BUILD_HINT, app_available, create_static_router
from modelsure.ingest.router import quiet_telemetry


def create_demo_app() -> FastAPI:
    """The web app alone, in demo mode."""
    app = FastAPI(
        title="ModelSure demo", version=__version__, docs_url=None, redoc_url=None,
        openapi_url=None, **quiet_telemetry(),
    )  # fmt: skip
    app.include_router(create_static_router(APP_DIR, config={"data": "fixture"}))
    install_error_handlers(app)
    return app


def _port_free(host: str, port: int) -> bool:
    with socket.socket(socket.AF_INET6 if ":" in host else socket.AF_INET) as probe:
        try:
            probe.bind((host, port))
        except OSError as error:
            if error.errno == errno.EADDRINUSE:
                return False
            raise
    return True


@click.command()
@click.option("--host", default="127.0.0.1", show_default=True, help="Address to listen on.")
@click.option("--port", default=4100, show_default=True, type=int, help="Port to listen on.")
@click.option("--open/--no-open", "open_browser", default=True, help="Open the demo in a browser.")
def demo(host: str, port: int, open_browser: bool) -> None:
    """Explore ModelSure on demo data: no setup, no keys, nothing leaves this machine."""
    if not app_available():
        raise click.ClickException(BUILD_HINT.replace("modelsure serve", "modelsure demo"))
    if not _port_free(host, port):
        raise click.ClickException(f"Port {port} is in use. Pick another with --port.")

    import uvicorn

    url = f"http://{'localhost' if host in ('127.0.0.1', '::1') else host}:{port}"
    click.echo(f"ModelSure demo on {url}  (demo data; press Ctrl-C to stop)")
    if open_browser:
        # Open once the server is listening, not before, so the first page load succeeds.
        opener = threading.Timer(0.8, webbrowser.open, args=(url,))
        opener.daemon = True
        opener.start()
    uvicorn.run(create_demo_app(), host=host, port=port, log_level="warning")
