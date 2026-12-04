"""Calling models: an OpenAI-compatible client and the price catalogue."""

from modelsure.providers.openai_compat import (
    ChatRequest,
    ChatResult,
    ClientPool,
    OpenAICompatClient,
    ProviderError,
    Usage,
)
from modelsure.providers.prices import ModelInfo, PriceCatalogue, bare_model_id, guess_provider

__all__ = [
    "ChatRequest",
    "ChatResult",
    "ClientPool",
    "ModelInfo",
    "OpenAICompatClient",
    "PriceCatalogue",
    "ProviderError",
    "Usage",
    "bare_model_id",
    "guess_provider",
]
