"""Which workload a request belongs to.

A workload is one job an application gives a model: "triage this ticket", "answer this
customer". Teams that label their traffic get exactly their labels. Everyone else gets a stable
fingerprint of what defines the job: the system prompt and the names of the tools on offer. User
messages are left out on purpose, since they differ on every call.
"""

from __future__ import annotations

import hashlib
import re
from collections.abc import Sequence

from modelsure.ingest.record import RequestRecord

DEFAULT_GROUP_BY: tuple[str, ...] = ("workload",)
"""Group by the sender's workload name, else by the fingerprint of system prompt and tools."""

_STOP_WORDS = {
    "a", "an", "and", "are", "as", "assistant", "be", "for", "from", "helpful", "i", "in", "is",
    "it", "of", "on", "or", "that", "the", "this", "to", "you", "your", "with", "will", "who",
    "always", "must", "should", "please", "reply", "respond", "only", "very",
}  # fmt: skip

# ASCII classes on purpose: the SDKs compute the same fingerprint in Python and JavaScript, and
# the two languages disagree about which non-ASCII characters are digits or spaces.
_DIGITS = re.compile(r"[0-9]+")
_SPACE = re.compile(r"[ \t\n\r\f\v]+")
_EDGE_FINGERPRINT = re.compile(r"^[0-9a-f]{16}$")
_ASCII_LOWER = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")


def explicit_workload(record: RequestRecord) -> str | None:
    """The workload the sender named: ``workload``, ``tags.agent_id`` or ``tags.workload``."""
    for value in (record.workload, record.tags.get("agent_id"), record.tags.get("workload")):
        if value and value.strip():
            return value.strip()
    return None


def prompt_fingerprint(system_prompt: str, tool_names: Sequence[str]) -> str:
    """16 hex digits that identify a job by its system prompt and the tools on offer.

    ASCII digits, whitespace and case are normalised so a timestamp in the prompt does not split
    a workload. The SDKs compute exactly this at the edge (``sdk/test-vectors/fingerprint.json``),
    so a call sent without its text still joins the workload its sampled siblings define.
    """
    prompt = _SPACE.sub(" ", _DIGITS.sub("0", system_prompt)).strip(" ").translate(_ASCII_LOWER)
    tools = ",".join(sorted(tool_names))
    return hashlib.sha256(f"{prompt}\x1f{tools}".encode()).hexdigest()[:16]


def base_key(record: RequestRecord) -> str:
    """``name:<slug>`` for a named workload, else ``auto:<fingerprint>``."""
    named = explicit_workload(record)
    if named:
        return f"name:{slugify(named)}"
    if record.fingerprint and _EDGE_FINGERPRINT.match(record.fingerprint):
        return f"auto:{record.fingerprint}"
    return "auto:" + prompt_fingerprint(
        record.system_prompt, [t["name"] for t in record.tools or []]
    )


def group_value(record: RequestRecord, field: str) -> str | None:
    """One ``group_by`` field's value for a record: ``model``, ``provider`` or ``tags.<name>``."""
    if field == "model":
        return record.model
    if field == "provider":
        return record.provider
    for prefix in ("tags.", "tag:"):
        if field.startswith(prefix):
            return record.tags.get(field.removeprefix(prefix))
    return None


def fingerprint(record: RequestRecord, group_by: Sequence[str] = DEFAULT_GROUP_BY) -> str:
    """A stable key for the record's workload.

    The base is the sender's name (``name:<slug>``) or, failing that, a hash of the system prompt
    and the sorted tool names (``auto:<16 hex>``). ``group_by`` can split it further: each field
    other than ``"workload"`` (``"model"``, ``"provider"``, ``"tags.tenant_id"``) that has a value
    is appended, so ``("workload", "tags.tenant_id")`` gives one workload per job and tenant.
    This is the hook behind the ``workloads.group_by`` setting.
    """
    key = base_key(record)
    for field in group_by:
        if field == "workload":
            continue
        value = group_value(record, field)
        if value:
            key += f"|{field}={slugify(value)}"
    return key


def slugify(text: str, max_words: int = 6) -> str:
    """``"Support Triage (EU)"`` → ``"support-triage-eu"``."""
    words = re.findall(r"[a-z0-9]+", text.lower())
    return "-".join(words[:max_words]) or "workload"


def suggest_name(record: RequestRecord, key: str) -> str:
    """A readable workload id: the sender's name, else the gist of the system prompt.

    Fields that ``group_by`` added to ``key`` are added to the name too (``support-acme``).
    """
    base = _base_name(record, key.split("|", 1)[0])
    extras = [part.split("=", 1)[1] for part in key.split("|")[1:] if "=" in part]
    return "-".join([base, *extras])


def _base_name(record: RequestRecord, key: str) -> str:
    named = explicit_workload(record)
    if named:
        return slugify(named)
    words = [w for w in re.findall(r"[a-z]+", record.system_prompt.lower()) if w not in _STOP_WORDS]
    if words:
        return "-".join(words[:3])
    if record.tools:
        return slugify(record.tools[0]["name"].replace("_", " "))
    return f"workload-{key.rsplit(':', 1)[-1][:6]}"


def task_type(record: RequestRecord) -> str:
    """A first guess at the contract's ``Workload.task_type``, refined after discovery."""
    if record.response_tool_calls or record.tools:
        return "agent-step"
    content = (record.response_content or "").lstrip()
    if content.startswith(("{", "[")):
        return "extraction"
    return "chat"
