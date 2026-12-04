"""Settings come from defaults, then the YAML file, then the environment."""

from __future__ import annotations

from pathlib import Path

import pytest

from modelsure.config import ConfigError, DeploymentMode, Mode, load_settings


def test_defaults(tmp_path: Path) -> None:
    settings = load_settings(env={"MODELSURE_DATA_DIR": str(tmp_path)})
    assert settings.mode is Mode.ALL and settings.deployment is DeploymentMode.SELF_HOSTED
    assert settings.resolved_database_url == f"sqlite:///{tmp_path / 'modelsure.db'}"
    assert settings.resolved_blob_url == str(tmp_path / "blobs")
    assert settings.ingest.max_bodies_per_workload_per_day == 200
    assert settings.ingest.body_sample_rate == 0.05
    assert (settings.stats.margin_pts, settings.stats.critical_margin_pts) == (5, 2)


def test_yaml_then_environment(tmp_path: Path) -> None:
    config = tmp_path / "modelsure.yaml"
    config.write_text("ingest:\n  max_body_bytes: 100000\nregion: us\n", encoding="utf-8")
    settings = load_settings(
        config,
        env={
            "MODELSURE_REGION": "eu",
            "MODELSURE_MODE": "worker",
            "MODELSURE_INGEST__MAX_BODIES_PER_WORKLOAD_PER_DAY": "50",
            "MODELSURE_DATABASE_URL": "postgresql://db/modelsure",
        },
    )
    assert settings.region == "eu" and settings.mode is Mode.WORKER
    assert settings.ingest.max_body_bytes == 100000
    assert settings.ingest.max_bodies_per_workload_per_day == 50
    assert settings.resolved_database_url == "postgresql://db/modelsure"


def test_bad_values_name_the_setting(tmp_path: Path) -> None:
    with pytest.raises(ConfigError, match=r"ingest.body_sample_rate"):
        load_settings(
            env={"MODELSURE_DATA_DIR": str(tmp_path), "MODELSURE_INGEST__BODY_SAMPLE_RATE": "2"}
        )
    with pytest.raises(ConfigError, match="does not exist"):
        load_settings(tmp_path / "missing.yaml")


def test_endpoints_by_name_or_url(tmp_path: Path) -> None:
    config = tmp_path / "modelsure.yaml"
    config.write_text(
        "endpoints:\n"
        "  - {name: gateway, base_url: 'http://proxy:4000/v1', api_key_env: PROXY_KEY}\n",
        encoding="utf-8",
    )
    settings = load_settings(config, env={})
    assert settings.endpoint("gateway").api_key_env == "PROXY_KEY"
    assert settings.endpoint("http://proxy:4000/v1").name == "gateway"
    assert settings.endpoint("http://other/v1").base_url == "http://other/v1"
    with pytest.raises(ConfigError, match="Configured endpoints: gateway"):
        settings.endpoint("missing")
