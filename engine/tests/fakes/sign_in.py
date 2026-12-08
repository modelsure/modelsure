"""A sign-in provider for tests, loaded the way Cloud loads its own: ``fakes.sign_in:create``."""

from __future__ import annotations

from fastapi import APIRouter, Request
from fastapi.responses import RedirectResponse, Response

from modelsure.api.auth import Principal
from modelsure.config import Settings
from modelsure.store import DEFAULT_ORG, Store

COOKIE = "fake_session"
MEERA = Principal(
    org_id=DEFAULT_ORG, handle="meera", name="Meera", email="meera@example.com", role="admin"
)


class FakeSignIn:
    """Signed in when the ``fake_session`` cookie says ``meera``; ``/auth/fake/start`` sets it."""

    methods = ("github",)

    def __init__(self, settings: Settings, store: Store) -> None:
        self.settings = settings
        self.store = store

    def principal(self, request: Request) -> Principal | None:
        return MEERA if request.cookies.get(COOKIE) == "meera" else None

    def before_page(self, request: Request) -> Response | None:
        if request.url.path == "/login" or self.principal(request):
            return None
        return RedirectResponse("/login", status_code=303)

    def router(self) -> APIRouter:
        router = APIRouter(prefix="/auth")

        @router.get("/fake/start")
        def start() -> Response:
            response = RedirectResponse("/", status_code=303)
            response.set_cookie(COOKIE, "meera", httponly=True)
            return response

        return router


def create(settings: Settings, store: Store) -> FakeSignIn:
    return FakeSignIn(settings, store)


def minimal(settings: Settings, store: Store) -> object:
    """Only ``principal``: no routes, no page hook, no methods."""

    class Minimal:
        def principal(self, request: Request) -> Principal | None:
            return MEERA if request.headers.get("x-test-session") == "ok" else None

    return Minimal()


def unconfigured(settings: Settings, store: Store) -> FakeSignIn | None:
    """A provider whose own settings are missing."""
    return None if settings.deployment else FakeSignIn(settings, store)


def not_a_provider(settings: Settings, store: Store) -> object:
    return object()


NOT_CALLABLE = "just a string"
