"""Which requests keep their prompt and answer: at most the share, at most the daily cap."""

from __future__ import annotations

from modelsure.sdk.sampling import SECONDS_PER_DAY, BodySampler

DAY = 20_000  # An arbitrary UTC day number.


class Clock:
    def __init__(self, at: float) -> None:
        self.now = at

    def __call__(self) -> float:
        return self.now


def run_day(
    sampler: BodySampler, clock: Clock, workload: str, requests: int, day: int = DAY
) -> int:
    """Spread `requests` evenly over one UTC day and count how many bodies were kept."""
    kept = 0
    for i in range(requests):
        clock.now = day * SECONDS_PER_DAY + (i + 0.5) * SECONDS_PER_DAY / requests
        kept += sampler.keep(workload, f"{workload}-{day}-{i}")
    return kept


def test_a_quiet_workload_keeps_about_the_share() -> None:
    clock = Clock(DAY * SECONDS_PER_DAY)
    sampler = BodySampler(0.05, 200, clock=clock, salt=b"fixed")
    kept = run_day(sampler, clock, "quiet", 1_000)
    assert 30 <= kept <= 70  # 5% of 1,000 is 50.


def test_a_busy_workload_never_passes_the_daily_cap() -> None:
    clock = Clock(DAY * SECONDS_PER_DAY)
    sampler = BodySampler(0.05, 200, clock=clock, salt=b"fixed")
    kept = run_day(sampler, clock, "busy", 45_000)
    assert 150 <= kept <= 200


def test_the_cap_is_spread_across_the_day_not_spent_in_the_morning() -> None:
    clock = Clock(DAY * SECONDS_PER_DAY)
    sampler = BodySampler(0.05, 200, clock=clock, salt=b"fixed")
    morning = afternoon = 0
    for i in range(45_000):
        clock.now = DAY * SECONDS_PER_DAY + (i + 0.5) * SECONDS_PER_DAY / 45_000
        if sampler.keep("busy", str(i)):
            if i < 22_500:
                morning += 1
            else:
                afternoon += 1
    assert afternoon >= 0.6 * morning


def test_a_spike_does_not_raise_what_is_stored() -> None:
    clock = Clock(DAY * SECONDS_PER_DAY)
    sampler = BodySampler(0.05, 200, clock=clock, salt=b"fixed")
    run_day(sampler, clock, "spiky", 2_000, day=DAY)
    kept = run_day(sampler, clock, "spiky", 200_000, day=DAY + 1)
    assert kept <= 200


def test_each_workload_has_its_own_cap_and_a_new_day_starts_afresh() -> None:
    late = (
        DAY * SECONDS_PER_DAY + SECONDS_PER_DAY - 60
    )  # 23:59, when today's pace is the whole day.
    clock = Clock(late)
    sampler = BodySampler(1.0, 3, clock=clock, salt=b"fixed")
    assert sum(sampler.keep("a", str(i)) for i in range(10)) == 3
    assert sum(sampler.keep("b", str(i)) for i in range(10)) == 3
    clock.now = late + 2 * SECONDS_PER_DAY
    assert sum(sampler.keep("a", f"later-{i}") for i in range(10)) == 3


def test_the_same_key_gets_the_same_answer() -> None:
    clock = Clock(DAY * SECONDS_PER_DAY)
    first = BodySampler(0.5, 10_000, clock=clock, salt=b"fixed")
    second = BodySampler(0.5, 10_000, clock=clock, salt=b"fixed")
    keys = [f"trace-{i}" for i in range(200)]
    assert [first.keep("w", k) for k in keys] == [second.keep("w", k) for k in keys]


def test_zero_share_keeps_nothing() -> None:
    sampler = BodySampler(0.0, 200)
    assert not any(sampler.keep("w", str(i)) for i in range(1_000))
