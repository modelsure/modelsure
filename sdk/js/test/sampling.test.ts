// Which requests keep their prompt and answer: at most the share, at most the daily cap.

import { describe, expect, it } from "vitest";

import { BodySampler, SECONDS_PER_DAY } from "../src/sampling.js";

const DAY = 20_000; // An arbitrary UTC day number.

function sampler(rate: number, cap: number) {
  const clock = { now: DAY * SECONDS_PER_DAY };
  return { clock, sampler: new BodySampler(rate, cap, { clock: () => clock.now, salt: 42 }) };
}

/** Spread `requests` evenly over one UTC day and count how many bodies were kept. */
function runDay(s: ReturnType<typeof sampler>, workload: string, requests: number, day = DAY): number {
  let kept = 0;
  for (let i = 0; i < requests; i++) {
    s.clock.now = day * SECONDS_PER_DAY + ((i + 0.5) * SECONDS_PER_DAY) / requests;
    if (s.sampler.keep(workload, `${workload}-${day}-${i}`)) kept += 1;
  }
  return kept;
}

describe("BodySampler", () => {
  it("keeps about the share of a quiet workload", () => {
    const kept = runDay(sampler(0.05, 200), "quiet", 1_000);
    expect(kept).toBeGreaterThanOrEqual(30);
    expect(kept).toBeLessThanOrEqual(70);
  });

  it("never passes the daily cap on a busy workload", () => {
    const kept = runDay(sampler(0.05, 200), "busy", 45_000);
    expect(kept).toBeGreaterThanOrEqual(150);
    expect(kept).toBeLessThanOrEqual(200);
  });

  it("spreads the cap across the day instead of spending it in the morning", () => {
    const s = sampler(0.05, 200);
    let morning = 0;
    let afternoon = 0;
    for (let i = 0; i < 45_000; i++) {
      s.clock.now = DAY * SECONDS_PER_DAY + ((i + 0.5) * SECONDS_PER_DAY) / 45_000;
      if (s.sampler.keep("busy", String(i))) {
        if (i < 22_500) morning += 1;
        else afternoon += 1;
      }
    }
    expect(afternoon).toBeGreaterThanOrEqual(0.6 * morning);
  });

  it("does not store more during a spike", () => {
    const s = sampler(0.05, 200);
    runDay(s, "spiky", 2_000, DAY);
    expect(runDay(s, "spiky", 200_000, DAY + 1)).toBeLessThanOrEqual(200);
  });

  it("gives each workload its own cap, and starts afresh on a new day", () => {
    const s = sampler(1, 3);
    const late = DAY * SECONDS_PER_DAY + SECONDS_PER_DAY - 60; // 23:59, when today's pace is the whole day.
    s.clock.now = late;
    const count = (workload: string, prefix: string) =>
      Array.from({ length: 10 }, (_, i) => s.sampler.keep(workload, `${prefix}${i}`)).filter(Boolean).length;
    expect(count("a", "")).toBe(3);
    expect(count("b", "")).toBe(3);
    s.clock.now = late + 2 * SECONDS_PER_DAY;
    expect(count("a", "later-")).toBe(3);
  });

  it("gives the same key the same answer", () => {
    const keys = Array.from({ length: 200 }, (_, i) => `trace-${i}`);
    const first = sampler(0.5, 10_000).sampler;
    const second = sampler(0.5, 10_000).sampler;
    expect(keys.map((k) => first.keep("w", k))).toEqual(keys.map((k) => second.keep("w", k)));
  });

  it("keeps nothing at a zero share", () => {
    const s = new BodySampler(0, 200);
    expect(Array.from({ length: 1_000 }, (_, i) => s.keep("w", String(i))).some(Boolean)).toBe(false);
  });
});
