"""Turning answers into a change someone can apply: a LiteLLM ``config.yaml`` change, per workload.

One implementation for ``modelsure export`` and the API's ``export-diff``:

- :func:`moves_from_store` picks what moves. Recorded decisions win; without any, each workload
  moves to its cheapest model whose latest answer is Switch (and the output says so).
- :func:`litellm_target` writes the new model the way LiteLLM wants it: the provider prefix
  (``hosted_vllm/``, ``vertex_ai/``, ``azure/``, …), ``api_base`` and
  ``api_key: os.environ/NAME`` from the endpoint it was tested on. When your config already has an
  entry for the tested model, its ``litellm_params`` are copied instead.
- :func:`render` prints it. When every workload that uses a model moves to the same new model,
  that model's entry is edited in place. When only some do, the entry is left alone and a new
  entry named after each moving workload is added, so the workloads that should stay, stay.

The diff keeps every other byte of the file (comments, order, spacing).
"""

from __future__ import annotations

import difflib
import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from typing import Any

from modelsure.config import ConfigError, Settings
from modelsure.providers import bare_model_id
from modelsure.store import Row, Store

_MODEL_LINE = re.compile(
    r"^(?P<lead>\s*model:\s*)(?P<quote>[\"']?)(?P<value>[^\"'#\s]+)(?P=quote)(?P<rest>.*)$"
)
_NAME_LINE = re.compile(r"^(?P<indent>\s*)-\s*model_name:\s*[\"']?(?P<name>[^\"'#\s]+)")
_PARAM_LINE = re.compile(r"^(?P<indent>\s*)(?P<key>api_base|api_key):\s*(?P<value>.*)$")
#: LiteLLM's provider prefix for each endpoint kind.
_KIND_PREFIX = {
    "openai": "openai/",
    "azure-openai": "azure/",
    "openrouter": "openrouter/",
    "fireworks": "fireworks_ai/",
    "together": "together_ai/",
    "groq": "groq/",
    "vllm": "hosted_vllm/",
    "ollama": "ollama_chat/",
}
_KNOWN_PREFIX = re.compile(
    r"^(?:openai|azure|azure_ai|vertex_ai|bedrock|gemini|anthropic|openrouter|fireworks_ai|"
    r"together_ai|groq|hosted_vllm|vllm|ollama|ollama_chat|huggingface|mistral|deepseek|xai|"
    r"litellm_proxy|nvidia_nim)/"
)


@dataclass(frozen=True)
class Target:
    """``litellm_params`` for the new model."""

    model: str
    api_base: str | None = None
    api_key_env: str | None = None
    note: str | None = None


@dataclass(frozen=True)
class Move:
    """One workload moving from its current model to a tested one."""

    workload_id: str
    from_model: str
    to_model: str
    endpoint: str | None = None
    critical: bool = False


@dataclass(frozen=True)
class Moves:
    """What moves, where it came from (``decisions`` or ``latest``) and who else uses each model."""

    moves: list[Move]
    source: str
    users: dict[str, set[str]] = field(default_factory=dict)


def moves_from_store(store: Store, org_id: str) -> Moves:
    """Recorded decisions when there are any, else each workload's cheapest Switch answer."""
    workloads = {w["id"]: w for w in store.list_workloads(org_id)}
    benches = {b["id"]: b for b in store.list_benchmarks(org_id)}
    contenders = {c["id"]: c for c in store.list_contenders(org_id)}

    def current(workload: Row) -> str:
        bench = benches.get(workload.get("current_bench_id") or "")
        return str(
            ((bench or {}).get("summary") or {}).get("baseline_model")
            or workload.get("baseline_model")
            or ""
        )

    users: dict[str, set[str]] = {}
    for wid, workload in workloads.items():
        model = current(workload)
        if model:
            users.setdefault(_key(model), set()).add(wid)

    def move(wid: str, contender_id: str) -> Move | None:
        workload = workloads.get(wid)
        contender = contenders.get(contender_id)
        if workload is None or contender is None:
            return None
        return Move(
            wid,
            current(workload),
            contender["model_id"],
            contender.get("endpoint"),
            bool(workload.get("critical")),
        )

    decided: dict[str, str] = {}
    for sign_off in store.list_sign_offs(org_id):
        for item in sign_off["moves"]:
            decided[item["workload_id"]] = item["to_contender_id"]
    if decided:
        found = [m for m in (move(w, c) for w, c in sorted(decided.items())) if m is not None]
        return Moves(
            [m for m in found if _key(m.from_model) != _key(m.to_model)], "decisions", users
        )

    best: dict[str, tuple[float, str]] = {}
    for run in store.latest_results(org_id):
        result = run.get("result") or {}
        bench = benches.get(run["benchmark_id"])
        if result.get("verdict") != "switch" or bench is None:
            continue
        wid = bench["workload_id"]
        if wid not in workloads or workloads[wid].get("current_bench_id") != bench["id"]:
            continue
        delta = result.get("cost_delta_pct")
        rank = float(delta) if isinstance(delta, int | float) else float("inf")
        if wid not in best or rank < best[wid][0]:
            best[wid] = (rank, run["contender_id"])
    found = [m for m in (move(w, c) for w, (_, c) in sorted(best.items())) if m is not None]
    return Moves([m for m in found if _key(m.from_model) != _key(m.to_model)], "latest", users)


def litellm_target(
    settings: Settings | None,
    model: str,
    endpoint: str | None,
    config_text: str | None = None,
) -> Target:
    """How LiteLLM should call ``model`` as it was tested on ``endpoint``."""
    if config_text:
        copied = _entry_params(config_text, model)
        if copied is not None:
            return copied
    if settings is None:
        return Target(model)
    try:
        resolved = settings.endpoint_for(model, endpoint)
    except ConfigError:
        return Target(model)
    name = resolved.request_model(model)
    if _KNOWN_PREFIX.match(name):
        return Target(name, None, None)
    if resolved.kind == "litellm":
        return Target(
            name,
            note=f"tested through your gateway as '{name}'; use the same litellm_params as that "
            "entry",
        )
    prefix = _KIND_PREFIX.get(resolved.kind)
    if prefix is None:
        prefix = "hosted_vllm/" if resolved.is_self_hosted else "openai/"
    official = resolved.kind == "openai" and "api.openai.com" in resolved.base_url
    return Target(
        prefix + name,
        None if official else resolved.base_url,
        resolved.api_key_env,
    )


def render(
    moves: Moves,
    settings: Settings | None,
    *,
    fmt: str = "litellm",
    config_text: str | None = None,
    filename: str = "config.yaml",
    header: Sequence[str] = (),
) -> str:
    """The change as text: a diff against ``config_text``, or a ``model_list`` block to paste.

    ``fmt`` is ``litellm`` or ``patch`` (one hunk per workload, for model names in code).
    """
    lines = list(header)
    if moves.source == "latest":
        lines.append(
            "# No decision is recorded yet, so this uses each workload's latest Switch answer. "
            "Record one with 'modelsure sign-off'."
        )
    if not moves.moves:
        lines.append("# No workload moves.")
        return "\n".join(lines) + "\n"
    targets = {
        m.workload_id: litellm_target(settings, m.to_model, m.endpoint, config_text)
        for m in moves.moves
    }
    if fmt == "patch":
        return "\n".join([*lines, *_patch(moves.moves, targets)]) + "\n"
    whole, split = _split(moves, targets)
    for move in split:
        lines.append(
            f"# {move.workload_id}: only this workload moves off {move.from_model}; "
            f"call the model name '{move.workload_id}' from it."
        )
    for target in {t.note for t in targets.values() if t.note}:
        lines.append(f"# Note: {target}.")
    head = "\n".join(lines) + "\n" if lines else ""
    if config_text is not None:
        diff = _diff(config_text, whole, split, targets, filename)
        if not diff:
            names = ", ".join(sorted({m.from_model for m in moves.moves}))
            return head + f"# {filename} does not mention {names}.\n"
        return head + diff
    return head + _model_list(whole, split, targets)


def _split(moves: Moves, targets: dict[str, Target]) -> tuple[dict[str, Target], list[Move]]:
    """Models every user moves off to one target (edit in place), and moves that must split."""
    by_model: dict[str, list[Move]] = {}
    for move in moves.moves:
        by_model.setdefault(_key(move.from_model), []).append(move)
    whole: dict[str, Target] = {}
    split: list[Move] = []
    for key, group in by_model.items():
        users = moves.users.get(key, {m.workload_id for m in group})
        chosen = {targets[m.workload_id] for m in group}
        if {m.workload_id for m in group} >= users and len(chosen) == 1:
            whole[group[0].from_model] = chosen.pop()
        else:
            split.extend(group)
    return whole, split


def _diff(
    text: str,
    whole: dict[str, Target],
    split: list[Move],
    targets: dict[str, Target],
    filename: str,
) -> str:
    source = text.splitlines(keepends=True)
    out: list[str] = []
    entry_name: str | None = None
    pending: tuple[str, Target] | None = None  # api_base/api_key still to write after model:
    seen: set[str] = set()
    for line in source:
        bare = line.rstrip("\n")
        name = _NAME_LINE.match(bare)
        if name:
            entry_name = name.group("name")
        match = _MODEL_LINE.match(bare)
        param = _PARAM_LINE.match(bare)
        if pending is not None and param is not None and param.group("indent") == pending[0]:
            key = param.group("key")
            moving = pending[1]
            value = moving.api_base if key == "api_base" else _key_ref(moving.api_key_env)
            seen.add(key)
            if value is not None:
                out.append(f"{param.group('indent')}{key}: {value}\n")
            continue
        if pending is not None and (match or name or (bare.strip() and not param)):
            out.extend(_params(pending[0], pending[1], seen))
            pending = None
        target = _target_for(match.group("value"), entry_name, whole) if match else None
        if match and target is not None:
            ending = "\n" if line.endswith("\n") else ""
            quote = match.group("quote")
            lead = match.group("lead")
            out.append(f"{lead}{quote}{target.model}{quote}{match.group('rest')}{ending}")
            pending = (lead[: len(lead) - len(lead.lstrip())], target)
            seen = set()
            continue
        out.append(line)
    if pending is not None:
        if out and not out[-1].endswith("\n"):
            out[-1] += "\n"
        out.extend(_params(pending[0], pending[1], seen))
    if split:
        out = _insert_entries(out, split, targets)
    return "".join(
        difflib.unified_diff(source, out, fromfile=f"a/{filename}", tofile=f"b/{filename}")
    )


def _target_for(value: str, entry: str | None, whole: dict[str, Target]) -> Target | None:
    for old, target in whole.items():
        if _key(value) == _key(old) or (entry is not None and _key(entry) == _key(old)):
            return target
    return None


def _params(indent: str, target: Target, seen: set[str]) -> list[str]:
    lines = []
    if target.api_base and "api_base" not in seen:
        lines.append(f"{indent}api_base: {target.api_base}\n")
    if target.api_key_env and "api_key" not in seen:
        lines.append(f"{indent}api_key: {_key_ref(target.api_key_env)}\n")
    return lines


def _insert_entries(lines: list[str], split: list[Move], targets: dict[str, Target]) -> list[str]:
    """Add one entry per moving workload at the end of ``model_list:``."""
    start = next((i for i, text in enumerate(lines) if text.startswith("model_list:")), None)
    if start is None:
        return [*lines, "model_list:\n", *_entries(split, targets, "  ")]
    end = len(lines)
    item_indent = "  "
    for i in range(start + 1, len(lines)):
        text = lines[i]
        if text.strip() and not text[0].isspace() and not text.lstrip().startswith("#"):
            end = i
            break
        if text.lstrip().startswith("- ") and item_indent == "  ":
            item_indent = text[: len(text) - len(text.lstrip())]
    while end > start + 1 and not lines[end - 1].strip():
        end -= 1
    if lines[end - 1] and not lines[end - 1].endswith("\n"):
        lines[end - 1] += "\n"
    return [*lines[:end], *_entries(split, targets, item_indent), *lines[end:]]


def _entries(split: Iterable[Move], targets: dict[str, Target], indent: str) -> list[str]:
    out = []
    for move in split:
        target = targets[move.workload_id]
        out += [
            f"{indent}- model_name: {move.workload_id}  # was {move.from_model}\n",
            f"{indent}  litellm_params:\n",
            f"{indent}    model: {target.model}\n",
            *_params(f"{indent}    ", target, set()),
        ]
    return out


def _model_list(whole: dict[str, Target], split: list[Move], targets: dict[str, Target]) -> str:
    """A ``model_list`` block to paste when there is no config file to diff against."""
    lines = ["model_list:\n"]
    for old, target in whole.items():
        lines += [
            f"  - model_name: {old}  # keeps the name your code calls\n",
            "    litellm_params:\n",
            f"      model: {target.model}\n",
            *_params("      ", target, set()),
        ]
    lines += _entries(split, targets, "  ")
    return "".join(lines)


def _patch(moves: Sequence[Move], targets: dict[str, Target]) -> list[str]:
    out = ["# One hunk per workload: replace the model string where the workload calls it."]
    for move in moves:
        strict = " (strict)" if move.critical else ""
        out += [
            f"--- a/{move.workload_id}",
            f"+++ b/{move.workload_id}",
            f"@@ {move.workload_id}{strict} @@",
            f'-    model="{move.from_model}",',
            f'+    model="{targets[move.workload_id].model}",',
        ]
    return out


def _entry_params(config_text: str, model: str) -> Target | None:
    """The ``litellm_params`` of the config entry whose ``model_name`` is ``model``."""
    lines = config_text.splitlines()
    for index, line in enumerate(lines):
        name = _NAME_LINE.match(line)
        if name is None or _key(name.group("name")) != _key(model):
            continue
        indent = len(name.group("indent"))
        found: dict[str, Any] = {}
        for following in lines[index + 1 :]:
            stripped = following.strip()
            if stripped.startswith("- ") and len(following) - len(following.lstrip()) <= indent:
                break
            if not following.startswith(" ") and stripped:
                break
            match = _MODEL_LINE.match(following)
            if match:
                found["model"] = match.group("value")
            param = _PARAM_LINE.match(following)
            if param:
                found[param.group("key")] = param.group("value").strip().strip("\"'")
        if "model" in found:
            key = found.get("api_key") or ""
            env = key.removeprefix("os.environ/") if key.startswith("os.environ/") else None
            return Target(found["model"], found.get("api_base"), env)
    return None


def _key_ref(env: str | None) -> str | None:
    return f"os.environ/{env}" if env else None


def _key(model: str) -> str:
    return bare_model_id(model)
