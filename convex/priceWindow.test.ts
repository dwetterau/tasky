import { describe, expect, it } from "vitest";
import { buildPriceWindow, newYorkTime } from "./lib/priceWindow";

const HALF_HOUR = 30 * 60_000;
const iso = (time: number) => new Date(time).toISOString();
const session = (date: string, close = "16:00") => ({
  date,
  open: newYorkTime(date, "09:30"),
  close: newYorkTime(date, close),
});

describe("price window", () => {
  it("converts New York wall-clock times across daylight saving", () => {
    expect(iso(newYorkTime("2026-11-27", "09:30"))).toBe(
      "2026-11-27T14:30:00.000Z",
    );
    expect(iso(newYorkTime("2026-07-01", "1600"))).toBe(
      "2026-07-01T20:00:00.000Z",
    );
  });

  it("joins sessions end to end from the baseline close", () => {
    const baseline = session("2026-11-24");
    const first = session("2026-11-25");
    const early = session("2026-11-27", "13:00");
    const window = buildPriceWindow({
      baseline,
      sessions: [early, first],
      barMs: HALF_HOUR,
      now: early.open + 70 * 60_000,
      bars: {
        AAA: [
          { t: iso(baseline.close - HALF_HOUR), o: 99, c: 100 },
          { t: iso(first.open), o: 102, c: 103 },
          // Nothing trades again until the last bar of the day.
          { t: iso(first.close - HALF_HOUR), o: 104, c: 105 },
          { t: iso(early.open), o: 107, c: 108 },
        ],
        EMPTY: [],
      },
    })!;

    expect(window.baselineDate).toBe("2026-11-24");
    expect(window.sessions.map((entry) => entry.date)).toEqual([
      "2026-11-25",
      "2026-11-27",
    ]);
    // 14 points for the full day, then the open and two bar ends so far.
    expect(window.times).toHaveLength(14 + 3);
    const [quote] = window.quotes;
    expect(window.quotes).toHaveLength(1);
    expect(quote!.previousClose).toBe(100);
    expect(quote!.prices.slice(0, 3)).toEqual([102, 103, 103]);
    expect(quote!.prices[13]).toBe(105);
    expect(quote!.lastClose).toBe(105);
    expect(quote!.prices.slice(14)).toEqual([107, 108, 108]);
    expect(quote!.price).toBe(108);
  });

  it("returns nothing before the first session opens", () => {
    const first = session("2026-11-25");
    expect(
      buildPriceWindow({
        baseline: session("2026-11-24"),
        sessions: [first],
        barMs: HALF_HOUR,
        now: first.open - 1,
        bars: {},
      }),
    ).toBeNull();
  });
});
