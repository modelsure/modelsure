"""Turning decisions into a change someone can apply: a LiteLLM ``config.yaml`` diff.

The diff edits only the ``model:`` lines that name a model being replaced, and keeps every other
byte of the file (comments, order, spacing), so it reviews like a hand-written change.
"""

from __future__ import annotations

import difflib
import re

from modelsure.providers import bare_model_id

_MODEL_LINE = re.compile(
    r"^(?P<lead>\s*model:\s*)(?P<quote>[\"']?)(?P<value>[^\"'#\s]+)(?P=quote)(?P<rest>.*)$"
)


def _replacement(value: str, moves: dict[str, str]) -> str | None:
    """The new value for a ``model:`` entry, keeping any routing prefix (``openai/``)."""
    bare = bare_model_id(value)
    for old, new in moves.items():
        if bare == bare_model_id(old):
            prefix = value[: len(value) - len(value.split("/")[-1])] if "/" in value else ""
            return prefix + new
    return None


def litellm_config_diff(
    config_text: str, moves: dict[str, str], filename: str = "config.yaml"
) -> str:
    """A unified diff that moves each ``old model → new model`` in ``moves``. Empty if no match."""
    changed: list[str] = []
    for line in config_text.splitlines(keepends=True):
        match = _MODEL_LINE.match(line.rstrip("\n"))
        new = _replacement(match.group("value"), moves) if match else None
        if match and new:
            ending = "\n" if line.endswith("\n") else ""
            q = match.group("quote")
            line = f"{match.group('lead')}{q}{new}{q}{match.group('rest')}{ending}"
        changed.append(line)
    return "".join(
        difflib.unified_diff(
            config_text.splitlines(keepends=True),
            changed,
            fromfile=f"a/{filename}",
            tofile=f"b/{filename}",
        )
    )


def litellm_model_list(moves: dict[str, str]) -> str:
    """A ``model_list`` block to paste when there is no config file to diff against."""
    lines = ["model_list:"]
    for old, new in moves.items():
        lines += [
            f"  - model_name: {old}  # keeps the name your code calls",
            "    litellm_params:",
            f"      model: {new}",
        ]
    return "\n".join(lines) + "\n"
