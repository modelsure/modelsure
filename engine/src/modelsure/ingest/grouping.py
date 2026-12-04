"""Which workload a request belongs to.

A workload is one job an application gives a model: "triage this ticket", "answer this
customer". Teams that label their traffic get exactly their labels. Everyone else gets a stable
fingerprint of what defines the job: the system prompt and the names of the tools on offer. User
messages are left out on purpose, since they differ on every call.
"""

from __future__ import annotations

import hashlib
import re

from modelsure.ingest.record import RequestRecord

_STOP_WORDS = {
    "a", "an", "and", "are", "as", "assistant", "be", "for", "from", "helpful", "i", "in", "is",
    "it", "of", "on", "or", "that", "the", "this", "to", "you", "your", "with", "will", "who",
    "always", "must", "should", "please", "reply", "respond", "only", "very",
}  # fmt: skip

_DIGITS = re.compile(r"\d+")
_SPACE = re.compile(r"\s+")


def explicit_workload(record: RequestRecord) -> str | None:
    """The workload the sender named: ``workload``, ``tags.agent_id`` or ``tags.workload``."""
    for value in (record.workload, record.tags.get("agent_id"), record.tags.get("workload")):
        if value and value.strip():
            return value.strip()
    return None


def fingerprint(record: RequestRecord) -> str:
    """A stable key for the record's workload.

    Named workloads key on their name (``name:<slug>``). Otherwise the key hashes the system
    prompt, with digits and whitespace normalised so a timestamp in the prompt does not split a
    workload, plus the sorted tool names.
    """
    named = explicit_workload(record)
    if named:
        return f"name:{slugify(named)}"
    prompt = _SPACE.sub(" ", _DIGITS.sub("0", record.system_prompt)).strip().lower()
    tools = ",".join(sorted(t["name"] for t in record.tools or []))
    digest = hashlib.sha256(f"{prompt}\x1f{tools}".encode()).hexdigest()[:16]
    return f"auto:{digest}"


def slugify(text: str, max_words: int = 6) -> str:
    """``"Support Triage (EU)"`` → ``"support-triage-eu"``."""
    words = re.findall(r"[a-z0-9]+", text.lower())
    return "-".join(words[:max_words]) or "workload"


def suggest_name(record: RequestRecord, key: str) -> str:
    """A readable workload id: the sender's name, else the gist of the system prompt."""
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
