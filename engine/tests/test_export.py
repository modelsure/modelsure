"""The config change `modelsure export` and the API print, per workload.

The config below is shaped like a real LiteLLM proxy config: a shared alias with two load-balanced
deployments, one alias per workload, self-hosted and Fireworks entries already present,
``os.environ/`` keys, ``litellm_params`` extras and comments. Whatever moves, the result must be a
config LiteLLM accepts, change only what the decision needs, and change nothing the second time.
"""

from __future__ import annotations

import itertools
from typing import Any

import pytest
import yaml

from modelsure.config import Settings
from modelsure.export import Move, Moves, callers, edited_config, litellm_target, render

CONFIG = """\
# LiteLLM proxy for the customer bots
model_list:
  # the model every workload calls today
  - model_name: chat
    litellm_params:
      model: vertex_ai/gemini-3.6-flash   # GA since November
      vertex_project: os.environ/VERTEX_PROJECT
      vertex_location: us-central1
      timeout: 30
      num_retries: 2
    model_info:
      id: chat-primary
  - model_name: chat  # second deployment, load-balanced
    litellm_params:
      model: gemini/gemini-3.6-flash
      api_key: os.environ/GEMINI_API_KEY
      rpm: 600
  # one alias per workload
  - model_name: triage-bot
    litellm_params:
      model: "vertex_ai/gemini-3.6-pro"
      vertex_project: os.environ/VERTEX_PROJECT
      max_tokens: 2048
  - model_name: summary-bot
    litellm_params:
      model: vertex_ai/gemini-3.6-pro
      vertex_project: os.environ/VERTEX_PROJECT
  # already on our own GPUs
  - model_name: qwen-local
    litellm_params:
      model: hosted_vllm/Qwen/Qwen4-35B-A3B
      api_base: http://gpu-box:8000/v1
      api_key: os.environ/VLLM_KEY
      max_tokens: 4096
  - model_name: gemma-fw
    litellm_params:
      model: fireworks_ai/accounts/fireworks/models/gemma-4-31b-it
      api_key: os.environ/FIREWORKS_API_KEY

litellm_settings:
  drop_params: true
  callbacks: ["generic_api"]

general_settings:
  master_key: os.environ/LITELLM_MASTER_KEY
"""

SETTINGS = Settings(
    endpoints=[
        {"name": "gateway", "base_url": "http://localhost:4000/v1", "kind": "litellm"},
        {
            "name": "gpu",
            "base_url": "http://gpu-box:8000/v1",
            "kind": "vllm",
            "api_key_env": "VLLM_KEY",
            "models": ["qwen4-35b-a3b"],
        },
        {
            "name": "fireworks",
            "base_url": "https://api.fireworks.ai/inference/v1",
            "kind": "fireworks",
            "api_key_env": "FIREWORKS_API_KEY",
        },
    ]
)
#: Who calls what in the config above: support and billing share "chat"; triage and summary each
#: have their own alias on the same Gemini Pro model.
USERS = {"gemini-3.6-flash": {"support", "billing"}, "gemini-3.6-pro": {"triage", "summary"}}
ALIASES = {
    "chat": {"support", "billing"},
    "triage-bot": {"triage"},
    "summary-bot": {"summary"},
}
CALLS = {"support": "chat", "billing": "chat", "triage": "triage-bot", "summary": "summary-bot"}
CURRENT = {
    "support": "gemini-3.6-flash",
    "billing": "gemini-3.6-flash",
    "triage": "gemini-3.6-pro",
    "summary": "gemini-3.6-pro",
}


def _move(workload: str, to: str, endpoint: str | None = None) -> Move:
    return Move(workload, CURRENT[workload], to, endpoint, alias=CALLS[workload])


def _moves(*moves: Move) -> Moves:
    return Moves(list(moves), "decisions", USERS, ALIASES)


def _entries(text: str) -> list[dict[str, Any]]:
    return list(yaml.safe_load(text)["model_list"])


def _by_name(text: str) -> dict[str, list[dict[str, Any]]]:
    out: dict[str, list[dict[str, Any]]] = {}
    for entry in _entries(text):
        out.setdefault(entry["model_name"], []).append(entry["litellm_params"])
    return out


# ---- where the new model is called ----------------------------------------------------------


def test_a_self_hosted_model_gets_its_prefix_base_and_key_reference() -> None:
    target = litellm_target(SETTINGS, "qwen4-35b-a3b", None)
    assert (target.model, target.api_base, target.api_key_env) == (
        "hosted_vllm/qwen4-35b-a3b",
        "http://gpu-box:8000/v1",
        "VLLM_KEY",
    )


def test_a_model_already_in_the_config_copies_its_whole_entry() -> None:
    target = litellm_target(SETTINGS, "qwen-local", "gateway", CONFIG)
    assert target.params() == {
        "model": "hosted_vllm/Qwen/Qwen4-35B-A3B",
        "api_base": "http://gpu-box:8000/v1",
        "api_key": "os.environ/VLLM_KEY",
        "max_tokens": 4096,
    }
    assert target.name == "qwen-local"


def test_a_model_on_fireworks_keeps_the_fireworks_prefix_and_key() -> None:
    target = litellm_target(SETTINGS, "gemma-4-31b-it", "fireworks")
    assert target.params() == {
        "model": "fireworks_ai/gemma-4-31b-it",
        "api_base": "https://api.fireworks.ai/inference/v1",
        "api_key": "os.environ/FIREWORKS_API_KEY",
    }


def test_a_gateway_model_not_in_the_file_is_never_written_without_its_provider() -> None:
    target = litellm_target(SETTINGS, "gemma-4-26b", "gateway")
    assert not target.resolved
    text = render(_moves(_move("triage", "gemma-4-26b", "gateway")), SETTINGS)
    assert "model: gemma-4-26b" not in text
    assert "give it the same litellm_params as your 'gemma-4-26b' entry" in text


# ---- editing the file -----------------------------------------------------------------------


def test_when_everyone_on_an_alias_moves_it_is_edited_in_place() -> None:
    moves = _moves(_move("support", "qwen4-35b-a3b"), _move("billing", "qwen4-35b-a3b"))
    after = edited_config(moves, SETTINGS, CONFIG)
    chat = _by_name(after)["chat"]
    # Both deployments become the one model they move to, called the way the existing qwen-local
    # entry calls it; the team's own extras stay and Vertex's settings go.
    assert chat == [
        {
            "model": "hosted_vllm/Qwen/Qwen4-35B-A3B",
            "api_base": "http://gpu-box:8000/v1",
            "api_key": "os.environ/VLLM_KEY",
            "timeout": 30,
            "num_retries": 2,
        }
    ]
    assert "model_info:\n      id: chat-primary" in after
    assert "# GA since November" in after  # the comment on the edited line stays
    assert "model_name: support" not in after


def test_two_workloads_on_one_alias_where_only_one_passes() -> None:
    moves = _moves(_move("support", "qwen4-35b-a3b"))
    diff = render(moves, SETTINGS, config_text=CONFIG)
    assert "-      model: vertex_ai/gemini-3.6-flash" not in diff
    assert "+  - model_name: support  # was chat\n" in diff
    assert "+      model: hosted_vllm/Qwen/Qwen4-35B-A3B\n" in diff
    assert "call the model name 'support' from it" in diff
    # The new entry goes inside model_list, before the next top-level section.
    assert diff.index("+  - model_name: support") < diff.index(" litellm_settings:")


def test_an_alias_per_workload_moves_only_that_workload() -> None:
    # triage and summary run on the same model under their own names: only triage moves.
    moves = _moves(_move("triage", "gemma-4-31b-it", "fireworks"))
    after = edited_config(moves, SETTINGS, CONFIG)
    named = _by_name(after)
    assert named["triage-bot"] == [
        {
            "model": "fireworks_ai/accounts/fireworks/models/gemma-4-31b-it",
            "api_key": "os.environ/FIREWORKS_API_KEY",
            "max_tokens": 2048,
        }
    ]
    assert named["summary-bot"] == _by_name(CONFIG)["summary-bot"]
    assert 'model: "fireworks_ai/accounts/fireworks/models/gemma-4-31b-it"' in after


def test_same_provider_keeps_its_key_and_base() -> None:
    # gemini/ to gemini/: the key LiteLLM already uses for that provider stays.
    config = (
        "model_list:\n  - model_name: fast\n    litellm_params:\n"
        "      model: gemini/gemini-3.6-flash\n      api_key: os.environ/GEMINI_API_KEY\n"
    )
    moves = Moves([Move("w", "gemini-3.6-flash", "gemini/gemma-4-26b-it", alias="fast")],
                  "decisions", {"gemini-3.6-flash": {"w"}}, {"fast": {"w"}})  # fmt: skip
    assert _by_name(edited_config(moves, None, config))["fast"] == [
        {"model": "gemini/gemma-4-26b-it", "api_key": "os.environ/GEMINI_API_KEY"}
    ]


def test_without_a_config_file_a_block_to_paste() -> None:
    moves = _moves(_move("support", "qwen4-35b-a3b"), _move("billing", "qwen4-35b-a3b"))
    assert render(moves, SETTINGS) == (
        "model_list:\n"
        "  - model_name: chat  # keeps the name your code calls\n"
        "    litellm_params:\n"
        "      model: hosted_vllm/qwen4-35b-a3b\n"
        "      api_base: http://gpu-box:8000/v1\n"
        "      api_key: os.environ/VLLM_KEY\n"
    )
    assert yaml.safe_load(render(moves, SETTINGS))["model_list"][0]["model_name"] == "chat"


def test_answers_without_a_decision_are_labelled() -> None:
    moves = Moves([_move("support", "qwen4-35b-a3b")], "latest", USERS, ALIASES)
    assert render(moves, SETTINGS).startswith("# No decision is recorded yet")


def test_patch_format_has_one_hunk_per_workload() -> None:
    moves = Moves(
        [Move("support", "gemini-3.6-flash", "qwen4-35b-a3b", critical=True)],
        "decisions",
        {"gemini-3.6-flash": {"support"}},
    )
    text = render(moves, SETTINGS, fmt="patch")
    assert "@@ support (strict) @@" in text
    assert '-    model="gemini-3.6-flash",' in text
    assert '+    model="hosted_vllm/qwen4-35b-a3b",' in text


def test_patch_format_through_a_gateway_names_the_gateway_model() -> None:
    text = render(_moves(_move("support", "qwen4-35b-a3b")), SETTINGS, fmt="patch",
                  config_text=CONFIG)  # fmt: skip
    assert '-    model="chat",' in text and '+    model="qwen-local",' in text


def test_a_file_already_changed_says_so() -> None:
    moves = _moves(_move("support", "qwen4-35b-a3b"), _move("billing", "qwen4-35b-a3b"))
    after = edited_config(moves, SETTINGS, CONFIG)
    assert render(moves, SETTINGS, config_text=after) == "# config.yaml already has this change.\n"


# ---- properties over every combination of moves ---------------------------------------------

_CANDIDATES = [("qwen4-35b-a3b", None), ("gemma-4-31b-it", "fireworks"), ("qwen-local", "gateway")]
_SCENARIOS = [
    tuple(_move(w, to, ep) for w, (to, ep) in zip(workloads, picks, strict=True))
    for size in (1, 2, 3)
    for workloads in itertools.combinations(CALLS, size)
    for picks in itertools.product(_CANDIDATES, repeat=size)
]


@pytest.mark.parametrize("chosen", _SCENARIOS, ids=lambda c: "+".join(m.workload_id for m in c))
def test_every_change_is_valid_minimal_and_idempotent(chosen: tuple[Move, ...]) -> None:
    moves = _moves(*chosen)
    once = edited_config(moves, SETTINGS, CONFIG)
    before, after = _entries(CONFIG), _entries(once)

    # LiteLLM would accept it: every entry has a name and a model with a provider prefix.
    for entry in after:
        assert entry["model_name"] and "/" in entry["litellm_params"]["model"]
        key = entry["litellm_params"].get("api_key")
        assert key is None or str(key).startswith("os.environ/")
    # Nothing is duplicated.
    keys = [yaml.safe_dump(e, sort_keys=True) for e in after]
    assert len(keys) == len(set(keys))
    # Nothing unrelated changes: only names a moving workload calls (or is named) are touched.
    touched = {m.alias for m in chosen} | {m.workload_id for m in chosen}
    untouched_before = [e for e in before if e["model_name"] not in touched]
    untouched_after = [e for e in after if e["model_name"] not in touched]
    assert untouched_before == untouched_after
    for line in CONFIG.splitlines():
        if line.lstrip().startswith("#") and "second deployment" not in line:
            assert line in once.splitlines()
    assert yaml.safe_load(once)["litellm_settings"] == yaml.safe_load(CONFIG)["litellm_settings"]
    # Every moving workload now reaches its new model under the name it calls or its own name.
    named = _by_name(once)
    for move in chosen:
        reached = named.get(move.workload_id) or named[move.alias or ""]
        model = reached[0]["model"].lower()
        assert move.to_model.split("-")[0] in model or "qwen" in model
    # Exporting again changes nothing.
    assert edited_config(moves, SETTINGS, once) == once
    assert "already has this change" in render(moves, SETTINGS, config_text=once)


def test_flow_style_params_are_rewritten_on_their_line() -> None:
    config = (
        "model_list:\n  - model_name: chat\n    litellm_params: {model: openai/gpt-5, rpm: 5}\n"
    )
    moves = Moves([Move("w", "gpt-5", "qwen4-35b-a3b", alias="chat")], "decisions",
                  {"gpt-5": {"w"}}, {"chat": {"w"}})  # fmt: skip
    after = edited_config(moves, SETTINGS, config)
    assert _by_name(after)["chat"] == [
        {
            "model": "hosted_vllm/qwen4-35b-a3b",
            "api_base": "http://gpu-box:8000/v1",
            "api_key": "os.environ/VLLM_KEY",
            "rpm": 5,
        }
    ]


class _Logged:
    """The model names each workload's traffic called, as the store reports them. A LiteLLM log
    whose model name is the model itself records none."""

    def workload_model_groups(self, org_id: str) -> dict[str, set[str]]:
        return {"notes": {"summary-bot"}}


def test_workloads_calling_the_model_by_its_own_name_move_it_whole() -> None:
    # Three workloads call gemini-3.6-flash by that name; a fourth reaches the same model through
    # its own name, summary-bot. When the three move, their entry moves, not three new ones.
    workloads = [{"id": w} for w in ("support", "billing", "triage", "notes")]
    users, alias_users, aliases = callers(
        _Logged(), "org", workloads, lambda _: "gemini/gemini-3.6-flash"
    )
    assert users == {"gemini-3.6-flash": {"support", "billing", "triage"}}
    assert aliases == {"notes": "summary-bot"}
    config = """\
model_list:
  - model_name: gemini-3.6-flash
    litellm_params:
      model: gemini/gemini-3.6-flash
      api_key: os.environ/GEMINI_API_KEY
  - model_name: summary-bot
    litellm_params:
      model: gemini/gemini-3.6-flash
      api_key: os.environ/GEMINI_API_KEY
"""
    moves = Moves(
        [Move(w, "gemini-3.6-flash", "qwen4-35b-a3b") for w in ("support", "billing", "triage")],
        "decisions",
        users,
        alias_users,
    )
    after = edited_config(moves, SETTINGS, config)
    assert [(e["model_name"], e["litellm_params"]["model"]) for e in _entries(after)] == [
        ("gemini-3.6-flash", "hosted_vllm/qwen4-35b-a3b"),
        ("summary-bot", "gemini/gemini-3.6-flash"),
    ]
