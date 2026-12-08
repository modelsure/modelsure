"""Who is calling the app API. One function, :meth:`Auth.principal`, answers it for every route.

Self-hosted ModelSure has one organisation and one local admin, and no sign-in: whoever can reach
the server is the admin. So by default it only answers this machine. To open it to other
machines, set ``MODELSURE_ADMIN_TOKEN``; browsers then sign in once by opening
``http://host:4000/?token=<token>``, which swaps the token for a cookie.

ModelSure Cloud needs real sign-in. That is a :class:`SignInProvider` plugged into
:class:`Auth`, named by the ``sign_in_provider`` setting (``MODELSURE_SIGN_IN_PROVIDER``) as
``<module>:<factory>`` and loaded by :func:`load_sign_in_provider`. Until one is configured,
Cloud refuses app API calls with a plain 501 rather than letting anyone in. Ingest keys are
separate and authenticate ``/ingest/v1`` on their own.
"""

from __future__ import annotations

import hmac
import importlib
import ipaddress
from dataclasses import dataclass
from typing import Protocol
from urllib.parse import urlencode

from fastapi import HTTPException, Request
from fastapi.responses import RedirectResponse, Response

from modelsure.config import ConfigError, DeploymentMode, Settings
from modelsure.store import DEFAULT_ORG, Store

COOKIE = "modelsure_admin"
LOCAL_HOSTS = frozenset({"localhost", "127.0.0.1", "::1", "[::1]"})


@dataclass(frozen=True)
class Principal:
    """The organisation and member a request acts for. ``handle`` is what the audit log shows."""

    org_id: str
    handle: str
    name: str
    email: str | None
    role: str


LOCAL_ADMIN = Principal(
    org_id=DEFAULT_ORG, handle="admin", name="Local admin", email=None, role="admin"
)


class SignInProvider(Protocol):
    """A sign-in system for ModelSure Cloud (email links, Google, SAML …).

    Return the principal for a signed-in request, or ``None`` when the request carries no valid
    session. The provider owns its cookies and routes; :class:`Auth` only asks this question.
    A provider may also offer:

    * ``router()``: its own routes, mounted by ``create_app``. Keep them under ``/auth/``, which
      the web app never claims as a page.
    * ``before_page(request)``: a response for a page request instead of the page, such as a
      redirect to the log-in page; ``None`` serves the page.
    * ``methods``: the ways of signing in it offers (``"github"``, ``"google"``), handed to the
      web app so its log-in page shows a button for each. A button goes to
      ``/auth/<method>/start?intent=create|log_in&next=<path>``; ``POST /auth/sign-out`` is the
      app's Log out.
    """

    def principal(self, request: Request) -> Principal | None: ...


def load_sign_in_provider(spec: str, settings: Settings, store: Store) -> SignInProvider | None:
    """Build the sign-in named by ``spec``, ``"<module>:<factory>"``.

    ``factory(settings, store)`` is called once at start and returns the provider, or ``None``
    when its own configuration is absent (Cloud then answers 501, as with no provider). Anything
    wrong with the name, the import or the factory is a :class:`ConfigError` saying which.
    """
    module_name, _, attribute = spec.partition(":")
    if not module_name or not attribute:
        raise ConfigError(
            f"MODELSURE_SIGN_IN_PROVIDER is {spec!r}; write it as <module>:<factory>, for "
            "example my_company.sign_in:create."
        )
    try:
        module = importlib.import_module(module_name)
    except ImportError as error:
        raise ConfigError(
            f"MODELSURE_SIGN_IN_PROVIDER names {module_name!r}, which cannot be imported "
            f"({error}). Install the package that provides it."
        ) from error
    factory = getattr(module, attribute, None)
    if not callable(factory):
        raise ConfigError(
            f"MODELSURE_SIGN_IN_PROVIDER names {attribute!r} in {module_name}, which has no "
            "such function."
        )
    provider = factory(settings, store)
    if provider is None:
        return None
    if not callable(getattr(provider, "principal", None)):
        raise ConfigError(
            f"{spec} did not return a sign-in provider (an object with a principal(request) "
            "method)."
        )
    return provider  # type: ignore[no-any-return]


def _is_loopback(host: str | None) -> bool:
    if not host:
        return False
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return host == "localhost"


def _host_name(request: Request) -> str:
    host = request.headers.get("host", "")
    if host.startswith("["):
        return host.split("]", 1)[0] + "]"
    return host.rsplit(":", 1)[0] if host.count(":") == 1 else host


class Auth:
    """Resolves the :class:`Principal` for app API requests, per deployment mode."""

    def __init__(self, settings: Settings, provider: SignInProvider | None = None) -> None:
        self.settings = settings
        self.provider = provider

    @property
    def cloud(self) -> bool:
        return self.settings.deployment is DeploymentMode.CLOUD

    def principal(self, request: Request) -> Principal:
        """The caller, or an :class:`HTTPException` that says what to do instead."""
        if self.cloud:
            return self._cloud_principal(request)
        if self._token_ok(request):
            return LOCAL_ADMIN
        # A web page elsewhere could point its own domain at 127.0.0.1 (DNS rebinding);
        # the Host header gives that away, so only plain local names are let in.
        client = request.client.host if request.client else None
        if _is_loopback(client) and _host_name(request) in LOCAL_HOSTS:
            return LOCAL_ADMIN
        if self.settings.admin_token:
            raise HTTPException(
                401,
                "Sign in first: open this server's address with ?token=<your admin token> once, "
                "or send 'Authorization: Bearer <admin token>'.",
                headers={"WWW-Authenticate": "Bearer"},
            )
        raise HTTPException(
            403,
            "This ModelSure server only answers requests from its own machine. To use it from "
            "elsewhere, set MODELSURE_ADMIN_TOKEN on the server and sign in with that token.",
        )

    def _cloud_principal(self, request: Request) -> Principal:
        if self.provider is None:
            raise HTTPException(
                501,
                "Sign-in is not configured on this server, so the app cannot be used yet. "
                "ModelSure Cloud needs a sign-in provider (MODELSURE_SIGN_IN_PROVIDER); for a "
                "single team, run it self-hosted (MODELSURE_DEPLOYMENT=self_hosted).",
            )
        found = self.provider.principal(request)
        if found is None:
            raise HTTPException(401, "Your session has ended. Sign in again.")
        return found

    def _token_ok(self, request: Request) -> bool:
        expected = self.settings.admin_token
        if not expected:
            return False
        header = request.headers.get("authorization", "")
        offered = header[7:].strip() if header.lower().startswith("bearer ") else None
        offered = offered or request.cookies.get(COOKIE)
        return (
            offered is not None
            and offered != ""
            and hmac.compare_digest(offered.encode(), expected.encode())
        )

    def before_page(self, request: Request) -> Response | None:
        """Answer a page request before the app is served: the provider's redirects on Cloud,
        the admin-token swap self-hosted. ``None`` serves the page."""
        if self.cloud:
            hook = getattr(self.provider, "before_page", None)
            return hook(request) if hook is not None else None
        return self.token_sign_in(request)

    def token_sign_in(self, request: Request) -> Response | None:
        """Handle ``?token=…`` on a page URL: set the sign-in cookie, drop the token from the URL.

        Returns ``None`` when the URL carries no token, so the page is served as usual.
        """
        token = request.query_params.get("token")
        expected = self.settings.admin_token
        if token is None or self.cloud or not expected:
            return None
        if not hmac.compare_digest(token.encode(), expected.encode()):
            raise HTTPException(401, "That admin token is not right. Check MODELSURE_ADMIN_TOKEN.")
        rest = {k: v for k, v in request.query_params.items() if k != "token"}
        target = request.url.path + (f"?{urlencode(rest)}" if rest else "")
        response = RedirectResponse(target, status_code=303)
        response.set_cookie(
            COOKIE,
            token,
            httponly=True,
            samesite="strict",
            secure=request.url.scheme == "https",
            max_age=60 * 60 * 24 * 30,
        )
        return response
