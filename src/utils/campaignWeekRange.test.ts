import { MAX_LOOKBACK_DAYS } from "../server/analytics/aggregates";
import { campaignRangeProblem } from "../server/analytics/campaign";
import {
  clampSelection,
  defaultSelection,
  MAX_CHART_WEEKS,
  mondayAt,
  rangeForSelection,
  weekAxis,
} from "./campaignWeekRange";

/**
 * The growth chart's slider, in week indices (SCRUM-829). The DST cases are
 * the reason this module exists: a millisecond step of seven days lands an
 * hour off Monday midnight across every transition.
 */

/** Tuesday 2026-12-08 12:00 EST. */
const NOW = new Date("2026-12-08T17:00:00.000Z");

describe("weekAxis", () => {
  it("runs from the earliest data's Monday to this week's Monday", () => {
    const axis = weekAxis(new Date("2026-11-18T15:00:00.000Z"), NOW);
    expect(axis).toEqual({
      firstMonday: "2026-11-16",
      lastMonday: "2026-12-07",
      weekCount: 4,
    });
  });

  it("lands every index on a Monday across both 2026 transitions", () => {
    const axis = weekAxis(new Date("2026-01-05T17:00:00.000Z"), NOW);
    const mondays = Array.from({ length: axis.weekCount }, (_, index) =>
      mondayAt(axis, index),
    );
    for (const monday of mondays) {
      expect(new Date(`${monday}T12:00:00Z`).getUTCDay()).toBe(1);
    }
    expect(mondays).toContain("2026-03-09");
    expect(mondays).toContain("2026-11-02");
    expect(mondays.at(-1)).toBe("2026-12-07");
  });

  it("does not end before it begins when a row is dated in the future", () => {
    const axis = weekAxis(new Date("2027-06-01T00:00:00.000Z"), NOW);
    expect(axis.weekCount).toBe(1);
    expect(axis.firstMonday).toBe(axis.lastMonday);
  });
});

describe("selections", () => {
  const axis = weekAxis(new Date("2024-01-03T17:00:00.000Z"), NOW);

  it("defaults to the most recent weeks the slider allows", () => {
    const [start, end] = defaultSelection(axis);
    expect(end).toBe(axis.weekCount - 1);
    expect(end - start + 1).toBe(MAX_CHART_WEEKS);
  });

  it("defaults to every week when there are fewer", () => {
    const short = weekAxis(new Date("2026-11-18T15:00:00.000Z"), NOW);
    expect(defaultSelection(short)).toEqual([0, 3]);
  });

  it("narrows a too-wide drag by moving the handle that was not dragged", () => {
    // Dragging the start handle left: the end handle follows.
    expect(clampSelection([10, 100], [60, 100])).toEqual([
      10,
      10 + MAX_CHART_WEEKS - 1,
    ]);
    // Dragging the end handle right: the start handle follows.
    expect(clampSelection([10, 100], [10, 40])).toEqual([
      100 - MAX_CHART_WEEKS + 1,
      100,
    ]);
    expect(clampSelection([5, 20], [5, 10])).toEqual([5, 20]);
  });

  it("covers Monday to Sunday, cut at today for the current week", () => {
    const short = weekAxis(new Date("2026-11-18T15:00:00.000Z"), NOW);
    expect(rangeForSelection(short, [0, 1], NOW)).toEqual({
      startDate: "2026-11-16",
      endDate: "2026-11-29",
    });
    expect(rangeForSelection(short, [2, 3], NOW)).toEqual({
      startDate: "2026-11-30",
      endDate: "2026-12-08",
    });
  });

  it("never produces a range the server would refuse", () => {
    // The widest selection, on the axis that reaches furthest back, with
    // and without the current week.
    const widest = defaultSelection(axis);
    const earlier: [number, number] = [widest[0] - 1, widest[1] - 1];
    for (const selection of [widest, earlier]) {
      expect(
        campaignRangeProblem(rangeForSelection(axis, selection, NOW), NOW),
      ).toBeNull();
    }
  });

  it("keeps the slider's widest span inside the server's cap", () => {
    expect(MAX_CHART_WEEKS * 7).toBeLessThanOrEqual(MAX_LOOKBACK_DAYS);
    expect((MAX_CHART_WEEKS + 1) * 7).toBeGreaterThan(MAX_LOOKBACK_DAYS);
  });
});
