"""Turn on an installed LangChain instrumentor, so LangChain and LangGraph calls are seen.

LangChain calls models through its own classes (`ChatOpenAI`, `ChatBedrockConverse`, …), so
patching the provider clients alone misses some calls and never sees the run or node a call
belongs to. The OpenTelemetry instrumentors for LangChain see both. ModelSure does not depend on
them; if one is installed (`pip install opentelemetry-instrumentation-langchain`, or
`openinference-instrumentation-langchain` with Arize Phoenix), `modelsure.init()` turns it on
and reads its spans through `ModelSureSpanProcessor`, with workloads named `<run name>/<node>`.
"""

from __future__ import annotations

import importlib
import importlib.util
import logging

log = logging.getLogger("modelsure")

#: (module, class) of the instrumentors tried, in order. The first one installed is used.
INSTRUMENTORS = (
    ("opentelemetry.instrumentation.langchain", "LangchainInstrumentor"),
    ("openinference.instrumentation.langchain", "LangChainInstrumentor"),
)


def instrument_frameworks_now() -> list[str]:
    """Turn on the first installed LangChain instrumentor. Returns its module name, if any."""
    if importlib.util.find_spec("langchain_core") is None:
        return []
    for module_name, class_name in INSTRUMENTORS:
        try:
            instrumentor = getattr(importlib.import_module(module_name), class_name)()
            if not getattr(instrumentor, "is_instrumented_by_opentelemetry", False):
                instrumentor.instrument()
        except ImportError:
            continue
        except Exception:
            log.debug("modelsure: could not turn on %s", module_name, exc_info=True)
            continue
        return [module_name]
    return []
