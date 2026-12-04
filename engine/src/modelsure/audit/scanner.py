"""Find the model ids a repository uses, without reading any secret.

The scanner walks a folder, picks the files where model ids live (LiteLLM configs, `.env*`,
compose files, Kubernetes and Helm YAML, Terraform, Bicep and ARM templates, Python and JS/TS
source), splits each relevant line into id-shaped tokens and keeps the ones the model feed knows.
Tokens that look like a model id but are not in the feed are kept too, so the report can say so
instead of staying silent. Each hit carries the host its spelling or file names (Azure for Bicep
and `AZURE_OPENAI_*`, Bedrock for `anthropic.…-v1:0`), because hosts retire models on different
days.

It never follows symlinks, skips dependency and build folders and anything the root `.gitignore`
excludes, and never looks at the value of a variable or key whose name suggests a secret.
"""

from __future__ import annotations

import fnmatch
import os
import re
from collections.abc import Iterator, Mapping
from dataclasses import dataclass, field
from pathlib import Path

from modelsure.feed import Feed, Model, Resolution
from modelsure.providers.prices import guess_provider

SKIP_DIRS = frozenset(
    {
        ".git", ".hg", ".svn", "node_modules", ".venv", "venv", "dist", "build", "out",
        "__pycache__", ".tox", ".nox", ".mypy_cache", ".pytest_cache", ".ruff_cache", ".next",
        ".nuxt", ".turbo", ".cache", ".terraform", "site-packages", "vendor", "coverage",
    }
)  # fmt: skip
SOURCE_SUFFIXES = frozenset({".py", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"})
YAML_SUFFIXES = frozenset({".yaml", ".yml"})
MAX_FILE_BYTES = 1_000_000
#: Variables `--env` may look at: MODEL*, OPENAI_*, AZURE_OPENAI_*, AZURE_AI_*, BEDROCK_*,
#: VERTEX_* and GEMINI_*.
ENV_NAME = re.compile(
    r"^(?:MODEL|OPENAI_|AZURE_OPENAI_|AZURE_AI_|BEDROCK_|VERTEX_|GEMINI_)", re.IGNORECASE
)
#: The host a variable name implies.
_NAME_HOSTS = (("AZURE", "azure"), ("BEDROCK", "bedrock"), ("VERTEX", "vertex"))
#: ARM templates say where their schema lives; other JSON files are skipped.
_ARM_MARKER = "schema.management.azure.com"
#: Words on a line that say a model id is nearby, for ids the feed does not know.
_MODEL_CONTEXT = re.compile(r"model|deployment|engine|llm", re.IGNORECASE)
_NOT_A_MODEL = re.compile(
    r"^(?:v?\d[\d.]*|https?:.*|\d{4}-\d{2}-\d{2}.*|microsoft\..*|.*@\d.*|"
    r".*\.(?:py|ts|js|json|ya?ml|md|txt|html|css|png|svg|lock|toml|bicep))$",
    re.IGNORECASE,
)

_SECRET_NAME = re.compile(
    r"KEY|SECRET|TOKEN|PASSW|PWD|CREDENTIAL|AUTH|PRIVATE|COOKIE|SESSION|DSN|CONN|_URL$|_URI$",
    re.IGNORECASE,
)
_TOKEN = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:@/\-]*[A-Za-z0-9]")
_ENV_LINE = re.compile(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*)$")
_KEY_VALUE = re.compile(r"^\s*-?\s*[\"']?([A-Za-z_][\w.\-]*)[\"']?\s*[:=]\s*(.*)$")
_STRING = re.compile(r"\"((?:[^\"\\]|\\.)*)\"|'((?:[^'\\]|\\.)*)'|`([^`]*)`")
_LOCKFILES = frozenset({"pnpm-lock.yaml", "yarn.lock", "package-lock.json"})


@dataclass(frozen=True, slots=True)
class Hit:
    """One model id found at one place.

    `written` is the id as it appears, without any router prefix (`openai/`, `vertex_ai/`).
    `file` is a path relative to the scanned folder, or `env:NAME` for an environment variable.
    `kind` says what kind of file it was found in. `host` is where the model runs when the
    spelling, the file or the variable name says so (`azure`, `bedrock`, `vertex`, …).
    """

    written: str
    model: Model
    file: str
    line: int | None
    kind: str
    host: str | None = None


@dataclass(frozen=True, slots=True)
class Unknown:
    """A token that looks like a model id but is not in the model feed."""

    written: str
    file: str
    line: int | None
    suggestions: tuple[str, ...] = ()
    hint: str | None = None


@dataclass(frozen=True, slots=True)
class Scan:
    hits: list[Hit]
    files_scanned: int
    unknown: list[Unknown] = field(default_factory=list)


def file_kind(path: Path) -> str | None:
    """What sort of file this is for the audit, or None to skip it."""
    name = path.name.lower()
    if name.startswith(".env"):
        return "env"
    if name in _LOCKFILES:
        return None
    suffix = path.suffix.lower()
    if suffix in YAML_SUFFIXES:
        if "litellm" in name or name in ("config.yaml", "config.yml"):
            return "litellm"
        if name.startswith(("docker-compose", "compose")):
            return "compose"
        if name.startswith("values"):
            return "helm"
        return "yaml"
    if suffix in (".tf", ".tfvars") or name.endswith(".tf.json"):
        return "terraform"
    if suffix in (".bicep", ".bicepparam"):
        return "bicep"
    if suffix == ".json":
        return "json"  # kept only if it is an ARM template
    if suffix in SOURCE_SUFFIXES:
        return "source"
    return None


def scan(
    root: Path,
    feed: Feed,
    *,
    include_env: bool = False,
    environ: Mapping[str, str] | None = None,
    host: str | None = None,
) -> Scan:
    """Every model id under `root` (a folder or one file), in path and line order.

    With `include_env`, also the values of model-related environment variables (see `ENV_NAME`),
    unless the name suggests a secret. `host` says where every model found runs (`azure`,
    `bedrock`, …) when neither the spelling nor the file says so.
    """
    root = root.resolve()
    found = _Found(feed, host)
    files = 0
    base = root.parent if root.is_file() else root
    for path in [root] if root.is_file() else _walk(root):
        kind = file_kind(path)
        if kind is None:
            continue
        lines = _read_lines(path)
        if lines is None:
            continue
        if kind == "json":
            if not any(_ARM_MARKER in line for line in lines[:50]):
                continue
            kind = "arm"
        files += 1
        rel = path.relative_to(base).as_posix()
        file_host = "azure" if kind in ("bicep", "arm") else None
        for number, text in enumerate(lines, start=1):
            line_host = file_host or (_host_from_name(text) if kind == "env" else None)
            for token in _candidates(text, kind):
                found.add(token, text, rel, number, kind, line_host)
    if include_env:
        values = os.environ if environ is None else environ
        for name in sorted(values):
            if not ENV_NAME.match(name) or _SECRET_NAME.search(name):
                continue
            for token in _TOKEN.findall(values[name]):
                found.add(token, name, f"env:{name}", None, "environment", _host_from_name(name))
    return Scan(_dedupe(found.hits), files, _dedupe_unknown(found.unknown))


class _Found:
    """Sorts tokens into known models and unknown model-looking ids."""

    def __init__(self, feed: Feed, host: str | None) -> None:
        self.feed, self.host = feed, host
        self.hits: list[Hit] = []
        self.unknown: list[Unknown] = []

    def add(
        self,
        token: str,
        context: str,
        file: str,
        line: int | None,
        kind: str,
        implied_host: str | None,
    ) -> None:
        resolution = self.feed.resolve(token)
        model = resolution.model
        if model is not None:
            where = self.host or resolution.host or implied_host
            self.hits.append(Hit(_written(token, model), model, file, line, kind, where))
        elif looks_like_model(token, context, resolution):
            self.unknown.append(
                Unknown(token, file, line, resolution.suggestions[:3], resolution.hint)
            )


def looks_like_model(token: str, context: str, resolution: Resolution | None = None) -> bool:
    """Whether an unknown token is probably a model id: it names a known maker, or it sits on a
    line about models and is shaped like an id (letters, digits and a dash, dot or colon).
    """
    if resolution is not None and resolution.hint:
        return True
    if _NOT_A_MODEL.match(token) or len(token) > 100:
        return False
    has_letter = re.search(r"[a-z]", token, re.IGNORECASE) is not None
    if not has_letter or not re.search(r"\d", token) or not re.search(r"[-.:]", token):
        return False
    if guess_provider(token) is not None:
        return True
    return _MODEL_CONTEXT.search(context) is not None


def _host_from_name(name: str) -> str | None:
    upper = name.upper()
    return next((host for marker, host in _NAME_HOSTS if marker in upper), None)


def _walk(root: Path) -> Iterator[Path]:
    ignore = _GitIgnore.read(root / ".gitignore")
    for current, dirs, names in os.walk(root):
        here = Path(current)
        rel_dir = here.relative_to(root)
        dirs[:] = sorted(
            d
            for d in dirs
            if d not in SKIP_DIRS
            and not d.endswith(".egg-info")
            and not (here / d / "pyvenv.cfg").is_file()
            and not ignore.match((rel_dir / d).as_posix(), is_dir=True)
        )
        for name in sorted(names):
            path = here / name
            # .env files are usually git-ignored, yet they are exactly where model ids live.
            kept = name.startswith(".env") or not ignore.match(path.relative_to(root).as_posix())
            if kept and not path.is_symlink():
                yield path


def _read_lines(path: Path) -> list[str] | None:
    try:
        if path.stat().st_size > MAX_FILE_BYTES:
            return None
        return path.read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeDecodeError):
        return None


def _candidates(line: str, kind: str) -> Iterator[str]:
    """Id-shaped tokens on a line that may hold a model id, skipping comments and secret values."""
    stripped = line.strip()
    if not stripped or stripped.startswith(("#", "//", "/*", "*")):
        return
    if kind == "env":
        match = _ENV_LINE.match(line)
        if match is None or _SECRET_NAME.search(match.group(1)):
            return
        yield from _TOKEN.findall(match.group(2))
        return
    if kind in ("source", "bicep", "arm"):
        key = _KEY_VALUE.match(line)
        if key is not None and _SECRET_NAME.search(key.group(1)):
            return
        for groups in _STRING.findall(line):
            for literal in groups:
                yield from _TOKEN.findall(literal)
        return
    match = _KEY_VALUE.match(line)
    if match is not None and _SECRET_NAME.search(match.group(1)):
        return
    before_comment = re.split(r"\s#\s|\s//", line, maxsplit=1)[0]
    yield from _TOKEN.findall(before_comment)


def _written(token: str, model: Model) -> str:
    """The id as a person would pass it to `--from`: without a router prefix such as `openai/`."""
    names = {model.id.lower(), *(a.lower() for a in model.aliases)}
    last = token.rsplit("/", 1)[-1]
    for candidate in (token, last, last.split(":", 1)[0]):
        if candidate.lower() in names:
            return candidate
    return last


def _dedupe(hits: list[Hit]) -> list[Hit]:
    seen: set[tuple[str, int | None, str]] = set()
    unique = []
    for hit in hits:
        key = (hit.file, hit.line, hit.model.id)
        if key not in seen:
            seen.add(key)
            unique.append(hit)
    return unique


def _dedupe_unknown(unknown: list[Unknown]) -> list[Unknown]:
    """One entry per unknown id, at its first place."""
    seen: set[str] = set()
    unique = []
    for item in unknown:
        if item.written.lower() not in seen:
            seen.add(item.written.lower())
            unique.append(item)
    return unique


class _GitIgnore:
    """The common subset of .gitignore: globs, folder patterns (`dir/`) and anchored ones (`/x`).

    Negations (`!pattern`) are not supported and are ignored, which can only make the scan see more.
    """

    def __init__(self, patterns: list[tuple[str, bool, bool]]) -> None:
        self._patterns = patterns

    @classmethod
    def read(cls, path: Path) -> _GitIgnore:
        patterns = []
        try:
            lines = path.read_text(encoding="utf-8").splitlines()
        except (OSError, UnicodeDecodeError):
            lines = []
        for raw in lines:
            line = raw.strip()
            if not line or line.startswith(("#", "!")):
                continue
            dir_only = line.endswith("/")
            body = line.strip("/")
            anchored = "/" in body or line.startswith("/")
            patterns.append((body, dir_only, anchored))
        return cls(patterns)

    def match(self, rel: str, *, is_dir: bool = False) -> bool:
        name = rel.rsplit("/", 1)[-1]
        for pattern, dir_only, anchored in self._patterns:
            if dir_only and not is_dir:
                continue
            if fnmatch.fnmatchcase(rel if anchored else name, pattern):
                return True
        return False
