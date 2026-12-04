"""Settings, read from the environment and an optional ``modelsure.yaml``.

Precedence, lowest first: built-in defaults, the YAML file, then environment variables. The
common deployment knobs have short names (``MODELSURE_DATABASE_URL``); any nested key can be set
with a double underscore path (``MODELSURE_INGEST__MAX_BODY_BYTES=131072``).

Secrets never live here: endpoints name the environment variable that holds their key.
"""

from __future__ import annotations

import os
from collections.abc import Mapping
from enum import StrEnum
from pathlib import Path
from typing import Any

import yaml
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

ENV_PREFIX = "MODELSURE_"
CONFIG_FILENAME = "modelsure.yaml"


class ConfigError(Exception):
    """The configuration could not be read. The message says which setting and why."""


class Mode(StrEnum):
    """Which parts of ModelSure this process runs."""

    ALL = "all"
    API = "api"
    INGEST = "ingest"
    WORKER = "worker"


class DeploymentMode(StrEnum):
    """Where this installation runs. Matches ``DeploymentMode`` in ``fixtures/types.ts``."""

    SELF_HOSTED = "self_hosted"
    CLOUD = "cloud"
    HYBRID_VPC = "hybrid_vpc"


class _Section(BaseModel):
    model_config = ConfigDict(extra="forbid")


class IngestSettings(_Section):
    """What is kept from incoming traffic. Defaults follow docs/13 §2.4."""

    body_sample_rate: float = Field(0.05, ge=0, le=1)
    max_bodies_per_workload_per_day: int = Field(200, ge=0)
    max_body_bytes: int = Field(262_144, ge=1024)
    max_request_bytes: int = Field(32 * 1024 * 1024, ge=1024)
    edge_sampling: bool = True
    # Days request text is kept, snapped up to 1, 7, 14, 30, 60 or 90. 0 deletes it as soon as a
    # benchmark has been frozen from it. An organisation's own setting overrides this.
    retention_days: int = Field(30, ge=0, le=90)


class EndpointSettings(_Section):
    """An OpenAI-compatible endpoint: a LiteLLM proxy, OpenRouter, vLLM or a provider API."""

    name: str
    base_url: str
    api_key_env: str | None = None
    max_concurrency: int = Field(8, ge=1)
    timeout_s: float = Field(120.0, gt=0)


class JudgeModelSettings(_Section):
    """A model that may be used as the AI judge. ``provider`` is looked up when omitted."""

    model: str
    endpoint: str = "default"
    provider: str | None = None
    open_weight: bool | None = None


class JudgeSettings(_Section):
    models: list[JudgeModelSettings] = Field(default_factory=list)
    cloud_trial_judge_opt_in: bool = False


class BenchSettings(_Section):
    cases: int = Field(250, ge=1)
    min_cases: int = Field(20, ge=1)
    noise_floor_cases: int = Field(50, ge=0)


class StatsSettings(_Section):
    ci_level: float = Field(0.95, gt=0.5, lt=1)
    fdr_q: float = Field(0.05, gt=0, lt=1)
    margin_pts: float = Field(5.0, gt=0)
    critical_margin_pts: float = Field(2.0, gt=0)
    bootstrap_samples: int = Field(2000, ge=200)


class BudgetSettings(_Section):
    """Testing budget defaults. An organisation's saved budget overrides these."""

    monthly_usd: float | None = Field(None, ge=0)
    max_run_usd: float = Field(25.0, ge=0)
    early_stop: bool = True


class WorkerSettings(_Section):
    concurrency: int = Field(2, ge=1)
    poll_interval_s: float = Field(1.0, gt=0)
    heartbeat_timeout_s: float = Field(300.0, gt=0)
    max_attempts: int = Field(3, ge=1)
    shutdown_grace_s: float = Field(30.0, ge=0)


class ServerSettings(_Section):
    host: str = "127.0.0.1"
    port: int = Field(4000, ge=1, le=65535)
    ingest_port: int = Field(4318, ge=1, le=65535)


class PriceOverride(_Section):
    input: float = Field(ge=0)
    output: float = Field(ge=0)


class Settings(_Section):
    """Everything a ModelSure process needs to know. Build it with :func:`load_settings`."""

    data_dir: Path = Path("~/.modelsure")
    database_url: str | None = None
    blob_url: str | None = None
    mode: Mode = Mode.ALL
    region: str | None = None
    deployment: DeploymentMode = DeploymentMode.SELF_HOSTED
    engine: str = "baseline"
    ingest_token: str | None = None
    # Lets the app and API answer requests from other machines. Without it, only this machine
    # (localhost) may use them; ingest keys are separate and unaffected.
    admin_token: str | None = None
    ingest: IngestSettings = Field(default_factory=IngestSettings)
    endpoints: list[EndpointSettings] = Field(default_factory=list)
    judge: JudgeSettings = Field(default_factory=JudgeSettings)
    bench: BenchSettings = Field(default_factory=BenchSettings)
    stats: StatsSettings = Field(default_factory=StatsSettings)
    budget: BudgetSettings = Field(default_factory=BudgetSettings)
    worker: WorkerSettings = Field(default_factory=WorkerSettings)
    server: ServerSettings = Field(default_factory=ServerSettings)
    prices: dict[str, PriceOverride] = Field(default_factory=dict)

    @field_validator("data_dir")
    @classmethod
    def _expand(cls, value: Path) -> Path:
        return value.expanduser()

    @property
    def resolved_database_url(self) -> str:
        """The database URL, defaulting to SQLite inside the data directory."""
        return self.database_url or f"sqlite:///{self.data_dir / 'modelsure.db'}"

    @property
    def resolved_blob_url(self) -> str:
        """Where request bodies and benchmarks are written, defaulting to the data directory."""
        return self.blob_url or str(self.data_dir / "blobs")

    def endpoint(self, name_or_url: str | None) -> EndpointSettings:
        """Find a configured endpoint by name, or describe an ad-hoc one given as a URL."""
        if name_or_url and "://" in name_or_url:
            for configured in self.endpoints:
                if configured.base_url.rstrip("/") == name_or_url.rstrip("/"):
                    return configured
            return EndpointSettings(name=name_or_url, base_url=name_or_url)
        wanted = name_or_url or "default"
        for configured in self.endpoints:
            if configured.name == wanted:
                return configured
        if wanted == "default":
            return _default_endpoint()
        known = ", ".join(e.name for e in self.endpoints) or "none"
        raise ConfigError(
            f"No endpoint named '{wanted}'. Configured endpoints: {known}. "
            "Add it under 'endpoints:' in modelsure.yaml or pass a URL instead."
        )


def _default_endpoint() -> EndpointSettings:
    """The endpoint used when none is configured: whatever ``OPENAI_BASE_URL`` points at."""
    return EndpointSettings(
        name="default",
        base_url=os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1"),
        api_key_env="OPENAI_API_KEY",
    )


_SHORT_ENV = {
    "DATA_DIR": "data_dir",
    "DATABASE_URL": "database_url",
    "BLOB_URL": "blob_url",
    "MODE": "mode",
    "REGION": "region",
    "DEPLOYMENT": "deployment",
    "ENGINE": "engine",
    "INGEST_TOKEN": "ingest_token",
    "ADMIN_TOKEN": "admin_token",
}


def load_settings(
    config_path: Path | str | None = None,
    env: Mapping[str, str] | None = None,
) -> Settings:
    """Build settings from defaults, the YAML file (if any) and the environment.

    The YAML file is ``config_path`` when given, else ``MODELSURE_CONFIG``, else
    ``./modelsure.yaml``, else ``<data dir>/modelsure.yaml``. A missing file is fine unless it
    was named explicitly.
    """
    environ = os.environ if env is None else env
    raw: dict[str, Any] = {}
    explicit = config_path or environ.get(f"{ENV_PREFIX}CONFIG")
    path = _find_config_file(explicit, environ)
    if path is not None:
        raw = _read_yaml(path)
    elif explicit:
        raise ConfigError(f"Config file {explicit} does not exist.")

    for suffix, key in _SHORT_ENV.items():
        value = environ.get(f"{ENV_PREFIX}{suffix}")
        if value:
            raw[key] = value
    for name, value in environ.items():
        if name.startswith(ENV_PREFIX) and "__" in name:
            _set_path(raw, name[len(ENV_PREFIX) :].lower().split("__"), value)

    try:
        return Settings.model_validate(raw)
    except ValidationError as error:
        problems = "; ".join(
            f"{'.'.join(str(p) for p in item['loc'])}: {item['msg']}" for item in error.errors()
        )
        raise ConfigError(f"Invalid settings ({problems}).") from error


def _find_config_file(explicit: str | Path | None, environ: Mapping[str, str]) -> Path | None:
    if explicit:
        candidate = Path(explicit).expanduser()
        return candidate if candidate.is_file() else None
    local = Path.cwd() / CONFIG_FILENAME
    if local.is_file():
        return local
    data_dir = Path(environ.get(f"{ENV_PREFIX}DATA_DIR", "~/.modelsure")).expanduser()
    in_data_dir = data_dir / CONFIG_FILENAME
    return in_data_dir if in_data_dir.is_file() else None


def _read_yaml(path: Path) -> dict[str, Any]:
    try:
        loaded = yaml.safe_load(path.read_text(encoding="utf-8"))
    except yaml.YAMLError as error:
        raise ConfigError(f"{path} is not valid YAML: {error}") from error
    if loaded is None:
        return {}
    if not isinstance(loaded, dict):
        raise ConfigError(f"{path} must contain a mapping of settings at the top level.")
    return loaded


def _set_path(target: dict[str, Any], path: list[str], value: str) -> None:
    node = target
    for key in path[:-1]:
        child = node.get(key)
        if not isinstance(child, dict):
            child = {}
            node[key] = child
        node = child
    node[path[-1]] = value
