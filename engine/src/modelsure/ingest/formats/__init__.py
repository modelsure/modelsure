"""Parsers from each wire or file format into :class:`~modelsure.ingest.record.RequestRecord`."""

from modelsure.ingest.formats.litellm import parse_litellm, parse_litellm_item
from modelsure.ingest.formats.native import parse_native, parse_native_item
from modelsure.ingest.formats.openai import parse_openai_pair
from modelsure.ingest.formats.otlp import parse_otlp

__all__ = [
    "parse_litellm",
    "parse_litellm_item",
    "parse_native",
    "parse_native_item",
    "parse_openai_pair",
    "parse_otlp",
]
