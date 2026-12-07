import type { PrismaClient } from "@prisma/client";
import {
  bucketSeries,
  MAX_LOOKBACK_DAYS,
  readInOneTransaction,
  SERIES_METRICS,
  type SeriesMetric,
} from "./aggregates";
import {
  assembleCampaignSeries,
  CAMPAIGN_RANGE_DATE_MESSAGE,
  CAMPAIGN_RANGE_FUTURE_MESSAGE,
  CAMPAIGN_RANGE_ORDER_MESSAGE,
  CAMPAIGN_RANGE_SPAN_MESSAGE,
  campaignPlan,
  campaignRangeProblem,
  collectCampaignExport,
  collectCampaignSeries,
  type MetricCounts,
} from "./campaign";
import { addCalendarDays } from "./easternCalendar";

/**
 * The campaign series and export without a database (SCRUM-829).
 *
 * `campaign.db.test.ts` proves the populations against real MySQL. This file
 * proves the arithmetic and the guarantees that need no rows: the range
 * validation, the Boston day and Monday week boundaries across DST, the
 * cumulative totals that do not depend on the range, and - with a recording
 * fake of Prisma - that the collectors make only read calls, all inside one
 * transaction.
 */

/** Tuesday 2026-12-08 12:00 EST. "Today" in Boston is 2026-12-08. */
const NOW = new Date("2026-12-08T17:00:00.000Z");

const zeroCounts = (): MetricCounts =>
  Object.fromEntries(SERIES_METRICS.map((m) => [m, 0])) as MetricCounts;

const noInstants = (): Record<SeriesMetric, Date[]> =>
  Object.fromEntries(SERIES_METRICS.map((m) => [m, []])) as unknown as Record<
    SeriesMetric,
    Date[]
  >;

describe("campaignRangeProblem", () => {
  it("accepts a range that ends today", () => {
    expect(
      campaignRangeProblem(
        { startDate: "2026-12-01", endDate: "2026-12-08" },
        NOW,
      ),
    ).toBeNull();
  });

  it("accepts a one-day range", () => {
    expect(
      campaignRangeProblem(
        { startDate: "2026-12-08", endDate: "2026-12-08" },
        NOW,
      ),
    ).toBeNull();
  });

  it(`accepts exactly ${MAX_LOOKBACK_DAYS} days and refuses one more`, () => {
    const endDate = "2026-12-08";
    const widest = addCalendarDays(endDate, -(MAX_LOOKBACK_DAYS - 1));
    expect(
      campaignRangeProblem({ startDate: widest, endDate }, NOW),
    ).toBeNull();
    expect(
      campaignRangeProblem(
        { startDate: addCalendarDays(widest, -1), endDate },
        NOW,
      ),
    ).toBe(CAMPAIGN_RANGE_SPAN_MESSAGE);
  });

  it("refuses a reversed range", () => {
    expect(
      campaignRangeProblem(
        { startDate: "2026-12-05", endDate: "2026-12-04" },
        NOW,
      ),
    ).toBe(CAMPAIGN_RANGE_ORDER_MESSAGE);
  });

  it("refuses a range that ends after today in Boston", () => {
    expect(
      campaignRangeProblem(
        { startDate: "2026-12-01", endDate: "2026-12-09" },
        NOW,
      ),
    ).toBe(CAMPAIGN_RANGE_FUTURE_MESSAGE);
  });

  it("judges 'today' in Boston, not UTC", () => {
    // 2026-12-09 01:00 UTC is still 2026-12-08 20:00 in Boston.
    const lateEvening = new Date("2026-12-09T01:00:00.000Z");
    expect(
      campaignRangeProblem(
        { startDate: "2026-12-08", endDate: "2026-12-09" },
        lateEvening,
      ),
    ).toBe(CAMPAIGN_RANGE_FUTURE_MESSAGE);
  });

  it.each([
    ["not a date", "2026-12-01", "tomorrow"],
    ["an impossible date", "2026-02-30", "2026-03-01"],
    ["a timestamp", "2026-12-01T00:00:00Z", "2026-12-02"],
    ["an empty string", "", "2026-12-02"],
  ])("refuses %s", (_label, startDate, endDate) => {
    expect(campaignRangeProblem({ startDate, endDate }, NOW)).toBe(
      CAMPAIGN_RANGE_DATE_MESSAGE,
    );
  });

  it("refuses an absurdly wide range at once, without walking it", () => {
    // Year 1000 to today is ~373,000 days. If the span were found by listing
    // the days, this would allocate that many strings before refusing.
    const started = Date.now();
    expect(
      campaignRangeProblem(
        { startDate: "1000-01-01", endDate: "2026-12-08" },
        NOW,
      ),
    ).toBe(CAMPAIGN_RANGE_SPAN_MESSAGE);
    expect(Date.now() - started).toBeLessThan(50);
  });
});

describe("campaignPlan", () => {
  it("lists every day and every Monday week the range touches", () => {
    // Wednesday 2026-11-25 to Tuesday 2026-12-08: a partial first week, a
    // full one, and the partial current one.
    const plan = campaignPlan(
      { startDate: "2026-11-25", endDate: "2026-12-08" },
      NOW,
    );
    expect(plan.dailyDates).toHaveLength(14);
    expect(plan.dailyDates[0]).toBe("2026-11-25");
    expect(plan.dailyDates[13]).toBe("2026-12-08");
    expect(plan.weekStarts).toEqual(["2026-11-23", "2026-11-30", "2026-12-07"]);
  });

  it("reads instants from Boston midnight to the midnight after the last day", () => {
    const plan = campaignPlan(
      { startDate: "2026-11-25", endDate: "2026-12-08" },
      NOW,
    );
    expect(plan.instants.gte.toISOString()).toBe("2026-11-25T05:00:00.000Z");
    expect(plan.instants.lt.toISOString()).toBe("2026-12-09T05:00:00.000Z");
    expect(plan.before).toEqual({ lt: plan.instants.gte });
  });

  it("follows the offset change across the November transition", () => {
    // 2026-11-01 is the fall-back date: midnight that day is still EDT.
    const plan = campaignPlan(
      { startDate: "2026-11-01", endDate: "2026-11-02" },
      NOW,
    );
    expect(plan.instants.gte.toISOString()).toBe("2026-11-01T04:00:00.000Z");
    expect(plan.instants.lt.toISOString()).toBe("2026-11-03T05:00:00.000Z");
    // Sunday 2026-11-01 belongs to the week of Monday 2026-10-26.
    expect(plan.weekStarts).toEqual(["2026-10-26", "2026-11-02"]);
  });

  it("refuses to plan a range it would not accept", () => {
    expect(() =>
      campaignPlan({ startDate: "2026-12-09", endDate: "2026-12-10" }, NOW),
    ).toThrow(CAMPAIGN_RANGE_FUTURE_MESSAGE);
  });
});

describe("bucketSeries", () => {
  it("puts an instant in its Boston day and its Monday week", () => {
    const series = bucketSeries(
      ["2026-11-29", "2026-11-30"],
      ["2026-11-23", "2026-11-30"],
      {
        // Sunday 2026-11-29 23:30 EST: Sunday, in the week of the 23rd.
        a: [new Date("2026-11-30T04:30:00.000Z")],
        // Monday 2026-11-30 00:00 EST exactly: Monday, the new week.
        b: [new Date("2026-11-30T05:00:00.000Z")],
      },
    );
    expect(series.daily).toEqual([
      { date: "2026-11-29", a: 1, b: 0 },
      { date: "2026-11-30", a: 0, b: 1 },
    ]);
    expect(series.weekly).toEqual([
      { weekStart: "2026-11-23", a: 1, b: 0 },
      { weekStart: "2026-11-30", a: 0, b: 1 },
    ]);
  });

  it.each([
    // The spring-forward Sunday is 23 hours long: 23:30 EDT is 03:30Z next day.
    ["2026-03-08", "2026-03-09T03:30:00.000Z", "2026-03-09T04:00:00.000Z"],
    // The fall-back Sunday is 25 hours long: 23:30 EST is 04:30Z next day.
    ["2026-11-01", "2026-11-02T04:30:00.000Z", "2026-11-02T05:00:00.000Z"],
    ["2027-03-14", "2027-03-15T03:30:00.000Z", "2027-03-15T04:00:00.000Z"],
  ])(
    "keeps the last half hour of %s on its own day, and the next midnight on the next",
    (sunday, lastHalfHour, nextMidnight) => {
      const monday = addCalendarDays(sunday, 1);
      const series = bucketSeries([sunday, monday], [], {
        late: [new Date(lastHalfHour)],
        next: [new Date(nextMidnight)],
      });
      expect(series.daily).toEqual([
        { date: sunday, late: 1, next: 0 },
        { date: monday, late: 0, next: 1 },
      ]);
    },
  );

  it("ignores an instant outside every period", () => {
    const series = bucketSeries(["2026-12-01"], ["2026-11-30"], {
      a: [new Date("2020-01-01T00:00:00.000Z")],
    });
    expect(series.daily[0].a).toBe(0);
    expect(series.weekly[0].a).toBe(0);
  });

  it("keeps the metric order it was given, which the baseline file relies on", () => {
    const series = bucketSeries(["2026-12-01"], [], {
      signups: [],
      requestsCreated: [],
      mixedRoleGroupsCreated: [],
    });
    expect(Object.keys(series.daily[0])).toEqual([
      "date",
      "signups",
      "requestsCreated",
      "mixedRoleGroupsCreated",
    ]);
  });
});

describe("assembleCampaignSeries", () => {
  const instantsOn = (dates: Record<string, number>, metric: SeriesMetric) => {
    const instants = noInstants();
    for (const [date, count] of Object.entries(dates)) {
      for (let i = 0; i < count; i++) {
        // Noon in Boston, comfortably inside the day.
        instants[metric].push(new Date(`${date}T17:00:00.000Z`));
      }
    }
    return instants;
  };

  it("counts cumulative totals from the beginning, not from the range", () => {
    const plan = campaignPlan(
      { startDate: "2026-11-30", endDate: "2026-12-06" },
      NOW,
    );
    const before = { ...zeroCounts(), signups: 40 };
    const series = assembleCampaignSeries(
      plan,
      instantsOn({ "2026-12-01": 2, "2026-12-03": 1 }, "signups"),
      before,
      NOW,
    );

    expect(series.daily.map((day) => day.counts.signups)).toEqual([
      0, 2, 0, 1, 0, 0, 0,
    ]);
    expect(series.daily.map((day) => day.cumulative.signups)).toEqual([
      40, 42, 42, 43, 43, 43, 43,
    ]);
    expect(series.weekly).toEqual([
      expect.objectContaining({
        weekStart: "2026-11-30",
        weekEnd: "2026-12-06",
        daysInRange: 7,
        complete: true,
      }),
    ]);
    expect(series.weekly[0].counts.signups).toBe(3);
    expect(series.weekly[0].cumulative.signups).toBe(43);
  });

  it("gives a week the same cumulative total whichever range it is seen in", () => {
    // One history: 5 signups before November, then some each week.
    const history: Record<string, number> = {
      "2026-10-15": 5,
      "2026-11-04": 1,
      "2026-11-12": 2,
      "2026-11-18": 3,
      "2026-11-25": 1,
      "2026-12-02": 4,
    };
    const totalBefore = (startDate: string) =>
      Object.entries(history)
        .filter(([date]) => date < startDate)
        .reduce((sum, [, count]) => sum + count, 0);
    const weekOf = (startDate: string, endDate: string) => {
      const plan = campaignPlan({ startDate, endDate }, NOW);
      const inRange = Object.fromEntries(
        Object.entries(history).filter(
          ([date]) => date >= startDate && date <= endDate,
        ),
      );
      return assembleCampaignSeries(
        plan,
        instantsOn(inRange, "signups"),
        { ...zeroCounts(), signups: totalBefore(startDate) },
        NOW,
      ).weekly;
    };

    const wide = weekOf("2026-11-02", "2026-12-06");
    const narrow = weekOf("2026-11-23", "2026-12-06");
    const target = (weeks: typeof wide) =>
      weeks.find((week) => week.weekStart === "2026-11-23")!.cumulative.signups;

    expect(target(wide)).toBe(12);
    expect(target(narrow)).toBe(12);
    expect(wide.at(-1)!.cumulative.signups).toBe(
      narrow.at(-1)!.cumulative.signups,
    );
  });

  it("marks today and the current week incomplete, and a cut week by its days", () => {
    const plan = campaignPlan(
      { startDate: "2026-12-03", endDate: "2026-12-08" },
      NOW,
    );
    const series = assembleCampaignSeries(
      plan,
      noInstants(),
      zeroCounts(),
      NOW,
    );

    expect(series.daily.at(-1)).toMatchObject({
      date: "2026-12-08",
      complete: false,
    });
    expect(series.daily.at(-2)).toMatchObject({ complete: true });
    expect(
      series.weekly.map(({ weekStart, daysInRange, complete }) => ({
        weekStart,
        daysInRange,
        complete,
      })),
    ).toEqual([
      // Thursday to Sunday of a week that is over: cut, so not complete.
      { weekStart: "2026-11-30", daysInRange: 4, complete: false },
      // Monday and Tuesday of this week.
      { weekStart: "2026-12-07", daysInRange: 2, complete: false },
    ]);
  });
});

/**
 * A fake `PrismaClient` that records every call and runs nothing. Model
 * methods hand back an inert marker, as a real client hands back a lazy
 * query; `$transaction` answers each marker with an empty result of the
 * right shape. Any method not on the read list is recorded, so the test can
 * fail on it rather than silently succeed.
 */
const recordingPrisma = () => {
  const calls: string[] = [];
  const transactions: unknown[][] = [];
  const marker = (name: string) => ({ __query: name });

  const model = (modelName: string) =>
    new Proxy(
      {},
      {
        get:
          (_target, method: string) =>
          (..._args: unknown[]) => {
            calls.push(`${modelName}.${method}`);
            return marker(`${modelName}.${method}`);
          },
      },
    );

  const client = new Proxy(
    {},
    {
      get: (_target, property: string) => {
        if (property === "$transaction") {
          return async (queries: { __query: string }[]) => {
            calls.push("$transaction");
            transactions.push(queries);
            return queries.map(({ __query }) =>
              __query.endsWith(".count") ? 0 : [],
            );
          };
        }
        if (property === "$queryRaw") {
          return (..._args: unknown[]) => {
            calls.push("$queryRaw");
            return marker("$queryRaw");
          };
        }
        if (property.startsWith("$")) {
          return (..._args: unknown[]) => {
            calls.push(property);
            return marker(property);
          };
        }
        return model(property);
      },
    },
  ) as unknown as PrismaClient;

  return { client, calls, transactions };
};

const READ_CALLS =
  /^(\$transaction|\$queryRaw|\w+\.(findMany|count|groupBy|aggregate|findFirst|findUnique))$/;

describe("the campaign collectors are read-only", () => {
  const RANGE = { startDate: "2026-11-30", endDate: "2026-12-08" };

  it.each([
    ["collectCampaignSeries", collectCampaignSeries],
    ["collectCampaignExport", collectCampaignExport],
  ] as const)(
    "%s makes only read calls, all in one transaction",
    async (_name, collect) => {
      const { client, calls, transactions } = recordingPrisma();

      await collect(client, RANGE, NOW);

      expect(calls.length).toBeGreaterThan(1);
      expect(calls.filter((call) => !READ_CALLS.test(call))).toEqual([]);
      expect(calls.filter((call) => call === "$transaction")).toHaveLength(1);
      // Every query built went into that one transaction.
      const built = calls.filter((call) => call !== "$transaction").length;
      expect(transactions[0]).toHaveLength(built);
    },
  );

  it("the export reads the series and the snapshot in the same transaction", async () => {
    const series = recordingPrisma();
    await collectCampaignSeries(series.client, RANGE, NOW);
    const exported = recordingPrisma();
    await collectCampaignExport(exported.client, RANGE, NOW);

    // Five series, five starting counts, eight current-state reads.
    expect(series.transactions[0]).toHaveLength(10);
    expect(exported.transactions[0]).toHaveLength(18);
  });

  it("the export reports its range, clock and definitions", async () => {
    const { client } = recordingPrisma();
    const exported = await collectCampaignExport(client, RANGE, NOW);
    expect(exported.metadata).toEqual({
      capturedAt: "2026-12-08T17:00:00.000Z",
      collectionDate: "2026-12-08",
      timezone: "America/New_York",
      weekStartsOn: "monday",
      definitionsVersion: 1,
      startDate: "2026-11-30",
      endDate: "2026-12-08",
      staffExcludedCount: 0,
    });
  });

  it("refuses a bad range before building a single query", async () => {
    const { client, calls } = recordingPrisma();
    await expect(
      collectCampaignExport(
        client,
        { startDate: "2026-12-08", endDate: "2026-12-01" },
        NOW,
      ),
    ).rejects.toThrow(CAMPAIGN_RANGE_ORDER_MESSAGE);
    expect(calls).toEqual([]);
  });
});

describe("readInOneTransaction", () => {
  it("hands each result back under its group and key", async () => {
    const { client } = recordingPrisma();
    const result = await readInOneTransaction(client, {
      first: { a: client.user.count(), b: client.user.findMany() },
      second: { c: client.carpoolGroup.count() },
    });
    expect(result).toEqual({ first: { a: 0, b: [] }, second: { c: 0 } });
  });
});
