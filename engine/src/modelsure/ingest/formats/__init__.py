"""Parsers from each wire or file format into :class:`~modelsure.ingest.record.RequestRecord`."""

from modelsure.ingest.formats.litellm import (
    is_spend_log_row,
    parse_litellm,
    parse_litellm_batch,
    parse_litellm_item,
    parse_spend_log_row,
)
from modelsure.ingest.formats.native import parse_native, parse_native_item
from modelsure.ingest.formats.openai import is_openai_call, parse_openai_pair
from modelsure.ingest.formats.otlp import (
    RecentCalls,
    decode_protobuf,
    parse_otlp,
    parse_otlp_batch,
)

__all__ = [
    "RecentCalls",
    "decode_protobuf",
    "is_openai_call",
    "is_spend_log_row",
    "parse_litellm",
    "parse_litellm_batch",
    "parse_litellm_item",
    "parse_native",
    "parse_native_item",
    "parse_openai_pair",
    "parse_otlp",
    "parse_otlp_batch",
    "parse_spend_log_row",
]
