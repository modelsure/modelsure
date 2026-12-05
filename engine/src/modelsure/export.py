"""Turning answers into a change someone can apply: a LiteLLM ``config.yaml`` change, per workload.

One implementation for ``modelsure export`` and the API's ``export-diff``:

- :func:`moves_from_store` picks what moves. Recorded decisions win; without any, each workload
  moves to its cheapest model whose latest answer is Switch (and the output says so). It also
  learns which LiteLLM model name (``model_group``) each workload calls, from its traffic.
- :func:`litellm_target` writes the new model the way LiteLLM wants it: the provider prefix
  (``hosted_vllm/``, ``fireworks_ai/``, ``openrouter/``, …), ``api_base`` and
  ``api_key: os.environ/NAME`` from the endpoint it was tested on. When your config already has an
  entry for the tested model, its whole ``litellm_params`` are copied instead.
- :func:`render` prints it. When every workload that calls an entry moves to the same new model,
  the entry is edited in place. When only some do, the entry is left alone and an entry named
  after each moving workload is added (or updated), so the workloads that should stay, stay.

Editing is structural but keeps the file: the YAML is parsed to find each ``model_list`` entry
and the lines it spans, and only the lines a move needs are rewritten. Comments, key order,
other entries and ``litellm_params`` extras (``rpm``, ``timeout``, ``max_tokens``, …) are left
as they were; ``api_base``, ``api_key`` and other provider settings are replaced only when the
provider changes. Exporting against an already-changed file changes nothing.
"""

from __future__ import annotations

import difflib
import re
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

import yaml

from modelsure.actions import ActionError
from modelsure.config import ConfigError, Settings
from modelsure.providers import bare_model_id
from modelsure.store import Row, Store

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
    r"litellm_proxy|nvidia_nim|deepinfra|cohere|perplexity|cerebras|sambanova)/"
)
#: ``litellm_params`` that say where and how to reach one provider. They are replaced when a
#: workload moves to another provider or server; every other key is the team's own and stays.
_PROVIDER_KEYS = frozenset(
    {
        "api_base",
        "api_key",
        "api_version",
        "organization",
        "base_model",
        "vertex_project",
        "vertex_location",
        "vertex_credentials",
        "aws_access_key_id",
        "aws_secret_access_key",
        "aws_session_token",
        "aws_region_name",
        "aws_profile_name",
        "azure_ad_token",
        "tenant_id",
        "client_id",
        "client_secret",
    }
)


class ExportError(ActionError):
    """The config file cannot be changed safely; the message says why and what to do."""


@dataclass(frozen=True)
class Target:
    """``litellm_params`` for the new model.

    ``extras`` holds the rest of a copied config entry's ``litellm_params`` (in order), ``name``
    the ``model_name`` your gateway already serves it under, when known. ``model`` is empty when
    the model was tested through a gateway whose entry for it is not in the file given.
    """

    model: str
    api_base: str | None = None
    api_key_env: str | None = None
    note: str | None = None
    extras: tuple[tuple[str, Any], ...] = ()
    name: str | None = None
    api_key: str | None = None

    @property
    def resolved(self) -> bool:
        return bool(self.model)

    @property
    def route(self) -> tuple[str, str | None, str | None]:
        """Where calls go: two targets with the same route are the same model to LiteLLM."""
        return (self.model, self.api_base, self.api_key or _key_ref(self.api_key_env))

    def params(self) -> dict[str, Any]:
        """The ``litellm_params`` this target needs, in the order LiteLLM's docs write them."""
        out: dict[str, Any] = {"model": self.model}
        if self.api_base:
            out["api_base"] = self.api_base
        key = self.api_key or _key_ref(self.api_key_env)
        if key:
            out["api_key"] = key
        out.update(self.extras)
        return out


@dataclass(frozen=True)
class Move:
    """One workload moving from its current model to a tested one.

    ``alias`` is the LiteLLM ``model_name`` the workload calls, when its traffic says so.
    """

    workload_id: str
    from_model: str
    to_model: str
    endpoint: str | None = None
    critical: bool = False
    alias: str | None = None


@dataclass(frozen=True)
class Moves:
    """What moves, where it came from (``decisions``, ``latest`` or ``plan``), who else uses each
    model (keyed by bare model id) and who calls each LiteLLM model name.
    """

    moves: list[Move]
    source: str
    users: dict[str, set[str]] = field(default_factory=dict)
    alias_users: dict[str, set[str]] = field(default_factory=dict)


def callers(
    store: Store, org_id: str, workloads: Iterable[Row], baseline: Any
) -> tuple[dict[str, set[str]], dict[str, set[str]], dict[str, str]]:
    """Who uses what: workloads that call each bare model id by its own name, workloads per
    LiteLLM model name, and the one model name each workload calls (when it calls exactly one).

    ``baseline`` gives a workload's current model. A workload that reaches the model only through
    a model name of its own (``summary-bot``) is not a user of the model's own entries.
    """
    groups = store.workload_model_groups(org_id)
    alias_users: dict[str, set[str]] = {}
    for wid, names in groups.items():
        for name in names:
            alias_users.setdefault(name, set()).add(wid)
    aliases = {wid: next(iter(names)) for wid, names in groups.items() if len(names) == 1}
    users: dict[str, set[str]] = {}
    for workload in workloads:
        model = baseline(workload)
        if model and workload["id"] not in aliases:
            users.setdefault(_key(model), set()).add(workload["id"])
    return users, alias_users, aliases


def moves_from_store(store: Store, org_id: str, settings: Settings | None = None) -> Moves:
    """Recorded decisions when there are any, else each workload's cheapest Switch answer.

    A candidate that is too slow for a workload's speed limit is never picked from the latest
    answers (a recorded decision is the team's own call and is kept).
    """
    from modelsure.report import too_slow, with_speed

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

    users, alias_users, aliases = callers(store, org_id, workloads.values(), current)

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
            aliases.get(wid),
        )

    def kept(found: Iterable[Move | None]) -> list[Move]:
        return [m for m in found if m is not None and _key(m.from_model) != _key(m.to_model)]

    decided: dict[str, str] = {}
    for sign_off in store.list_sign_offs(org_id):
        for item in sign_off["moves"]:
            decided[item["workload_id"]] = item["to_contender_id"]
    if decided:
        found = kept(move(w, c) for w, c in sorted(decided.items()))
        return Moves(found, "decisions", users, alias_users)

    best: dict[str, tuple[float, str]] = {}
    for run in store.latest_results(org_id):
        result = run.get("result") or {}
        bench = benches.get(run["benchmark_id"])
        if result.get("verdict") != "switch" or bench is None:
            continue
        wid = bench["workload_id"]
        if wid not in workloads or workloads[wid].get("current_bench_id") != bench["id"]:
            continue
        if settings is not None and too_slow(with_speed(settings, wid, result)):
            continue
        delta = result.get("cost_delta_pct")
        rank = float(delta) if isinstance(delta, int | float) else float("inf")
        if wid not in best or rank < best[wid][0]:
            best[wid] = (rank, run["contender_id"])
    found = kept(move(w, c) for w, (_, c) in sorted(best.items()))
    return Moves(found, "latest", users, alias_users)


def litellm_target(
    settings: Settings | None,
    model: str,
    endpoint: str | None,
    config_text: str | None = None,
) -> Target:
    """How LiteLLM should call ``model`` as it was tested on ``endpoint``."""
    resolved = None
    if settings is not None:
        try:
            resolved = settings.endpoint_for(model, endpoint)
        except ConfigError:
            resolved = None
    name = resolved.request_model(model) if resolved is not None else model
    if config_text:
        entries = _entries_in(config_text)
        copied = _copy_entry(entries, name) or _copy_entry(entries, model)
        if copied is not None:
            return copied
    if resolved is None or _KNOWN_PREFIX.match(name):
        return Target(name)
    if resolved.kind == "litellm":
        return Target(
            "",
            name=name,
            note=f"tested through your gateway as '{name}': give it the same litellm_params as "
            f"your '{name}' entry",
        )
    prefix = _KIND_PREFIX.get(resolved.kind)
    if prefix is None:
        prefix = "hosted_vllm/" if resolved.is_self_hosted else "openai/"
    official = resolved.kind == "openai" and "api.openai.com" in resolved.base_url
    return Target(prefix + name, None if official else resolved.base_url, resolved.api_key_env)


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
    Raises :class:`ExportError` when ``config_text`` is not a LiteLLM config this can edit.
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
    doc = _Config(config_text) if config_text is not None else None
    plan = _plan(moves, targets, doc)
    lines += [f"# {note}" for note in plan.notes]
    head = "\n".join(lines) + "\n" if lines else ""
    if doc is None:
        return head + _model_list(plan)
    edited = doc.apply(plan)
    diff = "".join(
        difflib.unified_diff(doc.lines, edited, fromfile=f"a/{filename}", tofile=f"b/{filename}")
    )
    if diff:
        return head + diff
    if plan.matched:
        return head + f"# {filename} already has this change.\n"
    names = ", ".join(sorted({m.alias or m.from_model for m in moves.moves}))
    return head + f"# {filename} does not mention {names}.\n"


def edited_config(moves: Moves, settings: Settings | None, config_text: str) -> str:
    """``config_text`` with the change applied: what the diff from :func:`render` produces."""
    targets = {
        m.workload_id: litellm_target(settings, m.to_model, m.endpoint, config_text)
        for m in moves.moves
    }
    doc = _Config(config_text)
    return "".join(doc.apply(_plan(moves, targets, doc)))


# ---- deciding what changes ------------------------------------------------------------------


@dataclass
class _Plan:
    """What to do to the file: entries to edit in place, entries to remove, entries to add."""

    edit: dict[int, Target] = field(default_factory=dict)
    remove: set[int] = field(default_factory=set)
    add: list[tuple[Move, Target]] = field(default_factory=list)
    #: Moves that keep their model name, for the block printed without a config file.
    whole: list[tuple[str, Target]] = field(default_factory=list)
    notes: list[str] = field(default_factory=list)
    matched: bool = False


def _plan(moves: Moves, targets: dict[str, Target], doc: _Config | None) -> _Plan:
    plan = _Plan()
    unresolved = [m for m in moves.moves if not targets[m.workload_id].resolved]
    for move in unresolved:
        plan.notes.append(f"{move.workload_id}: {targets[move.workload_id].note}.")
    if unresolved and doc is None:
        plan.notes.append(
            "Pass the proxy's config.yaml with --config to have that change written for you."
        )
    moving = [m for m in moves.moves if targets[m.workload_id].resolved]

    groups: dict[tuple[str, str], list[Move]] = {}
    for move in moving:
        by = ("alias", move.alias) if move.alias else ("model", _key(move.from_model))
        groups.setdefault(by, []).append(move)

    for (kind, value), group in groups.items():
        everyone = (
            moves.alias_users.get(value, set())
            if kind == "alias"
            else moves.users.get(value, set())
        )
        movers = {m.workload_id for m in group}
        group.sort(key=lambda m: m.workload_id)
        whole = movers >= everyone and len({targets[m.workload_id].route for m in group}) == 1
        chosen = targets[group[0].workload_id]
        if doc is None:
            if whole:
                plan.whole.append((group[0].alias or group[0].from_model, chosen))
            else:
                plan.add += [(m, targets[m.workload_id]) for m in group]
            continue
        # The entries these workloads call: those named after what they call; failing that,
        # those calling the model, less any that other workloads call by a name of their own.
        found = doc.find(value)
        if not found:
            found = [
                entry
                for entry in doc.find_model(group[0].from_model)
                if entry.name not in moves.alias_users or entry.name == value
            ]
        if found:
            plan.matched = True
        if whole and found:
            target = chosen
            seen_names: set[str] = set()
            for entry in found:
                if entry.name in seen_names:
                    plan.remove.add(entry.index)
                else:
                    seen_names.add(entry.name)
                    plan.edit[entry.index] = target
            if len(found) > len(seen_names):
                plan.notes.append(
                    f"{', '.join(sorted(seen_names))}: the deployments of the old model become one."
                )
        elif found:
            for move in group:
                plan.add.append((move, targets[move.workload_id]))
                plan.notes.append(
                    f"{move.workload_id}: only this workload moves off "
                    f"{move.alias or move.from_model}; call the model name "
                    f"'{move.workload_id}' from it."
                )
    if doc is None:
        for move, _ in plan.add:
            plan.notes.append(
                f"{move.workload_id}: only this workload moves off "
                f"{move.alias or move.from_model}; call the model name '{move.workload_id}' "
                "from it."
            )
    return plan


# ---- reading and editing the file -----------------------------------------------------------


@dataclass
class _Entry:
    """One ``model_list`` item and the lines it spans (0-based, ``end`` exclusive)."""

    index: int
    name: str
    start: int
    end: int
    params: dict[str, Any]
    node: yaml.MappingNode | None
    indent: str


class _Config:
    """A LiteLLM config file: its lines, and where each ``model_list`` entry sits in them."""

    def __init__(self, text: str) -> None:
        self.lines = text.splitlines(keepends=True)
        if self.lines and not self.lines[-1].endswith("\n"):
            self.lines[-1] += "\n"
        self.entries, self.list_end, self.item_indent = _parse(text)

    def find(self, name: str) -> list[_Entry]:
        """Entries served under ``model_name`` ``name``."""
        return [e for e in self.entries if e.name == name]

    def find_model(self, model: str) -> list[_Entry]:
        """Entries named after ``model`` or calling it."""
        wanted = _key(model)
        return [
            e
            for e in self.entries
            if _key(e.name) == wanted or _key(str(e.params.get("model", ""))) == wanted
        ]

    def apply(self, plan: _Plan) -> list[str]:
        """The file's lines with ``plan`` applied."""
        replaced: dict[int, list[str]] = {}
        for entry in self.entries:
            if entry.index in plan.remove:
                replaced[entry.start] = []
            elif entry.index in plan.edit:
                replaced[entry.start] = self._edited(entry, plan.edit[entry.index])
        added: list[str] = []
        named: set[str] = set()
        for move, target in plan.add:
            existing = self.find(move.workload_id)
            if existing:
                kept, *rest = existing
                replaced[kept.start] = self._edited(kept, target)
                for extra in rest:
                    replaced[extra.start] = []
            elif move.workload_id not in named:
                was = move.alias or move.from_model
                added += _new_entry(move.workload_id, was, target, self.item_indent)
            named.add(move.workload_id)
        out: list[str] = []
        spans = {e.start: e for e in self.entries}
        i = 0
        while i < len(self.lines):
            if i == self.list_end and added:
                out += added
                added = []
            span = spans.get(i)
            if span is not None and span.start in replaced:
                out += replaced[span.start]
                i = span.end
                continue
            out.append(self.lines[i])
            i += 1
        if added:
            if self.list_end is None:
                out.append("model_list:\n")
            out += added
        return out

    def _edited(self, entry: _Entry, target: Target) -> list[str]:
        """The entry's lines with ``litellm_params`` changed to call ``target``."""
        lines = self.lines[entry.start : entry.end]
        new = _merge(entry.params, target)
        if new == entry.params:
            return lines
        node = entry.node
        if node is None or node.flow_style:
            return _rewrite_params(lines, entry, new)
        keys = {str(k.value): (k, v) for k, v in node.value}
        edits: dict[int, list[str]] = {}
        model_line = None
        last_line = 0
        for name, (key_node, value_node) in keys.items():
            top = key_node.start_mark.line - entry.start
            bottom = _last_line(value_node) - entry.start
            last_line = max(last_line, bottom)
            if name == "model":
                model_line = bottom
            if name not in new:
                for row in range(top, bottom + 1):
                    edits[row] = []
            elif new[name] != entry.params.get(name):
                if top != bottom or not isinstance(value_node, yaml.ScalarNode):
                    raise ExportError(
                        f"litellm_params.{name} of '{entry.name}' spans several lines; write it on "
                        "one line and export again."
                    )
                edits[top] = [_set_scalar(lines[top], value_node, new[name])]
        indent = entry.indent
        insert_after_model = [
            f"{indent}{k}: {_scalar(v)}\n"
            for k, v in new.items()
            if k not in keys and k in ("api_base", "api_key")
        ]
        insert_at_end = [
            f"{indent}{k}: {_scalar(v)}\n"
            for k, v in new.items()
            if k not in keys and k not in ("api_base", "api_key")
        ]
        out: list[str] = []
        for i, line in enumerate(lines):
            out += edits.get(i, [line])
            if i == model_line:
                out += insert_after_model
            if i == last_line:
                out += insert_at_end
        return out


def _parse(text: str) -> tuple[list[_Entry], int | None, str]:
    """``model_list`` entries, the line after the list's last entry, and the item indent."""
    try:
        root = yaml.compose(text)
    except yaml.YAMLError as error:
        raise ExportError(f"The config file is not valid YAML: {error}") from error
    if root is None:
        return [], None, "  "
    if not isinstance(root, yaml.MappingNode):
        raise ExportError("The config file should be a LiteLLM config.yaml with a model_list.")
    sequence = next((v for k, v in root.value if getattr(k, "value", None) == "model_list"), None)
    if sequence is None or not isinstance(sequence, yaml.SequenceNode):
        return [], None, "  "
    if sequence.flow_style:
        raise ExportError("Write model_list in block style (one '- model_name:' per entry).")
    lines = text.splitlines()
    entries: list[_Entry] = []
    item_indent = "  "
    for index, item in enumerate(sequence.value):
        if not isinstance(item, yaml.MappingNode):
            raise ExportError(f"model_list entry {index + 1} is not a mapping.")
        start = item.start_mark.line
        dash = lines[start][: item.start_mark.column]
        item_indent = dash[: len(dash) - len(dash.lstrip())] or ""
        name = ""
        params_node: yaml.MappingNode | None = None
        for key, value in item.value:
            if key.value == "model_name":
                name = str(value.value)
            elif key.value == "litellm_params" and isinstance(value, yaml.MappingNode):
                params_node = value
        loaded = yaml.safe_load(yaml.serialize(item)) or {}
        params = dict(loaded.get("litellm_params") or {})
        if params_node is not None and not params_node.flow_style and params_node.value:
            first_key = params_node.value[0][0]
            indent = " " * first_key.start_mark.column
        else:
            indent = " " * (item.start_mark.column + 4)
        end = _last_line(item) + 1
        entries.append(_Entry(index, name, start, end, params, params_node, indent))
    list_end = entries[-1].end if entries else sequence.end_mark.line
    return entries, list_end, item_indent


def _last_line(node: yaml.Node) -> int:
    """The last line (0-based) holding any of ``node``'s text."""
    if isinstance(node, yaml.MappingNode) and node.value and not node.flow_style:
        return _last_line(node.value[-1][1])
    if isinstance(node, yaml.SequenceNode) and node.value and not node.flow_style:
        return _last_line(node.value[-1])
    end = node.end_mark
    return end.line if end.column > 0 else max(end.line - 1, node.start_mark.line)


def _merge(old: Mapping[str, Any], target: Target) -> dict[str, Any]:
    """``litellm_params`` that call ``target`` and keep everything of the team's own."""
    wanted = target.params()
    same_provider = _prefix(str(old.get("model", ""))) == _prefix(target.model) and (
        target.api_base is None or target.api_base == old.get("api_base")
    )
    out: dict[str, Any] = {}
    for key, value in old.items():
        if key == "model":
            out[key] = wanted["model"]
        elif key in wanted:
            out[key] = wanted[key]
        elif key in _PROVIDER_KEYS and not same_provider:
            continue
        else:
            out[key] = value
    for key, value in wanted.items():
        out.setdefault(key, value)
    return out


def _rewrite_params(lines: list[str], entry: _Entry, new: dict[str, Any]) -> list[str]:
    """Rewrite a one-line flow-style ``litellm_params: {...}`` as a whole."""
    node = entry.node
    if node is None or node.start_mark.line != node.end_mark.line:
        raise ExportError(
            f"Write litellm_params of '{entry.name}' in block style (one key per line) and "
            "export again."
        )
    row = node.start_mark.line - entry.start
    text = lines[row]
    flow = "{" + ", ".join(f"{k}: {_scalar(v)}" for k, v in new.items()) + "}"
    return [
        *lines[:row],
        text[: node.start_mark.column] + flow + text[node.end_mark.column :],
        *lines[row + 1 :],
    ]


def _set_scalar(line: str, node: yaml.ScalarNode, value: Any) -> str:
    """``line`` with ``node``'s value replaced, keeping its quote style and any comment."""
    start, end = node.start_mark.column, node.end_mark.column
    quote = node.style if node.style in ('"', "'") else None
    text = _scalar(value)
    if quote and isinstance(value, str) and text == value and quote not in value:
        text = f"{quote}{value}{quote}"
    return line[:start] + text + line[end:]


def _scalar(value: Any) -> str:
    """``value`` as a YAML scalar, quoted only when it has to be."""
    if isinstance(value, Mapping | list):
        return yaml.safe_dump(value, default_flow_style=True, width=10_000).strip()
    dumped = yaml.safe_dump(value, default_flow_style=True, width=10_000)
    return dumped.removesuffix("\n").removesuffix("\n...").strip()


def _new_entry(name: str, was: str, target: Target, indent: str) -> list[str]:
    lines = [
        f"{indent}- model_name: {_scalar(name)}  # was {was}\n",
        f"{indent}  litellm_params:\n",
    ]
    lines += [f"{indent}    {k}: {_scalar(v)}\n" for k, v in target.params().items()]
    return lines


def _entries_in(text: str) -> list[_Entry]:
    try:
        return _parse(text)[0]
    except ExportError:
        return []


def _copy_entry(entries: Sequence[_Entry], model: str) -> Target | None:
    """The target an existing entry for ``model`` describes: by ``model_name`` first (its whole
    ``litellm_params``), else by the model it calls (only where it calls it).
    """
    named = [e for e in entries if e.name == model] or [
        e for e in entries if _key(e.name) == _key(model)
    ]
    calling = [e for e in entries if _key(str(e.params.get("model", ""))) == _key(model)]
    for entry in (*named, *calling):
        own = entry in named
        params = entry.params
        if not params.get("model"):
            continue
        key = params.get("api_key")
        env = None
        if isinstance(key, str) and key.startswith("os.environ/"):
            env = key.removeprefix("os.environ/")
        # Another alias's own settings (rpm, timeout, …) are its team's, not the model's.
        extras = tuple(
            (k, v) for k, v in params.items() if own and k not in ("model", "api_base", "api_key")
        )
        return Target(
            str(params["model"]),
            params.get("api_base"),
            env,
            extras=extras,
            name=entry.name,
            api_key=None if env else (str(key) if key is not None else None),
        )
    return None


# ---- the other two shapes -------------------------------------------------------------------


def _model_list(plan: _Plan) -> str:
    """A ``model_list`` block to paste when there is no config file to diff against."""
    if not plan.whole and not plan.add:
        return ""
    lines = ["model_list:\n"]
    for old, target in plan.whole:
        lines += [
            f"  - model_name: {_scalar(old)}  # keeps the name your code calls\n",
            "    litellm_params:\n",
            *[f"      {k}: {_scalar(v)}\n" for k, v in target.params().items()],
        ]
    for move, target in plan.add:
        lines += _new_entry(move.workload_id, move.alias or move.from_model, target, "  ")
    return "".join(lines)


def _patch(moves: Sequence[Move], targets: dict[str, Target]) -> list[str]:
    out = ["# One hunk per workload: replace the model string where the workload calls it."]
    for move in moves:
        target = targets[move.workload_id]
        strict = " (strict)" if move.critical else ""
        old = move.alias or move.from_model
        new = (target.name if move.alias and target.name else None) or target.model or target.name
        out += [
            f"--- a/{move.workload_id}",
            f"+++ b/{move.workload_id}",
            f"@@ {move.workload_id}{strict} @@",
            f'-    model="{old}",',
            f'+    model="{new}",',
        ]
    return out


def _prefix(model: str) -> str:
    match = _KNOWN_PREFIX.match(model)
    return match.group(0) if match else ""


def _key_ref(env: str | None) -> str | None:
    return f"os.environ/{env}" if env else None


def _key(model: str) -> str:
    """A model's identity regardless of route: ``hosted_vllm/Qwen/Qwen4-35B`` → ``qwen4-35b``."""
    return bare_model_id(model).rsplit("/", 1)[-1]


__all__ = [
    "ExportError",
    "Move",
    "Moves",
    "Target",
    "callers",
    "edited_config",
    "litellm_target",
    "moves_from_store",
    "render",
]
