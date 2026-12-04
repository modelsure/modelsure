"""Capture Amazon Bedrock calls made with boto3 (`bedrock-runtime`).

`converse` is captured in full: prompt, answer, tool calls and token counts, sampled like any
other call. `invoke_model` bodies are a byte stream the app reads once, so ModelSure never reads
them; those calls are sent as metadata only, with the token counts Bedrock returns in its
response headers. `converse_stream` and `invoke_model_with_response_stream` are not captured yet.

The patch sits on botocore's `BaseClient._make_api_call`, which every boto3 client goes through,
and does nothing for services other than `bedrock-runtime`.
"""

from __future__ import annotations

import functools
import importlib
import logging
import time
from collections.abc import Callable, Mapping
from typing import Any

from . import runtime
from .record import Call, system_text

log = logging.getLogger("modelsure")

_ORIGINAL = "__modelsure_original__"
_SERVICE = "bedrock-runtime"
_OPERATIONS = {"Converse", "InvokeModel"}
_MEDIA_PARTS = ("image", "document", "video", "audio")


def instrument_bedrock() -> bool:
    """Patch botocore if it is installed. True if Bedrock calls will be captured."""
    try:
        client_module = importlib.import_module("botocore.client")
    except Exception:
        return False
    base = client_module.BaseClient
    current = base.__dict__.get("_make_api_call")
    if current is None:
        return False
    if not hasattr(current, _ORIGINAL):
        base._make_api_call = _wrapper(current)
    return True


def uninstrument_bedrock() -> None:
    try:
        base = importlib.import_module("botocore.client").BaseClient
    except Exception:
        return
    current = base.__dict__.get("_make_api_call")
    if current is not None and hasattr(current, _ORIGINAL):
        base._make_api_call = getattr(current, _ORIGINAL)


def _wrapper(original: Callable[..., Any]) -> Callable[..., Any]:
    @functools.wraps(original)
    def make_api_call(self: Any, operation_name: str, api_params: Any) -> Any:
        rt = runtime.current()
        if rt is None or operation_name not in _OPERATIONS or _service(self) != _SERVICE:
            return original(self, operation_name, api_params)
        started_at = time.time()
        t0 = time.perf_counter()
        result = original(self, operation_name, api_params)
        try:
            record_call(rt, operation_name, api_params, result, started_at, t0)
        except Exception:
            log.debug("modelsure: could not record a Bedrock call", exc_info=True)
        return result

    setattr(make_api_call, _ORIGINAL, original)
    return make_api_call


def _service(client: Any) -> str:
    try:
        return str(client.meta.service_model.service_name)
    except Exception:
        return ""


def record_call(
    rt: runtime.Runtime,
    operation: str,
    params: Mapping[str, Any],
    result: Mapping[str, Any],
    started_at: float,
    t0: float,
) -> None:
    """Record one finished `Converse` or `InvokeModel` call."""
    from .instrument import enclosing_span_workload

    total_ms = (time.perf_counter() - t0) * 1000
    call = Call(
        model=str(params.get("modelId") or ""),
        provider="bedrock",
        started_at=started_at,
        total_ms=total_ms,
    )
    if operation == "InvokeModel":
        headers = (result.get("ResponseMetadata") or {}).get("HTTPHeaders") or {}
        call.input_tokens = _int(headers.get("x-amzn-bedrock-input-token-count"))
        call.output_tokens = _int(headers.get("x-amzn-bedrock-output-token-count"))
        rt.capture(call, body=False, framework_workload=enclosing_span_workload())
        return

    tools = (params.get("toolConfig") or {}).get("tools")
    call.tools = list(tools) if tools else None
    usage = result.get("usage") or {}
    cached = _int(usage.get("cacheReadInputTokens"))
    written = _int(usage.get("cacheWriteInputTokens")) or 0
    inputs = _int(usage.get("inputTokens"))
    # Bedrock counts cache reads and writes apart from `inputTokens`, as Anthropic does.
    call.input_tokens = None if inputs is None else inputs + (cached or 0) + written
    call.output_tokens = _int(usage.get("outputTokens"))
    call.cached_tokens = cached
    parts = ((result.get("output") or {}).get("message") or {}).get("content") or []
    answer = "".join(p["text"] for p in parts if isinstance(p.get("text"), str)) or None
    calls = [
        {
            "id": str(use.get("toolUseId", "")),
            "name": str(use.get("name", "")),
            "arguments": _json(use.get("input")),
        }
        for use in (p.get("toolUse") for p in parts)
        if isinstance(use, Mapping)
    ]
    call.tool_calls = calls or None
    system = system_text(*(s.get("text") for s in params.get("system") or () if "text" in s))
    rt.capture(
        call,
        messages=lambda: openai_messages(system, params.get("messages") or []),
        system=system,
        content=answer,
        framework_workload=enclosing_span_workload(),
    )


def openai_messages(system: str, messages: list[Any]) -> list[dict[str, Any]]:
    """Converse messages in the shape the server stores. Images and documents become markers."""
    out: list[dict[str, Any]] = [{"role": "system", "content": system}] if system else []
    for message in messages:
        texts: list[str] = []
        for part in message.get("content") or ():
            if isinstance(part.get("text"), str):
                texts.append(part["text"])
            elif "toolResult" in part:
                result = part["toolResult"]
                texts.extend(
                    c["text"] for c in result.get("content") or () if isinstance(c.get("text"), str)
                )
            else:
                kind = next((k for k in _MEDIA_PARTS if k in part), None)
                if kind:
                    texts.append(f"[{kind}]")
        out.append({"role": str(message.get("role") or "user"), "content": "\n".join(texts)})
    return out


def _int(value: Any) -> int | None:
    try:
        return int(value) if value is not None and not isinstance(value, bool) else None
    except (TypeError, ValueError):
        return None


def _json(value: Any) -> str:
    import json

    try:
        return json.dumps(value)
    except (TypeError, ValueError):
        return str(value)
