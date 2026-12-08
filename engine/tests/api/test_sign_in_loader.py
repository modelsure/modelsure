"""Cloud sign-in is a plug-in: ``MODELSURE_SIGN_IN_PROVIDER=<module>:<factory>``."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from fakes.sign_in import COOKIE, FakeSignIn
from modelsure.api.app import create_app
from modelsure.api.auth import load_sign_in_provider
from modelsure.config import ConfigError, DeploymentMode, Settings, load_settings
from modelsure.store import Store

ELSEWHERE = ("203.0.113.7", 50123)


def cloud(settings: Settings, provider: str | None) -> Settings:
    return settings.model_copy(
        update={"deployment": DeploymentMode.CLOUD, "sign_in_provider": provider}
    )


def test_the_setting_comes_from_the_environment(tmp_path: Path) -> None:
    loaded = load_settings(
        env={
            "MODELSURE_DATA_DIR": str(tmp_path),
            "MODELSURE_SIGN_IN_PROVIDER": "my_company.sign_in:create",
        }
    )
    assert loaded.sign_in_provider == "my_company.sign_in:create"


def test_loader_builds_the_provider(settings: Settings, store: Store) -> None:
    provider = load_sign_in_provider("fakes.sign_in:create", settings, store)
    assert isinstance(provider, FakeSignIn)
    assert provider.settings is settings and provider.store is store


@pytest.mark.parametrize(
    ("spec", "says"),
    [
        ("fakes.sign_in", "<module>:<factory>"),
        (":create", "<module>:<factory>"),
        ("no_such_package.sign_in:create", "cannot be imported"),
        ("fakes.sign_in:missing", "no such function"),
        ("fakes.sign_in:NOT_CALLABLE", "no such function"),
        ("fakes.sign_in:not_a_provider", "did not return a sign-in provider"),
    ],
)
def test_loader_says_what_is_wrong(settings: Settings, store: Store, spec: str, says: str) -> None:
    with pytest.raises(ConfigError, match=says):
        load_sign_in_provider(spec, settings, store)


def test_cloud_without_a_provider_still_answers_501(
    settings: Settings, store: Store, app_dir: Path
) -> None:
    with TestClient(create_app(cloud(settings, None), store, app_dir=app_dir)) as c:
        response = c.get("/api/v1/get-session")
        assert response.status_code == 501
        assert "MODELSURE_SIGN_IN_PROVIDER" in response.json()["error"]


def test_an_unconfigured_provider_answers_501(
    settings: Settings, store: Store, app_dir: Path
) -> None:
    app = create_app(cloud(settings, "fakes.sign_in:unconfigured"), store, app_dir=app_dir)
    with TestClient(app) as c:
        assert c.get("/api/v1/get-session").status_code == 501


def test_a_bad_setting_stops_the_server(settings: Settings, store: Store, app_dir: Path) -> None:
    with pytest.raises(ConfigError, match="cannot be imported"):
        create_app(cloud(settings, "no_such_package:create"), store, app_dir=app_dir)


def test_cloud_uses_the_named_provider(settings: Settings, store: Store, app_dir: Path) -> None:
    app = create_app(cloud(settings, "fakes.sign_in:create"), store, app_dir=app_dir)
    with TestClient(app, base_url="http://app.example", client=ELSEWHERE) as c:
        assert c.get("/api/v1/get-session").status_code == 401
        # The provider's page hook runs before the app is served.
        assert c.get("/settings", follow_redirects=False).headers["location"] == "/login"
        page = c.get("/login")
        assert page.status_code == 200
        assert '"signIn":["github"]' in page.text
        # Its routes are mounted, and a session it sets lets the browser in.
        assert c.get("/auth/fake/start", follow_redirects=False).status_code == 303
        assert c.cookies.get(COOKIE) == "meera"
        session = c.get("/api/v1/get-session")
        assert session.status_code == 200, session.text
        assert session.json()["member"]["handle"] == "meera"
        assert c.get("/settings").status_code == 200
        # Paths under /auth/ that no provider route answers are never the app's pages.
        assert c.get("/auth/nothing-here").status_code == 404


def test_a_provider_with_only_principal(settings: Settings, store: Store, app_dir: Path) -> None:
    app = create_app(cloud(settings, "fakes.sign_in:minimal"), store, app_dir=app_dir)
    with TestClient(app, client=ELSEWHERE) as c:
        assert c.get("/api/v1/get-session").status_code == 401
        assert c.get("/api/v1/get-session", headers={"x-test-session": "ok"}).status_code == 200
        page = c.get("/settings")
        assert page.status_code == 200
        assert '"signIn":[]' in page.text


def test_self_hosted_ignores_the_setting(settings: Settings, store: Store, app_dir: Path) -> None:
    self_hosted = settings.model_copy(update={"sign_in_provider": "no_such_package:create"})
    with TestClient(create_app(self_hosted, store, app_dir=app_dir)) as c:
        assert c.get("/api/v1/get-session").status_code in (200, 403)
