"""Find the model ids a repository uses, without reading any secret.

The scanner walks a folder, picks the files where model ids live (LiteLLM configs, `.env*`, compose
files, Kubernetes and Helm YAML, Terraform, Python and JS/TS source), splits each relevant line into
id-shaped tokens and keeps the ones the model feed knows. It never follows symlinks, skips
dependency and build folders and anything the root `.gitignore` excludes, and never looks at the
value of a variable or key whose name suggests a secret.
"""

from __future__ import annotations

import fnmatch
import os
import re
from collections.abc import Iterator, Mapping
from dataclasses import dataclass
from pathlib import Path

from modelsure.feed import Feed, Model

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
#: Variables `--env` may look at, as documented: MODEL*, OPENAI_* and BEDROCK_*.
ENV_NAME = re.compile(r"^(MODEL|OPENAI_|BEDROCK_)", re.IGNORECASE)

_SECRET_NAME = re.compile(
    r"KEY|SECRET|TOKEN|PASSW|PWD|CREDENTIAL|AUTH|PRIVATE|COOKIE|SESSION|DSN|CONN|_URL$|_URI$",
    re.IGNORECASE,
)
_TOKEN = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:@/\-]*[A-Za-z0-9]")
_ENV_LINE = re.compile(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*)$")
_KEY_VALUE = re.compile(r"^\s*-?\s*[\"']?([A-Za-z_][\w.\-]*)[\"']?\s*[:=]\s*(.*)$")
_STRING = re.compile(r"\"((?:[^\"\\]|\\.)*)\"|'((?:[^'\\]|\\.)*)'|`([^`]*)`")
_LOCKFILES = frozenset({"pnpm-lock.yaml", "yarn.lock"})


@dataclass(frozen=True, slots=True)
class Hit:
    """One model id found at one place.

    `written` is the id as it appears, without any router prefix (`openai/`, `vertex_ai/`).
    `file` is a path relative to the scanned folder, or `env:NAME` for an environment variable.
    `kind` says what kind of file it was found in.
    """

    written: str
    model: Model
    file: str
    line: int | None
    kind: str


@dataclass(frozen=True, slots=True)
class Scan:
    hits: list[Hit]
    files_scanned: int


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
    if suffix in SOURCE_SUFFIXES:
        return "source"
    return None


def scan(
    root: Path,
    feed: Feed,
    *,
    include_env: bool = False,
    environ: Mapping[str, str] | None = None,
) -> Scan:
    """Every known model id under `root` (a folder or one file), in path and line order.

    With `include_env`, also the values of MODEL*, OPENAI_* and BEDROCK_* environment variables,
    unless the name suggests a secret.
    """
    root = root.resolve()
    hits: list[Hit] = []
    files = 0
    base = root.parent if root.is_file() else root
    for path in [root] if root.is_file() else _walk(root):
        kind = file_kind(path)
        if kind is None:
            continue
        lines = _read_lines(path)
        if lines is None:
            continue
        files += 1
        rel = path.relative_to(base).as_posix()
        for number, text in enumerate(lines, start=1):
            for token in _candidates(text, kind):
                model = feed.find(token)
                if model is not None:
                    hits.append(Hit(_written(token, model), model, rel, number, kind))
    if include_env:
        hits += _scan_environment(feed, os.environ if environ is None else environ)
    return Scan(_dedupe(hits), files)


def _scan_environment(feed: Feed, environ: Mapping[str, str]) -> list[Hit]:
    hits = []
    for name in sorted(environ):
        if not ENV_NAME.match(name) or _SECRET_NAME.search(name):
            continue
        for token in _TOKEN.findall(environ[name]):
            model = feed.find(token)
            if model is not None:
                hits.append(Hit(_written(token, model), model, f"env:{name}", None, "environment"))
    return hits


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
    if kind == "source":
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
