"""Settings, read from the environment and an optional ``modelsure.yaml``.

Precedence, lowest first: built-in defaults, the YAML file, then environment variables. The
common deployment knobs have short names (``MODELSURE_DATABASE_URL``); any nested key can be set
with a double underscore path (``MODELSURE_INGEST__MAX_BODY_BYTES=131072``).

Secrets never live here: endpoints name the environment variable that holds their key.
"""

from __future__ import annotations

import difflib
import os
import re
from collections.abc import Mapping
from enum import StrEnum
from pathlib import Path
from typing import Any, Literal, get_args, get_origin

import yaml
from pydantic import (
    AliasChoices,
    BaseModel,
    ConfigDict,
    Field,
    ValidationError,
    field_validator,
    model_validator,
)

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
    # On a self-hosted install, traffic from this machine (loopback) may come without a key.
    # Never in Cloud, and never from another address.
    allow_keyless_localhost: bool = True
    # What is masked besides secrets, which are always masked: any of "payment", "contact",
    # "government_ids", "network". See engine/README.md for the exact list.
    mask: list[str] = Field(default_factory=lambda: ["payment", "contact", "government_ids"])
    # Your own patterns, name to regular expression; a match becomes <NAME_1>.
    mask_patterns: dict[str, str] = Field(default_factory=dict)


#: Ways an endpoint can be described. Every one of them speaks the OpenAI chat API; the kind only
#: helps ModelSure guess where the model is billed and whether it runs on your own servers.
ENDPOINT_KINDS = (
    "openai-compatible", "openai", "litellm", "vllm", "ollama", "openrouter", "azure-openai",
    "fireworks", "together", "groq",
)  # fmt: skip
#: Kinds documented elsewhere that need a gateway in front, with what to do instead.
_GATEWAY_KINDS = {
    "bedrock-converse": "Amazon Bedrock",
    "bedrock": "Amazon Bedrock",
    "vertex": "Vertex AI",
    "gemini": "the Gemini API",
    "anthropic": "the Anthropic API",
}
#: Where a model is billed, as the model feed names it.
HOSTS = (
    "provider_api", "azure", "bedrock", "vertex", "openrouter", "fireworks", "together", "groq",
    "nvidia", "hugging_face", "self_hosted",
)  # fmt: skip
_KIND_HOST = {
    "openrouter": "openrouter",
    "azure-openai": "azure",
    "fireworks": "fireworks",
    "together": "together",
    "groq": "groq",
    "vllm": "self_hosted",
    "ollama": "self_hosted",
}
_URL_HOST = (
    ("openrouter.ai", "openrouter"),
    ("fireworks.ai", "fireworks"),
    ("together.xyz", "together"),
    ("together.ai", "together"),
    ("groq.com", "groq"),
    ("openai.azure.com", "azure"),
    ("azure.com", "azure"),
    ("bedrock", "bedrock"),
    ("aiplatform.googleapis.com", "vertex"),
    ("api.openai.com", "provider_api"),
    ("api.anthropic.com", "provider_api"),
    ("generativelanguage.googleapis.com", "provider_api"),
)
_CLOUD_HOST = {"azure": "azure", "aws": "bedrock", "gcp": "vertex"}
Cloud = Literal["azure", "aws", "gcp", "oci", "ibm", "on_premise"]
CloudCommit = Literal["aws_edp", "azure_macc", "gcp_cud", "none"]
#: The host a cloud commitment pays for.
COMMIT_HOST = {"aws_edp": "bedrock", "azure_macc": "azure", "gcp_cud": "vertex"}


class SelfHostingCost(_Section):
    """What your own GPUs cost, turned into a price per million tokens.

    ``usd per million tokens = gpu_usd_per_hour × 1,000,000 / (3,600 × tokens_per_second)``,
    where ``tokens_per_second`` is the measured throughput of the whole deployment at your usual
    load, input and output tokens together. Every token is charged at that one rate.
    """

    gpu_usd_per_hour: float = Field(gt=0)
    tokens_per_second: float = Field(gt=0)

    @property
    def usd_per_million_tokens(self) -> float:
        return self.gpu_usd_per_hour * 1_000_000 / (3600 * self.tokens_per_second)


class EndpointSettings(_Section):
    """An OpenAI-compatible endpoint: a LiteLLM proxy, OpenRouter, vLLM or a provider API."""

    name: str
    base_url: str
    api_key_env: str | None = None
    kind: str = "openai-compatible"
    #: Models on your own servers have no list price: they stay unpriced until ``prices:`` or
    #: ``self_hosting:`` says what they cost. Defaults to true for kind vllm and ollama.
    self_hosted: bool | None = None
    cloud: Cloud | None = None
    host: str | None = None
    models: list[str] = Field(default_factory=list)
    #: Deployment name to model id, for Azure OpenAI and other per-deployment hosts.
    deployments: dict[str, str] = Field(default_factory=dict)
    max_concurrency: int = Field(8, ge=1)
    rpm: int | None = Field(None, ge=1)
    tpm: int | None = Field(None, ge=1)
    timeout_s: float = Field(120.0, gt=0)
    self_hosting: SelfHostingCost | None = None

    @field_validator("kind")
    @classmethod
    def _known_kind(cls, value: str) -> str:
        kind = value.strip().lower().replace("_", "-")
        if kind in _GATEWAY_KINDS:
            raise ValueError(
                f"ModelSure calls models through OpenAI-compatible endpoints and cannot call "
                f"{_GATEWAY_KINDS[kind]} directly yet. Put a LiteLLM proxy in front of it and use "
                "kind: litellm with the proxy's base_url"
            )
        if kind not in ENDPOINT_KINDS:
            raise ValueError(f"must be one of {', '.join(ENDPOINT_KINDS)}")
        return kind

    @field_validator("host")
    @classmethod
    def _known_host(cls, value: str | None) -> str | None:
        if value is not None and value not in HOSTS:
            raise ValueError(f"must be one of {', '.join(HOSTS)}")
        return value

    @property
    def is_self_hosted(self) -> bool:
        if self.self_hosted is not None:
            return self.self_hosted
        return self.self_hosting is not None or _KIND_HOST.get(self.kind) == "self_hosted"

    @property
    def billing_host(self) -> str | None:
        """Where models on this endpoint are billed, as the model feed names hosts.

        ``self_hosted`` for your own servers; ``None`` when it cannot be told (a LiteLLM proxy
        routes to many hosts, so the model's own prefix decides there).
        """
        if self.is_self_hosted:
            return "self_hosted"
        if self.host:
            return self.host
        if self.kind in _KIND_HOST:
            return _KIND_HOST[self.kind]
        if self.cloud in _CLOUD_HOST:
            return _CLOUD_HOST[self.cloud]
        url = self.base_url.lower()
        return next((host for marker, host in _URL_HOST if marker in url), None)

    def serves(self, model: str) -> bool:
        """Whether this endpoint says it serves ``model`` (in ``models:`` or ``deployments:``)."""
        wanted = _plain(model)
        names = (*self.models, *self.deployments, *self.deployments.values())
        return any(_plain(name) == wanted for name in names)

    def model_for(self, name: str) -> str:
        """The model id behind a deployment name, or ``name`` itself."""
        for deployment, model in self.deployments.items():
            if deployment.lower() == name.strip().lower():
                return model
        return name

    def request_model(self, model: str) -> str:
        """What to send as ``model`` in the request: the deployment name when one is mapped."""
        for deployment, mapped in self.deployments.items():
            if _plain(mapped) == _plain(model) or deployment.lower() == model.strip().lower():
                return deployment
        return model


def _plain(model: str) -> str:
    return model.strip().lower()


class JudgeModelSettings(_Section):
    """A model that may be used as the AI judge. ``provider`` is looked up when omitted.

    ``family`` is accepted as another name for ``provider``: the judge must come from a different
    family (maker) than both models it compares.
    """

    model: str
    endpoint: str = "default"
    provider: str | None = Field(None, validation_alias=AliasChoices("provider", "family"))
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


class CostSettings(_Section):
    """What your provider bills really look like.

    ``cloud_commits`` names the cloud spending commitments you have (Azure MACC, AWS EDP, Google
    CUD). With ``commitments_only``, plans and the recommended model only use models billed through
    one of them. ``provider_discounts_pct`` takes a negotiated discount off list prices, by host
    or maker: ``{azure: 15, anthropic: 10}``.
    """

    cloud_commits: list[CloudCommit] = Field(default_factory=list)
    commitments_only: bool = False
    provider_discounts_pct: dict[str, float] = Field(default_factory=dict)

    @field_validator("provider_discounts_pct")
    @classmethod
    def _percentages(cls, value: dict[str, float]) -> dict[str, float]:
        for name, pct in value.items():
            if not 0 <= pct < 100:
                raise ValueError(f"{name}: a discount is a percentage from 0 to 99")
        return {k.lower(): v for k, v in value.items()}

    @property
    def committed_hosts(self) -> set[str]:
        return {COMMIT_HOST[c] for c in self.cloud_commits if c in COMMIT_HOST}

    def discount(self, *names: str | None) -> float:
        """The discount, as a fraction, for the first of ``names`` (host, maker) that has one."""
        for name in names:
            if name and name.lower() in self.provider_discounts_pct:
                return self.provider_discounts_pct[name.lower()] / 100
        return 0.0


class SuggestionSettings(_Section):
    """Which models ModelSure may suggest. Empty ``allowed_hosts`` means any host."""

    allowed_hosts: list[str] = Field(default_factory=list)
    open_weight_only: bool = False

    @field_validator("allowed_hosts")
    @classmethod
    def _hosts(cls, value: list[str]) -> list[str]:
        unknown = [h for h in value if h not in HOSTS]
        if unknown:
            raise ValueError(f"unknown host {unknown[0]!r}; use one of {', '.join(HOSTS)}")
        return value


class WorkloadSettings(_Section):
    """Settings for one workload, keyed by its id under ``workloads:``.

    ``critical`` (or ``strict``) holds a switch to the stricter allowed drop. The speed limits put
    a visible flag beside the answer when a candidate is slower than the limit for its slowest
    5% of answers. ``merge_into`` folds this workload into another one.
    """

    critical: bool | None = Field(None, validation_alias=AliasChoices("critical", "strict"))
    max_first_token_ms: float | None = Field(
        None, gt=0, validation_alias=AliasChoices("max_first_token_ms", "latency_slo_ttft_ms")
    )
    max_total_ms: float | None = Field(
        None, gt=0, validation_alias=AliasChoices("max_total_ms", "latency_slo_total_ms")
    )
    merge_into: str | None = None
    description: str | None = None


_GROUP_BY = re.compile(r"^(?:workload|model|tags\.[A-Za-z0-9_.\-]+)$")


class WorkloadsSettings(_Section):
    """``workloads:`` in modelsure.yaml: per-workload settings, and an optional grouping key.

    Written as one mapping: ``group_by`` (``tags.tenant_id``, or a list of such keys) plus one
    entry per workload id.
    """

    group_by: list[str] = Field(default_factory=list)
    by_id: dict[str, WorkloadSettings] = Field(default_factory=dict)

    @model_validator(mode="before")
    @classmethod
    def _split(cls, raw: Any) -> Any:
        if not isinstance(raw, Mapping) or "by_id" in raw:
            return raw
        entries = dict(raw)
        group_by = entries.pop("group_by", [])
        if isinstance(group_by, str):
            group_by = [group_by]
        return {"group_by": group_by, "by_id": entries}

    @field_validator("group_by")
    @classmethod
    def _keys(cls, value: list[str]) -> list[str]:
        for key in value:
            if not _GROUP_BY.match(key):
                raise ValueError(
                    f"cannot group by {key!r}; use workload, model or tags.<name>, "
                    "for example tags.tenant_id"
                )
        return value

    def get(self, workload_id: str) -> WorkloadSettings:
        return self.by_id.get(workload_id) or WorkloadSettings()

    def merges(self) -> dict[str, str]:
        """Workload id to the id it is folded into."""
        return {w: s.merge_into for w, s in self.by_id.items() if s.merge_into}


class WorkerSettings(_Section):
    concurrency: int = Field(2, ge=1)
    poll_interval_s: float = Field(1.0, gt=0)
    heartbeat_timeout_s: float = Field(300.0, gt=0)
    max_attempts: int = Field(3, ge=1)
    # Cloud Run and Kubernetes give about 10 s between SIGTERM and SIGKILL. A run that has not
    # finished by then is handed back to the queue and picks up from its last saved case.
    shutdown_grace_s: float = Field(8.0, ge=0)


class ServerSettings(_Section):
    host: str = "127.0.0.1"
    port: int = Field(4000, ge=1, le=65535)
    ingest_port: int = Field(4318, ge=1, le=65535)


class PriceOverride(_Section):
    input: float = Field(ge=0)
    output: float = Field(ge=0)


class Settings(_Section):
    """Everything a ModelSure process needs to know. Build it with :func:`load_settings`."""

    model_config = ConfigDict(extra="forbid", validate_default=True)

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
    # Cloud only: the sign-in to use, as "<module>:<factory>" (see modelsure.api.auth). Without
    # one, a Cloud deployment refuses app API calls with a 501.
    sign_in_provider: str | None = None
    ingest: IngestSettings = Field(default_factory=IngestSettings)
    endpoints: list[EndpointSettings] = Field(default_factory=list)
    judge: JudgeSettings = Field(default_factory=JudgeSettings)
    bench: BenchSettings = Field(default_factory=BenchSettings)
    stats: StatsSettings = Field(default_factory=StatsSettings)
    budget: BudgetSettings = Field(default_factory=BudgetSettings)
    cost: CostSettings = Field(default_factory=CostSettings)
    suggestions: SuggestionSettings = Field(default_factory=SuggestionSettings)
    workloads: WorkloadsSettings = Field(default_factory=WorkloadsSettings)
    worker: WorkerSettings = Field(default_factory=WorkerSettings)
    server: ServerSettings = Field(default_factory=ServerSettings)
    #: USD per million tokens by model id, or ``model@endpoint`` for one endpoint only.
    prices: dict[str, PriceOverride] = Field(default_factory=dict)

    @field_validator("data_dir")
    @classmethod
    def _expand(cls, value: Path) -> Path:
        return value.expanduser()

    @field_validator("endpoints")
    @classmethod
    def _unique_names(cls, value: list[EndpointSettings]) -> list[EndpointSettings]:
        names = [e.name for e in value]
        repeated = sorted({n for n in names if names.count(n) > 1})
        if repeated:
            raise ValueError(f"endpoint names must be unique; {repeated[0]!r} appears twice")
        return value

    @property
    def resolved_database_url(self) -> str:
        """The database URL, defaulting to SQLite inside the data directory."""
        return self.database_url or f"sqlite:///{self.data_dir / 'modelsure.db'}"

    @property
    def resolved_blob_url(self) -> str:
        """Where request bodies and benchmarks are written, defaulting to the data directory."""
        return self.blob_url or str(self.data_dir / "blobs")

    def endpoint(self, name_or_url: str | None = None) -> EndpointSettings:
        """Find a configured endpoint by name, or describe an ad-hoc one given as a URL.

        With no name, the endpoint called ``default`` is used, else the first one listed. There is
        never an implicit public endpoint: with none configured this raises :class:`ConfigError`
        saying what to add, so no request text leaves for a place nobody chose.
        """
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
            if self.endpoints:
                return self.endpoints[0]
            raise ConfigError(NO_ENDPOINT)
        known = ", ".join(e.name for e in self.endpoints) or "none"
        raise ConfigError(
            f"No endpoint named '{wanted}'. Configured endpoints: {known}. "
            "Add it under 'endpoints:' in modelsure.yaml or pass a URL instead."
        )

    def endpoint_for(self, model: str, named: str | None = None) -> EndpointSettings:
        """The endpoint to call ``model`` on: ``named`` if given, else the first endpoint that
        lists the model under ``models:`` or ``deployments:``, else the default endpoint.
        """
        if named and named != "default":
            return self.endpoint(named)
        for configured in self.endpoints:
            if configured.serves(model):
                return configured
        return self.endpoint(named)


NO_ENDPOINT = (
    "No endpoint is configured, so ModelSure does not know where to send test calls. Add your "
    "gateway or provider under 'endpoints:' in modelsure.yaml, for example\n"
    "  endpoints:\n"
    "    - {name: gateway, base_url: 'http://localhost:4000/v1', api_key_env: LITELLM_API_KEY}\n"
    "or pass --endpoint with a URL. The first endpoint listed is the default."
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
    "SIGN_IN_PROVIDER": "sign_in_provider",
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
        raise ConfigError(describe_errors(error, path)) from error


DOCS_URL = "https://modelsure.dev/docs/config/modelsure-yaml"


def describe_errors(error: ValidationError, path: Path | None = None) -> str:
    """One readable message for every problem, with a "did you mean" for a misspelt key."""
    problems = []
    unknown = False
    for item in error.errors():
        loc = [p for p in item["loc"] if p != "by_id"]
        where = ".".join(str(p) for p in loc)
        if item["type"] == "extra_forbidden":
            unknown = True
            guess = difflib.get_close_matches(str(loc[-1]), _fields_at(loc), n=1, cutoff=0.6)
            hint = f" (did you mean '{guess[0]}'?)" if guess else ""
            problems.append(f"{where}: not a setting{hint}")
        else:
            message = str(item["msg"]).removeprefix("Value error, ")
            problems.append(f"{where}: {message}" if where else message)
    origin = f" in {path}" if path else ""
    text = f"Invalid settings{origin}: " + "; ".join(problems) + "."
    if unknown:
        text += f" Every setting is listed at {DOCS_URL}."
    return text


def _fields_at(loc: list[Any]) -> list[str]:
    """The setting names allowed beside the last part of ``loc``."""
    node: Any = Settings
    skip_key = False
    for part in loc[:-1]:
        if isinstance(part, int):
            continue
        if skip_key:
            skip_key = False
            continue
        if node is WorkloadsSettings:
            node, skip_key = WorkloadSettings, False
            continue
        is_section = isinstance(node, type) and issubclass(node, BaseModel)
        field = node.model_fields.get(part) if is_section else None
        if field is None:
            return []
        node, skip_key = _section_of(field.annotation)
    if not (isinstance(node, type) and issubclass(node, BaseModel)):
        return []
    names = []
    for name, field in node.model_fields.items():
        names.append(name)
        if isinstance(field.validation_alias, AliasChoices):
            names += [c for c in field.validation_alias.choices if isinstance(c, str)]
    return names


def _section_of(annotation: Any) -> tuple[Any, bool]:
    """The settings class inside ``list[X]``, ``dict[str, X]`` or ``X | None``, and whether the
    next part of a path is a free-form key (a dict key) to skip.
    """
    if isinstance(annotation, type) and issubclass(annotation, BaseModel):
        return annotation, False
    is_dict = get_origin(annotation) is dict
    for arg in get_args(annotation):
        found, _ = _section_of(arg)
        if found is not None:
            return found, is_dict
    return None, False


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
