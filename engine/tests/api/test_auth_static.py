"""Who the app API lets in, and how the built app is served."""

from __future__ import annotations

from pathlib import Path

from fastapi import Request
from fastapi.testclient import TestClient

from modelsure.api.app import create_app
from modelsure.api.auth import COOKIE, Principal
from modelsure.config import DeploymentMode, Settings
from modelsure.store import DEFAULT_ORG, Store

from .conftest import LOCAL

ELSEWHERE = ("203.0.113.7", 50123)


def make(
    settings: Settings,
    store: Store,
    app_dir: Path,
    *,
    client: tuple[str, int] = LOCAL,
    base_url: str = "http://localhost:4000",
    **changes: object,
) -> TestClient:
    app = create_app(settings.model_copy(update=changes), store, app_dir=app_dir)
    return TestClient(app, base_url=base_url, client=client)


# ---- self-hosted sign-in ---------------------------------------------------------------


def test_same_machine_is_let_in(client: TestClient) -> None:
    assert client.get("/api/v1/get-session").status_code == 200


def test_other_machines_are_refused_without_a_token(
    settings: Settings, store: Store, app_dir: Path
) -> None:
    with make(settings, store, app_dir, client=ELSEWHERE) as c:
        response = c.get("/api/v1/get-session")
    assert response.status_code == 403
    assert response.json() == {"ok": False, "error": response.json()["error"]}
    assert "MODELSURE_ADMIN_TOKEN" in response.json()["error"]


def test_dns_rebinding_is_refused(settings: Settings, store: Store, app_dir: Path) -> None:
    """A page on another domain that resolves to 127.0.0.1 still names its own host."""
    with make(settings, store, app_dir, base_url="http://attacker.example:4000") as c:
        assert c.get("/api/v1/get-session").status_code == 403


def test_token_as_bearer_and_as_cookie(settings: Settings, store: Store, app_dir: Path) -> None:
    with make(settings, store, app_dir, client=ELSEWHERE, admin_token="s3cret-token") as c:
        assert c.get("/api/v1/get-session").status_code == 401
        bad = c.get("/api/v1/get-session", headers={"authorization": "Bearer nope"})
        assert bad.status_code == 401
        good = c.get("/api/v1/get-session", headers={"authorization": "Bearer s3cret-token"})
        assert good.status_code == 200

        wrong = c.get("/?token=nope", follow_redirects=False)
        assert wrong.status_code == 401
        signed = c.get("/settings?token=s3cret-token&tab=budget", follow_redirects=False)
        assert signed.status_code == 303
        assert signed.headers["location"] == "/settings?tab=budget"
        cookie = signed.headers["set-cookie"]
        assert f"{COOKIE}=" in cookie and "HttpOnly" in cookie and "SameSite=strict" in cookie
        assert c.cookies.get(COOKIE) == "s3cret-token"
        assert c.get("/api/v1/get-session").status_code == 200


def test_cross_site_form_posts_are_refused(client: TestClient) -> None:
    response = client.post(
        "/api/v1/save-preferences",
        content="detail=detailed",
        headers={"content-type": "application/x-www-form-urlencoded"},
    )
    assert response.status_code == 415
    assert "JSON" in response.json()["error"]


# ---- Cloud -----------------------------------------------------------------------------


def test_cloud_without_sign_in_says_so(settings: Settings, store: Store, app_dir: Path) -> None:
    with make(settings, store, app_dir, deployment=DeploymentMode.CLOUD) as c:
        response = c.get("/api/v1/get-session")
        assert response.status_code == 501
        assert "Sign-in is not configured" in response.json()["error"]
        # The app itself still loads, so it can show that sentence.
        assert c.get("/").status_code == 200


class OneUser:
    def __init__(self) -> None:
        self.user = Principal(
            org_id=DEFAULT_ORG,
            handle="meera",
            name="Meera",
            email="meera@example.com",
            role="admin",
        )

    def principal(self, request: Request) -> Principal | None:
        return self.user if request.headers.get("x-test-session") == "ok" else None


def test_cloud_with_a_sign_in_provider(settings: Settings, store: Store, app_dir: Path) -> None:
    cloud = settings.model_copy(update={"deployment": DeploymentMode.CLOUD})
    app = create_app(cloud, store, app_dir=app_dir, sign_in=OneUser())
    with TestClient(app, base_url="http://localhost:4000", client=ELSEWHERE) as c:
        assert c.get("/api/v1/get-session").status_code == 401
        ok = c.get("/api/v1/get-session", headers={"x-test-session": "ok"})
        assert ok.status_code == 200, ok.text
        assert ok.json()["member"]["handle"] == "meera"


# ---- the built app ---------------------------------------------------------------------


def test_pages_get_the_config_and_are_not_cached(client: TestClient) -> None:
    for path in ("/", "/sources/workloads/triage"):
        page = client.get(path)
        assert page.status_code == 200
        assert page.headers["content-type"].startswith("text/html")
        assert "no-cache" in page.headers["cache-control"]
        assert '<script id="modelsure-config" type="application/json">' in page.text
        assert '"data": "http"' in page.text or '"data":"http"' in page.text


def test_hashed_assets_are_cached_for_good(client: TestClient) -> None:
    asset = client.get("/assets/index-abc123.js")
    assert asset.status_code == 200
    assert "immutable" in asset.headers["cache-control"]
    icon = client.get("/favicon.svg")
    assert icon.status_code == 200 and "immutable" not in icon.headers["cache-control"]


def test_unknown_api_paths_answer_json(client: TestClient) -> None:
    for path in ("/api/v1/no-such-method", "/api/elsewhere", "/healthz/extra", "/assets/gone.js"):
        response = client.get(path)
        assert response.status_code == 404, path
        assert response.json()["ok"] is False, path


def test_paths_cannot_leave_the_app_folder(client: TestClient, app_dir: Path) -> None:
    (app_dir.parent / "secrets.txt").write_text("TOP-SECRET-VALUE")
    for path in ("/../secrets.txt", "/%2e%2e/secrets.txt", "/assets/%2e%2e/%2e%2e/secrets.txt"):
        response = client.get(path)
        assert "TOP-SECRET-VALUE" not in response.text, path


def test_no_build_explains_how_to_build(settings: Settings, store: Store, tmp_path: Path) -> None:
    with make(settings, store, tmp_path / "missing") as c:
        page = c.get("/")
    assert page.status_code == 200
    assert "build-app" in page.text
    assert c.get("/healthz").status_code == 200
