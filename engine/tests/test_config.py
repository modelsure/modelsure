"""Settings come from defaults, then the YAML file, then the environment."""

from __future__ import annotations

from pathlib import Path

import pytest

from modelsure.config import ConfigError, DeploymentMode, Mode, Settings, load_settings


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


def _load(tmp_path: Path, text: str) -> Settings:
    config = tmp_path / "modelsure.yaml"
    config.write_text(text, encoding="utf-8")
    return load_settings(config, env={})


def test_no_endpoint_never_falls_back_to_a_public_one(tmp_path: Path) -> None:
    settings = load_settings(env={"MODELSURE_DATA_DIR": str(tmp_path)})
    with pytest.raises(ConfigError, match="No endpoint is configured") as raised:
        settings.endpoint()
    assert "endpoints:" in str(raised.value) and "first endpoint listed is the default" in str(
        raised.value
    )
    with pytest.raises(ConfigError, match="No endpoint is configured"):
        settings.endpoint_for("gpt-6-luna")


def test_the_first_endpoint_is_the_default_unless_one_is_named_default(tmp_path: Path) -> None:
    two = (
        "endpoints:\n"
        "  - {name: gateway, base_url: 'http://proxy:4000/v1'}\n"
        "  - {name: gpu, base_url: 'http://gpu:8000/v1', kind: vllm, models: [gemma4:31b]}\n"
    )
    settings = _load(tmp_path, two)
    assert settings.endpoint().name == "gateway"
    assert settings.endpoint_for("gemma4:31b").name == "gpu"
    assert settings.endpoint_for("gpt-6-luna").name == "gateway"
    assert settings.endpoint_for("gpt-6-luna", "gpu").name == "gpu"
    named = _load(tmp_path, two + "  - {name: default, base_url: 'http://d:1/v1'}\n")
    assert named.endpoint().name == "default"


def test_unknown_keys_get_did_you_mean_and_a_docs_link(tmp_path: Path) -> None:
    with pytest.raises(ConfigError) as raised:
        _load(tmp_path, "endpoints:\n  - {name: g, base_url: 'http://g/v1', kidn: vllm}\n")
    message = str(raised.value)
    assert "endpoints.0.kidn: not a setting (did you mean 'kind'?)" in message
    assert "https://modelsure.dev/docs/config/modelsure-yaml" in message
    assert "Traceback" not in message


def test_documented_settings_are_accepted(tmp_path: Path) -> None:
    settings = _load(
        tmp_path,
        "data_dir: ~/modelsure-data\n"
        "endpoints:\n"
        "  - name: azure\n"
        "    base_url: https://example.openai.azure.com/openai/v1\n"
        "    kind: azure-openai\n"
        "    rpm: 60\n"
        "    tpm: 100000\n"
        "    deployments: {chat-prod: gpt-4o-mini}\n"
        "judge:\n"
        "  models: [{model: fake-judge, family: initech}]\n"
        "cost:\n"
        "  cloud_commits: [azure_macc]\n"
        "  provider_discounts_pct: {Azure: 12}\n"
        "workloads:\n"
        "  group_by: tags.tenant_id\n"
        "  billing: {strict: true, latency_slo_total_ms: 2000, merge_into: support}\n",
    )
    assert settings.data_dir == Path("~/modelsure-data").expanduser()
    endpoint = settings.endpoint()
    assert (endpoint.rpm, endpoint.tpm, endpoint.billing_host) == (60, 100000, "azure")
    assert endpoint.request_model("gpt-4o-mini") == "chat-prod"
    assert settings.judge.models[0].provider == "initech"
    assert settings.cost.committed_hosts == {"azure"}
    assert settings.cost.discount("azure") == pytest.approx(0.12)
    billing = settings.workloads.get("billing")
    assert billing is not None
    assert (billing.critical, billing.max_total_ms, billing.merge_into) == (True, 2000, "support")
    assert settings.workloads.group_by == ["tags.tenant_id"]


def test_a_self_hosted_endpoint_is_told_apart(tmp_path: Path) -> None:
    settings = _load(
        tmp_path,
        "endpoints:\n"
        "  - {name: gpu, base_url: 'http://gpu:8000/v1', kind: vllm}\n"
        "  - {name: box, base_url: 'http://box:8000/v1', self_hosted: true}\n"
        "  - {name: gw, base_url: 'http://localhost:4000/v1', kind: litellm}\n",
    )
    assert [e.is_self_hosted for e in settings.endpoints] == [True, True, False]
