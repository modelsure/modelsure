"""Hosts retire models on different days: the audit reads where each model runs."""

from __future__ import annotations

from pathlib import Path

from modelsure.audit.report import build_report
from modelsure.audit.scanner import scan
from modelsure.feed import Feed

from .conftest import TODAY, write_tree

BICEP = """\
resource deployment 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = {
  name: 'chat'
  properties: {
    model: {
      format: 'OpenAI'
      name: 'gpt-4o-mini'
      version: '2024-07-18'
    }
  }
}
"""

ARM = """\
{
  "$schema": "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#",
  "resources": [
    {"type": "Microsoft.CognitiveServices/accounts/deployments",
     "properties": {"model": {"format": "OpenAI", "name": "gpt-4o-mini"}}}
  ]
}
"""


def _retirements(root: Path, feed: Feed, **options: object) -> set[tuple[str, str, str]]:
    report = build_report(scan(root, feed, **options), feed, today=TODAY)  # type: ignore[arg-type]
    return {
        (f["file"], f["host"] or "", f["on"])
        for f in report.to_json()["findings"]
        if f["event"] in ("retires", "retired", "retirement_announced")
    }


def test_bicep_and_arm_templates_are_read_as_azure(tmp_path: Path, feed: Feed) -> None:
    write_tree(tmp_path, {"infra/main.bicep": BICEP, "infra/azuredeploy.json": ARM})
    found = _retirements(tmp_path, feed)
    assert found == {
        ("infra/main.bicep", "azure", "2027-04-14"),
        ("infra/azuredeploy.json", "azure", "2027-04-14"),
    }


def test_each_host_has_its_own_date_and_host_picks_one(tmp_path: Path, feed: Feed) -> None:
    write_tree(tmp_path, {"app.py": 'MODEL = "gpt-4o-mini"\n'})
    # Where it runs is unknown, so both hosts' dates are shown.
    assert {on for _, _, on in _retirements(tmp_path, feed)} == {"2027-01-14", "2027-04-14"}
    assert _retirements(tmp_path, feed, host="azure") == {("app.py", "azure", "2027-04-14")}
    assert _retirements(tmp_path, feed, host="provider_api") == {
        ("app.py", "provider_api", "2027-01-14")
    }


def test_other_json_files_are_skipped(tmp_path: Path, feed: Feed) -> None:
    write_tree(tmp_path, {"package.json": '{"name": "gpt-4o-mini"}\n'})
    assert scan(tmp_path, feed).files_scanned == 0


def test_azure_openai_variables_are_read_with_the_azure_host(tmp_path: Path, feed: Feed) -> None:
    env = {"AZURE_OPENAI_DEPLOYMENT_MODEL": "gpt-4o-mini", "AZURE_OPENAI_API_KEY": "gpt-4o"}
    hits = scan(tmp_path, feed, include_env=True, environ=env).hits
    assert [(h.file, h.host) for h in hits] == [("env:AZURE_OPENAI_DEPLOYMENT_MODEL", "azure")]


def test_unknown_model_ids_are_listed_not_dropped(tmp_path: Path, feed: Feed) -> None:
    write_tree(
        tmp_path,
        {
            "config.yaml": "model_list:\n  - litellm_params:\n      model: gemini-9.9-ultra-fast\n",
            "app.py": 'VERSION = "1.2.3"\nURL = "https://example.com/v1"\n',
        },
    )
    unknown = scan(tmp_path, feed).unknown
    assert [u.written for u in unknown] == ["gemini-9.9-ultra-fast"]


def test_an_application_inference_profile_says_how_to_look_it_up(
    tmp_path: Path, feed: Feed
) -> None:
    arn = "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123"
    write_tree(tmp_path, {"app.py": f'MODEL = "{arn}"\n'})
    unknown = scan(tmp_path, feed).unknown
    assert len(unknown) == 1
    assert unknown[0].hint is not None and "get-inference-profile" in unknown[0].hint


def test_one_row_per_model_file_and_event(tmp_path: Path, feed: Feed) -> None:
    write_tree(tmp_path, {"app.py": 'A = "gpt-4o-mini"\nB = "gpt-4o-mini"\n'})
    report = build_report(scan(tmp_path, feed), feed, today=TODAY)
    rows = [(f.hit.file, f.event_name, f.when) for f in report.findings]
    assert len(rows) == len(set(rows))
