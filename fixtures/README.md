# ModelSure fixtures

The data contract between the engine and the web app, and the demo data built on it.

- [`types.ts`](types.ts) is the contract: every object the app reads. The engine's API answers are checked against it: `node scripts/contract-schema.mjs` turns it (with `app/src/data/DataSource.ts`) into `engine/tests/api/contract.schema.json`, and `--check` fails when that file is out of date. [`docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md#the-data-contract) explains how a change flows through.
- `data/*.json` is the demo data that `modelsure demo`, the static demo site and the app's tests show: one fictional company, **Halden Group**, over three weeks ending 2026-12-04. Every name, number and message in it is made up.

## Scenarios (`data/*.json`, one `Scenario` each)

| File | Story | Snapshots |
|---|---|---|
| `first-run` | One OpenAI-format JSONL, one workload (`support-triage`, 120 cases), 4 contenders, judge-only | `current` |
| `forced-migration` | Product team: gpt-4.1 and gpt-4o retire 2027-01-14. 5 workloads × 5 contenders, ranked, best option per workload | `current` |
| `fleet-cost` | LiteLLM chatbot fleet: 24 workloads × 4 contenders vs gemini-3.6-flash (doubles 2027-01-01, retires 2027-01-28). Drives the cost view | `current` |
| `agent-tools` | Bedrock procurement agent, step-level replay; 30 labels resolve the verdict; one contender fails tool-arg validation | `before`, `after` |
| `regression-caught` | `loan-eligibility` (critical): gemma looks fine on v2, drops the rate disclosure in Hinglish on v3; bench diff | `v2`, `v3` |
| `watch-release` | gemini-3.7-flash ships; the Watch adds a 5th column from cache; Slack message and PR comment text | `before`, `after` |
| `live-capture` | Chat team on ModelSure Cloud, two weeks after connecting the LiteLLM callback: 6 benches kept current from live traffic, capture per workload, a $600 December eval budget with early stopping, a proposed refresh (`upi-failure-v2`), a new workload (`fastag-recharge`), a review queue under a rubric with double review and agreement, curation for v3, one recorded sign-off | `current` |
| `onboarding` | Halden Payments (Halden Group's payments team), a new Cloud organisation on the morning it signs up (2026-12-04, as of 11:00): LiteLLM callback, 3 workloads on gpt-5.4, 2 models chosen, first run of 150 test cases per workload, no reviews yet. Carries `onboarding` (the six sign-up steps) and `account` (stub) | `current` |

v2 fields on the original six: every file gains `deployment` (self-hosted 0.4.0, Community), `members` (from activity actors: `dev.*` editor, `ops.*` admin, `reviewer.*` reviewer, `lead.*` approver) and `capture` (from sources). `regression-caught` adds a rubric and reviewer on labels (no agreement: empty state); `agent-tools` adds reviewer on labels and one finished assignment; `fleet-cost` and `watch-release` add a $500 `budget` and `live`; `first-run` has neither (Try state). Nothing else in those files changed.

v3 fields: every scenario gains `dashboard` (Home) and every check gains `plain_name` and `short_name`; `watch-release`'s release Slack message and PR comment are rewritten in the Simple form, with the earlier text kept in `text_detail`. Nothing else in the existing files changed (`check.mjs` and the generator keep every earlier figure byte-identical).

`models.json` is the model feed, in three parts:

- `models`: the **demo** models the scenarios use. Their ids, dates and prices are fixed by the stories (only the two Gemini Flash prices are `verified`; every other price is `illustrative`). Each entry also carries `access`, `tier` / `size_class`, `verified_on` and `source_url`, and either `catalogue_id` (the real model it stands for, with `differs_from_catalogue` listing the demo figures that differ) or `demo_only: true` (the id does not exist: `gemini-3.6-pro`, `qwen3.5-32b-instruct`, `gemma-4-27b-it`). Demo entries are never listed on `/models`.
- `catalogue`: the **real** models as of `catalogue_checked_on` (2026-12-04), closed and open weight, with tier or size class, modalities, tool calling, context, prices (`price_source` `verified` or `unconfirmed`, null when no list price was found), hosts, licence and commercial use, release and retirement dates, scheduled price changes, a derived `self_host` block for open-weight models, `source_url` and the fields that could not be confirmed (`unconfirmed`). Source of truth: `catalogue.json`. This is what `/models` lists.
- `retirements`: model versions retired in 2026 or retiring, as each provider lists them, with replacement and source.

To update the catalogue, edit `catalogue.json` and regenerate; `check.mjs` asserts every catalogue entry (enums, prices, dates, licence, self-host figures against the parameter count, sources) and that each demo entry's `differs_from_catalogue` matches the real model.

## Schema in one table

| Object | Where | Key fields |
|---|---|---|
| Org, Source, Workload | scenario | spend, volume, replay gaps, baseline, critical, replay level |
| Contender | scenario | model, endpoint kind, settings, prices, `price_source` |
| Bench | scenario | cases, strata, margin, lock hash, checks, labels, noise floor, baseline tokens |
| Snapshot | scenario | `bench_states` (labels up to `as_of`), runs, FDR, rankings, cost projection |
| Run | snapshot | `outcomes` (1 char per case), diff and interval, verdict, checks, judge, tokens, cost |
| Case | scenario | messages, baseline and contender outputs, failed checks, judge, reason, label |
| Watch, WatchEvent, Notification, BenchDiff, ActivityEntry | scenario | timeline and messages |
| Deployment, Member | scenario (v2) | mode, URLs, provider keys (Cloud: encrypted, last 4; self-hosted: env var); handle, role, access, workload scope, languages |
| CaptureSettings | scenario (v2) | default and per-workload sample rate, stored bodies against the cap, retention, redaction |
| EvalBudget, RunEstimate | scenario (v2), `live.next_run` | month, cap, spent, committed, saved by early stopping, allocation per workload, held runs |
| LiveState, BenchFreshness | scenario (v2) | records and bodies today, per-workload freshness (covers, JS shift, status, proposed bench), new workloads, next run |
| Rubric, ReviewAssignment, Agreement, CurationAction, SignOff | scenario (v2) | criteria and double-review share; reviewer queue; Wilson interval; actions for the next bench version; moves, run ids, diff hash |
| Dashboard, WorkloadStatus, NeedsYouItem, ChangeItem, DashboardSeries | scenario (v3) | Home: status per workload, spend, what needs you, what changed, daily series (live-capture only) |
| OnboardingState, ModelSuggestion, AccountStub | `onboarding` (v3) | step, connection and arrivals, workloads found, suggestions, chosen models, first run; user, orgs, usage, billing stub |

## Rules the frontend can rely on

- **Score per case:** agree 0, judged better +1, worse −1, tie 0, check or rule failure −1. `outcomes` holds them: `0 + - = x r`.
- **Interval:** paired mean ± z·se, with se including the judge-calibration term from labels (prediction-powered style). No labels means `judge_only` and a wide prior.
- **Verdict:** `ci_low ≥ −margin` switch; `ci_high < −margin` don't switch; else not enough evidence. Margin 5, or 2 for critical.
- **FDR:** each snapshot runs Benjamini–Hochberg over all cells; intervals use level 1 − max(R,1)·q/M (`fdr.ci_level`), so a cell is switch exactly when BH declares it non-inferior. Adding a column re-adjusts all cells. `ci95_*` is unadjusted.
- **Plans:** `cheapest_safe` moves a workload only to a switch contender; when the baseline retires and nothing passes, it takes the best available option, listed in `best_available`. `what_if` plans ignore verdicts and carry `workloads_not_switch`.
- **Cost:** `cost_delta_pct` = contender tokens × contender prices ÷ baseline tokens × baseline prices − 1. Reasoning tokens bill as output. Projections assume no prompt caching (see `caching`).
- **Cases:** a contender `output` of `null` means identical to the baseline. Case lists are ordered labelled, then disagreements, then agreements. watch-release carries case text for the new column only.
- **Rankings:** when the baseline retires, `best_contender_id` is the least-bad option even without a clean switch; `what_breaks` says why.
- Names, numbers and brands in case text are synthetic.
- **Early stopping** (live-capture only): a run checks at 30%, 40% … 90% of the bench and stops at the first checkpoint where its interval at the Bonferroni level 1 − q/M is already switch or don't switch. Such a run has `n` < `case_count` and `outcomes` of length `n`; its verdict cannot change under the FDR level. `cost_delta_pct` is per case. Saved = run cost × (case_count − n)/n.
- **Budget:** `spent_usd` = `run_cost_usd` of every non-cached run started in `month`; per workload likewise; `allocated_usd` = monthly × share of spend; `committed_usd` = the next scheduled run's estimate when it falls in the month. The estimate prices every cell at full bench size from the last runs.
- **Labels and review:** a label with `second_review: true` counts for agreement only, never for calibration or `label_count`. Agreement is percent agreement on A/B/tie between the first and second label of each double-reviewed case, with a 95% Wilson interval. Assignment `done` = assignment cases with a first label by the reviewer.
- **Freshness:** `sample_strata` (an extra field, not in `types.ts`) holds today's bodies by stratum. `covers_pct` = share of them in a bench stratum; `js_divergence` = Jensen–Shannon (bits) between the bench's strata shares and that sample; `drifting` above half the threshold, `refresh_proposed` above it or when a stratum missing from the bench is ≥ 5% of the sample.
- **Sign-off:** `diff_sha256` is the sha256 of the LiteLLM config diff built from the moves (same format as the watch-release PR comment).
- live-capture names its bench versions independently of the other files (its `loan-eligibility-v2` is not regression-caught's). Its workload volumes are a fifth of fleet-cost's (one gateway).

- **Home status** (`dashboard.workloads[]`, first match wins): `no_results` (no run on the current benchmark) · `decided` (the latest sign-off moving it; `traffic_still_on_current` = the workload's current model is still the move's `from`) · `retiring` (current model retires within 90 days of `as_of`; model = ranking's best, tag best available if switch, else closest option) · `better_option` (cheapest switch at ≤ −10% cost) · `needs_review` (cheapest not enough evidence at ≤ −10%) · `right_model`. "Cheapest" = lowest `cost_delta_pct`, then id. `unsettled_*` (retiring, better option) = the cheapest not-enough-evidence model at ≤ −10% that is cheaper than the model; saving = now − its monthly cost. `reviews_left` = an open assignment's remaining cases on the benchmark (its model in `review_model_id`), else `label_target − label_count` when > 0. Monthly figures come from `cost_projection.by_workload`; `days_left` counts calendar days from `as_of`.
- **Home spend**: `now_usd` = `current_monthly_usd`; `scheduled` = the earliest scheduled price; best = the `cheapest_safe` plan, its range = current − plan savings high/low; `decided_saving_usd` = Σ (now − model) over decided workloads.
- **Needs you**, oldest due first (`due_on`, then `at`): `review` per open assignment (`count` left of `total`, `model_id` its model, `ref` the assignment); `decision` per model that retiring workloads can move to as best available (`due_on` the retirement); `apply_decision` per sign-off whose workloads still run the current model (`model_id` = the current model the traffic still uses, `due_on` its first price change or retirement); `refresh` (`ref` the proposed benchmark); `new_workload` (`ref` the proposed name, `pct` its share today); `invite_pending` (`ref` the handle); `budget` (held runs); `source_issue` (degraded or paused source); `add_key` (onboarding: a suggested model with no key; `ref` the provider). `model_id` is always the model the sentence names.
- **What changed**, last 14 days, newest first: `model_released` (models.json release date, or the Watch's detection time; figures = answer counts when the scenario tested it, else empty: "not tested here"); `price_change` (`figures.ratio` from models.json; the date is the model's `scheduled_price.effective_on`); `retirement_announced` (the date is the model's `retires_on`); `tested` per model for Watch events that ran tests (not releases); `decision_recorded`; `benchmark_refreshed` (only when the new version is current, so a proposed refresh is a needs-you item instead); `workload_found`; `traffic_changing` (benchmark still current but changing; `figures.pct` = share of today's traffic it matches). `ref` points at the source record (event, sign-off, benchmark, proposed name).
- **Series** (live-capture only, 2026-11-20 … 2026-12-03): spend per workload with a weekday pattern whose 14-day mean is exactly `monthly_cost_usd / 30`; requests from `capture.records_per_day` from the moment the source connected, with the same pattern; kept in full at each day's sampling rate (loan-eligibility 5% → 20% at 2026-11-28 10:00); testing = `run_cost_usd` of runs started that day (Σ in December = `budget.spent_usd`). Series plus today matches the source's counted and kept requests within 1%.
- **Onboarding**: gemini-3.7-flash is suggested but not preselected: testing a Google model against gpt-5.4 fairly needs an AI judge from a third provider (Anthropic), and there is no Anthropic key yet; the same missing key is why claude-haiku-5-5 shows "Key needed". `est_cost_delta_pct` prices gpt-5.4's own tokens on the three benchmarks at the model's list price. The callback is rolled out pod by pod, so arrivals reach 100 requests in 6 minutes; benchmarks freeze at 10:15 once each workload has 150 requests kept in full at 5%.

- **Plain words**: every ModelSure sentence in the data (titles, summaries, check descriptions, snapshot and plan labels, cost notes, case reasons, activity, notes, gaps, event details) uses the plain-language vocabulary in `app/src/lib/terms.ts`, checked by `app/src/lib/plain.test.ts`. The generator writes the original wording and rewrites it as a last pass (`plainScenarioProse`), so no seed, hash or figure depends on it. Every notification's `text` is the Simple form and its earlier text is in `text_detail`. Customer content (system prompts, messages, model answers, tool schemas) and code values (ids, enums such as `role: 'baseline'` or a label's `human: 'contender'`) are untouched.

## Regenerate

```bash
node fixtures/generate.mjs           # writes data/*.json (deterministic)
node fixtures/generate.mjs --check   # writes, then validates (also: node fixtures/check.mjs; exits 1 on failure)
```

Text lives in `content-fleet.mjs`, `content-other.mjs`, `content-live.mjs`, `content-payments.mjs` (onboarding) and `content-plain.mjs` (plain check names) (live-capture's customer messages: terse, typos, Hinglish and Tanglish, masked identifiers). The only hand-set quality inputs are the behaviour profiles in `generate.mjs` (failure, disagreement and win rates per contender); every interval, verdict, cost and projection is computed from them. The v2 hand-set inputs are the live traffic mix per workload (strata shares, from which today's sample is drawn), sample rates, budget caps and the reviewers' error rates; spend, agreement, freshness and stored bodies are computed. `check.mjs` recomputes verdicts, intervals, calibration, FDR levels and cost deltas from the JSON alone, resolves every reference, and asserts the total stays at or under 4 MB. For v2 it also recomputes budget spend, saved and committed amounts, agreement and its interval, freshness and statuses, capture totals and early stops, checks modes and roles, and resolves every member, reviewer, assignment, case, curation, sign-off (including its diff hash) and audit reference. For v3 it recomputes every Home status with its own implementation of the Home status rule above, the spend panel, the needs-you and change lists, the daily series, the plain Slack and PR figures, the onboarding state and account, requires a plain name on every check, keeps retired words out of the new Simple text,, and pins the figures other packages quote.
