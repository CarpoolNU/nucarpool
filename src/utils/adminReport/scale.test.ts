import {
  bandScale,
  dateTicks,
  linearScale,
  niceStep,
  tickLabel,
} from "./scale";

/**
 * The report charts' arithmetic (SCRUM-837): data to coordinates, axis
 * bounds and tick choice, checked before anything draws.
 */

const PLOT = { start: 200, end: 100 }; // a y axis: 0 at the bottom (200)

describe("niceStep", () => {
  it.each([
    [10, 5, true, 5],
    [100, 5, true, 25],
    [7, 5, true, 2],
    [3, 5, true, 1],
    [4_900, 5, true, 2_000],
  ])(
    "covers a span of %d in %d ticks with a round step",
    (span, ticks, integer, expected) => {
      expect(niceStep(span, ticks, integer)).toBe(expected);
    },
  );

  it("never returns a fractional step for counts", () => {
    for (const span of [0.3, 1, 2, 3, 9, 11, 47, 999]) {
      expect(Number.isInteger(niceStep(span, 5, true))).toBe(true);
    }
  });
});

describe("linearScale", () => {
  it("includes zero, rounds the top up to a tick, and maps linearly", () => {
    const scale = linearScale({
      min: 3,
      max: 87,
      ...PLOT,
      maxTicks: 5,
      zero: true,
    });
    expect(scale.min).toBe(0);
    expect(scale.max).toBeGreaterThanOrEqual(87);
    expect(scale.ticks[0]).toBe(0);
    expect(scale.ticks[scale.ticks.length - 1]).toBe(scale.max);
    expect(scale.ticks.length).toBeLessThanOrEqual(5);
    expect(scale.at(0)).toBe(200);
    expect(scale.at(scale.max)).toBe(100);
    // Linear: the midpoint of the domain is the midpoint of the range.
    expect(scale.at(scale.max / 2)).toBeCloseTo(150, 6);
  });

  it("spaces ticks evenly by its step", () => {
    const scale = linearScale({
      min: 0,
      max: 5_118,
      ...PLOT,
      maxTicks: 5,
      zero: true,
    });
    scale.ticks.forEach((tick, index) => expect(tick).toBe(index * scale.step));
  });

  it("opens an all-zero domain to 0–1, so every mark sits on the baseline", () => {
    const scale = linearScale({
      min: 0,
      max: 0,
      ...PLOT,
      maxTicks: 5,
      zero: true,
    });
    expect([scale.min, scale.max]).toEqual([0, 1]);
    expect(scale.at(0)).toBe(200);
  });

  it("opens a flat non-zero series around its value when zero is not required", () => {
    const scale = linearScale({
      min: 4_012,
      max: 4_012,
      ...PLOT,
      maxTicks: 5,
      zero: false,
    });
    expect(scale.min).toBeLessThan(4_012);
    expect(scale.max).toBeGreaterThan(4_012);
  });

  it("does not start a running total at zero unless asked", () => {
    const scale = linearScale({
      min: 1_262,
      max: 1_489,
      ...PLOT,
      maxTicks: 5,
      zero: false,
    });
    expect(scale.min).toBeGreaterThan(0);
    expect(scale.min).toBeLessThanOrEqual(1_262);
    expect(scale.max).toBeGreaterThanOrEqual(1_489);
  });

  it("clamps values outside the domain to its ends", () => {
    const scale = linearScale({
      min: 0,
      max: 10,
      ...PLOT,
      maxTicks: 5,
      zero: true,
    });
    expect(scale.at(-5)).toBe(200);
    expect(scale.at(1e9)).toBe(100);
  });

  it("keeps an extreme value on a readable number of ticks", () => {
    const scale = linearScale({
      min: 0,
      max: 12_345_678,
      ...PLOT,
      maxTicks: 5,
      zero: true,
    });
    expect(scale.ticks.length).toBeLessThanOrEqual(5);
    expect(scale.max).toBeGreaterThanOrEqual(12_345_678);
  });
});

describe("bandScale", () => {
  it("centres equal slots and caps a mark's thickness", () => {
    const band = bandScale({
      count: 4,
      start: 0,
      end: 400,
      fill: 0.5,
      maxThickness: 14,
    });
    expect(band.step).toBe(100);
    expect([0, 1, 2, 3].map(band.centre)).toEqual([50, 150, 250, 350]);
    expect(band.thickness).toBe(14);
  });

  it("thins marks for a long series rather than overlapping them", () => {
    const band = bandScale({
      count: 366,
      start: 0,
      end: 300,
      fill: 0.72,
      maxThickness: 14,
    });
    expect(band.thickness).toBeLessThan(band.step);
  });
});

describe("tickLabel", () => {
  it("writes counts in full below 10,000 and compactly above", () => {
    expect(tickLabel(2_500, 5_000)).toBe("2,500");
    expect(tickLabel(20_000, 40_000)).toBe("20K");
    expect(tickLabel(2_500, 40_000)).toBe("2.5K");
    expect(tickLabel(1_500_000, 2_000_000)).toBe("1.5M");
    expect(tickLabel(0, 40_000)).toBe("0K");
  });
});

const days = (start: string, count: number) => {
  const [y, m, d] = start.split("-").map(Number);
  return Array.from({ length: count }, (_, index) =>
    new Date(Date.UTC(y, m - 1, d + index)).toISOString().slice(0, 10),
  );
};

const weeks = (start: string, count: number) =>
  days(start, count * 7).filter((_, index) => index % 7 === 0);

describe("dateTicks", () => {
  it("labels every day of a short range when the labels fit", () => {
    const ticks = dateTicks({
      dates: days("2026-12-02", 7),
      granularity: "daily",
      width: 400,
      minSpacing: 34,
    });
    expect(ticks.map((tick) => tick.index)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(ticks[0].label).toBe("Dec 2");
  });

  it("thins to Mondays for a month of days", () => {
    const dates = days("2026-11-09", 30);
    const ticks = dateTicks({
      dates,
      granularity: "daily",
      width: 180,
      minSpacing: 34,
    });
    expect(ticks.length).toBeGreaterThan(1);
    for (const tick of ticks) {
      const [y, m, d] = dates[tick.index].split("-").map(Number);
      expect(new Date(Date.UTC(y, m - 1, d)).getUTCDay()).toBe(1);
    }
  });

  it("switches a long range to month labels, with the year at the first and at January", () => {
    const dates = weeks("2025-12-08", 53);
    const ticks = dateTicks({
      dates,
      granularity: "weekly",
      width: 420,
      minSpacing: 34,
    });
    expect(ticks[0].label).toMatch(/^[A-Z][a-z]{2} \d{4}$/);
    const january = ticks.find((tick) => tick.label.startsWith("Jan"));
    expect(january?.label).toBe("Jan 2026");
    // Never a label at a point two weeks into a month: the first period
    // labelled is one that begins a month.
    expect(dates[ticks[0].index].slice(8)).not.toBe("08");
  });

  it("never places two labels closer than the minimum spacing, for any range", () => {
    for (const [granularity, dates] of [
      ["daily", days("2026-01-01", 30)],
      ["daily", days("2025-12-09", 366)],
      ["weekly", weeks("2024-01-01", 160)],
    ] as const) {
      for (const width of [80, 160, 420]) {
        const ticks = dateTicks({ dates, granularity, width, minSpacing: 34 });
        const step = width / dates.length;
        for (let i = 1; i < ticks.length; i += 1) {
          expect(
            (ticks[i].index - ticks[i - 1].index) * step,
          ).toBeGreaterThanOrEqual(34 - 1e-9);
        }
      }
    }
  });

  it("keeps month labels evenly spaced on a narrow axis, stepping by whole months", () => {
    // 90 days of weeks in a small-multiple panel: Sep, Oct, Nov, Dec all fit.
    const dates = weeks("2026-09-07", 14);
    const ticks = dateTicks({
      dates,
      granularity: "weekly",
      width: 130,
      minSpacing: 34,
    });
    expect(ticks.map((tick) => tick.label)).toEqual([
      "Sep 2026",
      "Oct",
      "Nov",
      "Dec",
    ]);
    // Narrower: every second month, never an uneven pick.
    const narrow = dateTicks({
      dates,
      granularity: "weekly",
      width: 90,
      minSpacing: 34,
    });
    expect(narrow.map((tick) => tick.label)).toEqual(["Sep 2026", "Nov"]);
  });

  it("returns nothing for an empty axis and one label for one period", () => {
    expect(
      dateTicks({
        dates: [],
        granularity: "daily",
        width: 300,
        minSpacing: 34,
      }),
    ).toEqual([]);
    expect(
      dateTicks({
        dates: ["2026-12-08"],
        granularity: "daily",
        width: 300,
        minSpacing: 34,
      }),
    ).toEqual([{ index: 0, label: "Dec 8" }]);
  });
});
