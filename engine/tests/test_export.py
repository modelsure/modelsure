"""The config change `modelsure export` and the API print, per workload."""

from __future__ import annotations

from modelsure.config import Settings
from modelsure.export import Move, Moves, litellm_target, render

CONFIG = """\
model_list:
  # the model every workload calls today
  - model_name: chat
    litellm_params:
      model: vertex_ai/gemini-3.6-flash
      api_key: os.environ/VERTEX_KEY
  - model_name: qwen-local
    litellm_params:
      model: hosted_vllm/Qwen/Qwen4-35B-A3B
      api_base: http://gpu-box:8000/v1
      api_key: os.environ/VLLM_KEY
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
    ]
)


def _moves(*moves: Move, users: dict[str, set[str]]) -> Moves:
    return Moves(list(moves), "decisions", users)


def test_a_self_hosted_model_gets_its_prefix_base_and_key_reference() -> None:
    target = litellm_target(SETTINGS, "qwen4-35b-a3b", None)
    assert (target.model, target.api_base, target.api_key_env) == (
        "hosted_vllm/qwen4-35b-a3b",
        "http://gpu-box:8000/v1",
        "VLLM_KEY",
    )


def test_a_model_tested_through_the_gateway_copies_its_config_entry() -> None:
    target = litellm_target(SETTINGS, "qwen-local", "gateway", CONFIG)
    assert (target.model, target.api_base, target.api_key_env) == (
        "hosted_vllm/Qwen/Qwen4-35B-A3B",
        "http://gpu-box:8000/v1",
        "VLLM_KEY",
    )


def test_when_every_user_moves_the_entry_is_edited_in_place() -> None:
    moves = _moves(
        Move("support", "vertex_ai/gemini-3.6-flash", "qwen4-35b-a3b"),
        users={"gemini-3.6-flash": {"support"}},
    )
    diff = render(moves, SETTINGS, config_text=CONFIG)
    assert "-      model: vertex_ai/gemini-3.6-flash\n" in diff
    assert "+      model: hosted_vllm/qwen4-35b-a3b\n" in diff
    assert "+      api_base: http://gpu-box:8000/v1\n" in diff
    assert "-      api_key: os.environ/VERTEX_KEY\n" in diff
    assert "+      api_key: os.environ/VLLM_KEY\n" in diff
    assert "model_name: support" not in diff


def test_two_workloads_on_one_model_where_only_one_passes() -> None:
    # "support" passed on qwen; "billing" failed, so it keeps gemini.
    moves = _moves(
        Move("support", "vertex_ai/gemini-3.6-flash", "qwen4-35b-a3b"),
        users={"gemini-3.6-flash": {"support", "billing"}},
    )
    diff = render(moves, SETTINGS, config_text=CONFIG)
    assert "-      model: vertex_ai/gemini-3.6-flash" not in diff
    assert "+  - model_name: support  # was vertex_ai/gemini-3.6-flash\n" in diff
    assert "+      model: hosted_vllm/qwen4-35b-a3b\n" in diff
    assert "call the model name 'support' from it" in diff
    # The new entry goes inside model_list, before the next top-level section.
    added = diff.index("+  - model_name: support")
    assert added < diff.index(" general_settings:")


def test_without_a_config_file_a_block_to_paste() -> None:
    moves = _moves(
        Move("support", "gemini-3.6-flash", "qwen4-35b-a3b"),
        Move("billing", "gemini-3.6-flash", "qwen4-35b-a3b"),
        users={"gemini-3.6-flash": {"support", "billing"}},
    )
    text = render(moves, SETTINGS)
    assert text == (
        "model_list:\n"
        "  - model_name: gemini-3.6-flash  # keeps the name your code calls\n"
        "    litellm_params:\n"
        "      model: hosted_vllm/qwen4-35b-a3b\n"
        "      api_base: http://gpu-box:8000/v1\n"
        "      api_key: os.environ/VLLM_KEY\n"
    )


def test_answers_without_a_decision_are_labelled() -> None:
    moves = Moves(
        [Move("support", "gemini-3.6-flash", "qwen4-35b-a3b")],
        "latest",
        {"gemini-3.6-flash": {"support"}},
    )
    assert render(moves, SETTINGS).startswith("# No decision is recorded yet")


def test_patch_format_has_one_hunk_per_workload() -> None:
    moves = _moves(
        Move("support", "gemini-3.6-flash", "qwen4-35b-a3b", critical=True),
        users={"gemini-3.6-flash": {"support"}},
    )
    text = render(moves, SETTINGS, fmt="patch")
    assert "@@ support (strict) @@" in text
    assert '+    model="hosted_vllm/qwen4-35b-a3b",' in text
