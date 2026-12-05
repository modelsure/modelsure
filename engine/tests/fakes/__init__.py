"""Reusable test doubles: a fake OpenAI-compatible endpoint and synthetic traffic.

from fakes import start_fake_openai
fake = start_fake_openai()          # models: fake-base, fake-same, fake-worse, ...
...
fake.stop()
"""

from .openai_server import (
    DEFAULT_BEHAVIOURS,
    FAKE_PRICES,
    FakeOpenAI,
    Reply,
    broken_json,
    identical,
    judge,
    rate_limited,
    reference_answer,
    slightly_worse,
    slow,
    start_fake_openai,
)
from .traffic import Call, as_litellm_log, litellm_batch, make_calls, native_batch, otlp_batch

__all__ = [
    "DEFAULT_BEHAVIOURS",
    "FAKE_PRICES",
    "Call",
    "FakeOpenAI",
    "Reply",
    "as_litellm_log",
    "broken_json",
    "identical",
    "judge",
    "litellm_batch",
    "make_calls",
    "native_batch",
    "otlp_batch",
    "rate_limited",
    "reference_answer",
    "slightly_worse",
    "slow",
    "start_fake_openai",
]
