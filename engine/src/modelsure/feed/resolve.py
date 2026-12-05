"""From a model name as people type it to one model in the feed, and where it runs.

One resolver serves `audit`, `run`, `migrate` and prices, so a name that works in one works in all.
It accepts what shows up in code, config and logs:

- any case, quotes and surrounding spaces: `"Gemma-4-31B-IT"`;
- gateway and router prefixes: `vertex_ai/`, `bedrock/`, `azure/`, `openrouter/`, `hosted_vllm/`,
  `fireworks_ai/`, `together_ai/`, `groq/`, `ollama/` and the like;
- Bedrock ids: `us.`/`eu.`/`apac.`/`global.` inference profiles, `anthropic.` style vendor
  prefixes, `-v1:0` version suffixes and ARNs;
- Fireworks paths (`accounts/fireworks/models/…`) and Hugging Face paths matched by their last part;
- `-it`/`-instruct` suffixes, `:tag` suffixes (`gemma4:31b`) and quantisation suffixes (`-awq`,
  `-fp8`, `-q4_k_m`, …).

When nothing matches, the closest names come back as suggestions ("did you mean …").
"""

from __future__ import annotations

import difflib
import re
from collections.abc import Iterator, Mapping
from dataclasses import dataclass

#: Gateway prefix → the host it routes to (None: says nothing about the host).
_ROUTES: tuple[tuple[str, str | None], ...] = (
    ("bedrock/converse/", "bedrock"),
    ("bedrock/invoke/", "bedrock"),
    ("bedrock/", "bedrock"),
    ("vertex_ai_beta/", "vertex"),
    ("vertex_ai/", "vertex"),
    ("azure_ai/", "azure"),
    ("azure/", "azure"),
    ("openrouter/", "openrouter"),
    ("fireworks_ai/", "fireworks"),
    ("fireworks/", "fireworks"),
    ("together_ai/", "together"),
    ("together/", "together"),
    ("groq/", "groq"),
    ("nvidia_nim/", "nvidia"),
    ("hosted_vllm/", "self_hosted"),
    ("vllm/", "self_hosted"),
    ("ollama_chat/", "self_hosted"),
    ("ollama/", "self_hosted"),
    ("lm_studio/", "self_hosted"),
    ("huggingface/", "hugging_face"),
    ("openai/", "provider_api"),
    ("anthropic/", "provider_api"),
    ("gemini/", "provider_api"),
    ("mistral/", "provider_api"),
    ("deepseek/", "provider_api"),
    ("xai/", "provider_api"),
    ("dashscope/", "provider_api"),
    ("deepinfra/", None),
    ("litellm_proxy/", None),
)
_ARN = re.compile(r"^arn:aws[a-z-]*:bedrock:[^:]*:[^:]*:(?P<kind>[a-z-]+)/(?P<rest>.+)$")
_FIREWORKS_PATH = re.compile(r"^(?:fireworks_ai/)?accounts/[^/]+/models/(?P<name>.+)$")
_REGION = re.compile(r"^(?:us-gov|us|eu|apac|global|jp|au|ca)\.")
_VENDOR = re.compile(
    r"^(?:anthropic|meta|amazon|mistral|cohere|ai21|deepseek|qwen|google|openai|writer|"
    r"moonshot|moonshotai|minimax|zai|nvidia|twelvelabs|stability)\."
)
#: `-v1:0`, `-v2`, or `-1:0` (gpt-oss) at the end of a Bedrock model id.
_BEDROCK_VERSION = re.compile(r"-(?:v\d+(?::\d+)?|\d+:\d+)$")
_QUANT = re.compile(
    r"[-_.](?:awq|gptq(?:-int[48])?|fp8(?:-dynamic)?|fp16|bf16|int4|int8|gguf|mlx(?:-\d+bit)?|"
    r"\d+bit|w\d+a\d+|q\d+_k(?:_[a-z]+)?|q\d+_\d|nvfp4|mxfp4)$"
)
_SQUASH = re.compile(r"[^a-z0-9]")

APPLICATION_PROFILE_HINT = (
    "This is a Bedrock application inference profile; its ARN does not say which model it runs. "
    "Look it up with 'aws bedrock get-inference-profile --inference-profile-identifier <arn>' "
    "and use the model id it shows."
)


@dataclass(frozen=True)
class Spelling:
    """A name with what its spelling says about where the model runs."""

    raw: str
    host: str | None
    candidates: tuple[str, ...]
    hint: str | None = None


def squash(name: str) -> str:
    """`Gemma-4_31B.it` → `gemma431bit`: the letters and digits, for forgiving comparisons."""
    return _SQUASH.sub("", name.lower())


def parse(raw: str) -> Spelling:
    """Every spelling worth looking up for ``raw``, most specific first, and its host."""
    name = raw.strip().strip("\"'`").strip().lower()
    host: str | None = None
    hint: str | None = None

    arn = _ARN.match(name)
    if arn:
        host = "bedrock"
        if arn.group("kind") == "application-inference-profile":
            return Spelling(raw, host, (), APPLICATION_PROFILE_HINT)
        name = arn.group("rest")

    fireworks = _FIREWORKS_PATH.match(name)
    if fireworks:
        host, name = "fireworks", fireworks.group("name")

    changed = True
    while changed:
        changed = False
        for prefix, routed in _ROUTES:
            if name.startswith(prefix):
                name = name.removeprefix(prefix)
                host = host or routed
                changed = True
                break
        fireworks = _FIREWORKS_PATH.match(name)
        if fireworks:
            host, name = host or "fireworks", fireworks.group("name")
            changed = True

    out: list[str] = []

    def add(value: str) -> None:
        if value and value not in out:
            out.append(value)

    add(name)
    bare = name
    if _REGION.match(bare):
        bare = _REGION.sub("", bare)
        host = host or "bedrock"
        add(bare)
    vendor = _VENDOR.match(bare) is not None
    if vendor:  # `anthropic.claude-…` is how Bedrock spells model ids
        bare = _VENDOR.sub("", bare)
        host = host or "bedrock"
        add(bare)
    version = _BEDROCK_VERSION.search(bare)
    if version and (vendor or ":" in version.group()):
        bare = bare[: version.start()]
        host = host or "bedrock"
        add(bare)

    for value in list(out):
        for variant in _variants(value):
            add(variant)
    return Spelling(raw, host, tuple(out), hint)


def _variants(name: str) -> Iterator[str]:
    """Looser spellings of one name: without a tag or quantisation, the last path part, and with
    or without `-it`.
    """
    forms = [name]
    base, colon, tag = name.rpartition(":")
    if colon and base and "/" not in tag:
        if not tag.isdigit():
            forms.append(f"{base}-{tag}")  # gemma4:31b → gemma4-31b
        forms.append(base)  # gemini-3.6-flash:generateContent → gemini-3.6-flash
    for form in list(forms):
        stripped = form
        while _QUANT.search(stripped):
            stripped = _QUANT.sub("", stripped)
        if stripped != form:
            forms.append(stripped)
    for form in list(forms):
        last = form.rsplit("/", 1)[-1]
        if last != form:
            forms.append(last)
    for form in forms:
        yield form
        if form.endswith("-it"):
            yield form.removesuffix("-it")
        elif form.endswith("-instruct"):
            yield form.removesuffix("-instruct")
        else:
            yield f"{form}-it"


class NameIndex:
    """Exact, last-path-part and squashed lookups over every id and alias in the feed.

    A key that two different models share is kept out of the loose indexes, so a forgiving match
    is never a wrong one; such keys come back as suggestions instead.
    """

    def __init__(self, names: Mapping[str, str]) -> None:
        """``names`` maps each id and alias (any case) to the model id it belongs to."""
        self._exact = {k.lower(): v for k, v in names.items()}
        self._last: dict[str, set[str]] = {}
        self._squashed: dict[str, set[str]] = {}
        for key, model_id in self._exact.items():
            last = key.rsplit("/", 1)[-1]
            self._last.setdefault(last, set()).add(model_id)
            self._squashed.setdefault(squash(key), set()).add(model_id)
            self._squashed.setdefault(squash(last), set()).add(model_id)

    def lookup(self, spelling: Spelling) -> str | None:
        """The model id ``spelling`` names, or None."""
        for exactness in (self._exact_hit, self._last_hit, self._squashed_hit):
            for candidate in spelling.candidates:
                found = exactness(candidate)
                if found is not None:
                    return found
        return None

    def _exact_hit(self, name: str) -> str | None:
        return self._exact.get(name)

    def _last_hit(self, name: str) -> str | None:
        found = self._last.get(name.rsplit("/", 1)[-1], set())
        return next(iter(found)) if len(found) == 1 else None

    def _squashed_hit(self, name: str) -> str | None:
        found = self._squashed.get(squash(name), set())
        return next(iter(found)) if len(found) == 1 else None

    def suggest(self, spelling: Spelling, limit: int = 5) -> list[str]:
        """Model ids whose names start with, contain or look like what was typed, closest first."""
        keys = [squash(c) for c in spelling.candidates if len(squash(c)) >= 3]
        score: dict[str, float] = {}

        def consider(known: str, ids: set[str], key: str, bonus: float) -> None:
            ratio = bonus + difflib.SequenceMatcher(None, key, known).ratio()
            for model_id in ids:
                score[model_id] = max(score.get(model_id, 0.0), ratio)

        for key in keys:
            for known, ids in self._squashed.items():
                if known.startswith(key) or (len(key) >= 5 and key in known):
                    consider(known, ids, key, 1.0)  # containing what was typed beats looking alike
            for close in difflib.get_close_matches(key, list(self._squashed), n=5, cutoff=0.75):
                consider(close, self._squashed[close], key, 0.0)
        return sorted(score, key=lambda m: (-score[m], m))[:limit]
