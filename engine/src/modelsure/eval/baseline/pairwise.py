"""The pairwise AI judge: shown two answers, it says which is better or that they tie.

Each comparison is asked twice with the answers swapped. Judges lean towards whichever answer
they see first; asking both ways cancels that lean, and when the two orders disagree we record a
tie rather than trust either one. The judge always sees the full system prompt and tool list,
because "better" only means something against the instructions the application gave.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Any, Literal

from modelsure.eval.types import BenchCase, Output
from modelsure.providers import ChatRequest, OpenAICompatClient

Winner = Literal["contender", "baseline", "tie"]

JUDGE_INSTRUCTIONS = """You are comparing two answers written by AI assistants for the same \
request. Decide which answer better follows the system prompt and serves the user: correct, \
complete, in the requested format, and no longer than needed. Ignore which answer comes first. \
If they are equally good, or differ only in wording, say TIE.

Reply with exactly one word: A, B or TIE."""

_VERDICT = re.compile(r"\b(TIE|A|B)\b")


@dataclass(frozen=True)
class JudgeOutcome:
    winner: Winner
    consistent_both_orders: bool
    input_tokens: int
    output_tokens: int

    def as_dict(self) -> dict[str, Any]:
        return {"winner": self.winner, "consistent_both_orders": self.consistent_both_orders}


def render_answer(output: Output) -> str:
    parts = []
    if output.content:
        parts.append(output.content)
    for call in output.tool_calls or []:
        parts.append(f"[calls tool {call['name']} with {call.get('arguments') or '{}'}]")
    return "\n".join(parts) or "[empty answer]"


def judge_prompt(case: BenchCase, first: Output, second: Output) -> list[dict[str, Any]]:
    """The messages sent to the judge for one order."""
    conversation = []
    for message in case.messages:
        content = message.get("content") or ""
        if message.get("tool_calls"):
            content += "".join(
                f"\n[calls tool {c['name']} with {c.get('arguments')}]"
                for c in message["tool_calls"]
            )
        conversation.append(f"[{message['role']}]\n{content}")
    tools = (
        "\n\nTools available to the assistant:\n" + json.dumps(case.tools, indent=1)
        if case.tools
        else ""
    )
    body = (
        "The conversation so far:\n\n"
        + "\n\n".join(conversation)
        + tools
        + f"\n\n<<<ANSWER A>>>\n{render_answer(first)}\n<<<END A>>>"
        + f"\n\n<<<ANSWER B>>>\n{render_answer(second)}\n<<<END B>>>"
        + "\n\nWhich answer is better? Reply A, B or TIE."
    )
    return [
        {"role": "system", "content": JUDGE_INSTRUCTIONS},
        {"role": "user", "content": body},
    ]


def parse_choice(text: str | None) -> Literal["A", "B", "TIE"] | None:
    match = _VERDICT.search((text or "").upper())
    return match.group(1) if match else None  # type: ignore[return-value]


async def judge_pair(
    client: OpenAICompatClient, model: str, case: BenchCase, baseline: Output, contender: Output
) -> JudgeOutcome:
    """Ask both orders and combine them into one outcome."""

    async def ask(first: Output, second: Output) -> tuple[str | None, int, int]:
        result = await client.chat(
            ChatRequest(
                model=model,
                messages=judge_prompt(case, first, second),
                temperature=0.0,
                max_tokens=8,
            )
        )
        return parse_choice(result.content), result.usage.input_tokens, result.usage.output_tokens

    forward, in1, out1 = await ask(baseline, contender)
    backward, in2, out2 = await ask(contender, baseline)
    as_forward = {"A": "baseline", "B": "contender", "TIE": "tie", None: None}[forward]
    as_backward = {"A": "contender", "B": "baseline", "TIE": "tie", None: None}[backward]
    consistent = as_forward is not None and as_forward == as_backward
    winner: Winner = as_forward if consistent else "tie"  # type: ignore[assignment]
    return JudgeOutcome(winner, consistent, in1 + in2, out1 + out2)
