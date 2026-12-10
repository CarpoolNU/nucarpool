import { Role, Status } from "@prisma/client";
import {
  buildLineChartData,
  generateWeekLabels,
  summariseConversations,
  summariseSupplyByCity,
  summariseUsers,
} from "../server/adminDataUtils";
import {
  assembleCampaignSeries,
  campaignPlan,
} from "../server/analytics/campaign";
import {
  addCalendarDays,
  zoneMidnight,
} from "../server/analytics/easternCalendar";
import {
  SERIES_METRICS,
  type SeriesMetric,
} from "../server/analytics/aggregates";
import type { AdminReportDataset, AdminUserRow } from "../utils/types";

/**
 * Report datasets for the PDF and export tests (SCRUM-832).
 *
 * Built through the server's own pure assembly (`campaignPlan`,
 * `assembleCampaignSeries`, `summariseUsers`, `summariseSupplyByCity`,
 * `buildLineChartData`), so a fixture has the real shape and the real
 * arithmetic rather than a hand-typed imitation of it. Deterministic: every
 * count comes from a fixed formula, never the clock or `Math.random`.
 *
 * Test support only; imported by no production module.
 */

/** Tuesday 2026-12-08 12:00 EST: "now" for every fixture. */
export const FIXTURE_NOW = new Date("2026-12-08T17:00:00.000Z");

const DAY_MS = 86_400_000;

type FixtureOptions = {
  /** Days in the range, ending today. */
  days: number;
  /** Distinct cities in the supply table. */
  cities?: number;
  /** An empty database: no users, no rows, nothing to chart. */
  empty?: boolean;
};

/** A deterministic count for day `index` of a metric: weekday-heavy, never negative. */
const dailyCount = (metric: SeriesMetric, index: number, empty: boolean) => {
  if (empty) return 0;
  const base = {
    signups: 6,
    profilesCreated: 4,
    requestsCreated: 5,
    mixedRoleGroupsCreated: 1,
    messagesSent: 23,
  }[metric];
  return (
    base + ((index * 7 + metric.length * 3) % 5) - (index % 7 === 0 ? 2 : 0)
  );
};

const instantsFor = (startDate: string, days: number, empty: boolean) =>
  Object.fromEntries(
    SERIES_METRICS.map((metric) => {
      const instants: Date[] = [];
      for (let index = 0; index < days; index += 1) {
        const noon =
          zoneMidnight(addCalendarDays(startDate, index)).getTime() +
          DAY_MS / 2;
        for (let n = 0; n < dailyCount(metric, index, empty); n += 1) {
          // Spread across the day, never past "now" on the last day.
          const at = Math.min(noon + n * 60_000, FIXTURE_NOW.getTime() - 1);
          instants.push(new Date(at));
        }
      }
      return [metric, instants];
    }),
  ) as Record<SeriesMetric, Date[]>;

const userRows = (empty: boolean): AdminUserRow[] => {
  if (empty) return [];
  const rows: AdminUserRow[] = [];
  const roles = [Role.DRIVER, Role.RIDER, Role.RIDER, Role.VIEWER];
  for (let index = 0; index < 400; index += 1) {
    rows.push({
      isOnboarded: index % 7 !== 0,
      role: roles[index % roles.length],
      status: index % 3 === 0 ? Status.INACTIVE : Status.ACTIVE,
      daysWorking:
        index % 11 === 0
          ? ""
          : [
              "0",
              "1",
              index % 2 ? "1" : "0",
              "1",
              "1",
              index % 5 ? "1" : "0",
              "0",
            ].join(","),
      carpoolId: index % 9 === 0 ? `g${index % 40}` : null,
    });
  }
  return rows;
};

const cityRows = (cities: number, empty: boolean) =>
  empty
    ? []
    : Array.from({ length: cities }, (_, index) => ({
        city: index === 0 ? "" : `Town ${String(index).padStart(3, "0")}`,
        // City 3 has riders and no driver, so the stranded flag is exercised.
        drivers: index === 3 ? 0 : (cities - index) % 6,
        riders: 2 + (((cities - index) * 5) % 13),
        openSeats: index === 3 ? 0 : ((cities - index) % 6) * 2,
      }));

export const reportDatasetFixture = ({
  days,
  cities = 12,
  empty = false,
}: FixtureOptions): AdminReportDataset => {
  const endDate = "2026-12-08";
  const startDate = addCalendarDays(endDate, -(days - 1));
  const range = { startDate, endDate };
  const plan = campaignPlan(range, FIXTURE_NOW);
  const before = Object.fromEntries(
    SERIES_METRICS.map((metric) => [
      metric,
      empty ? 0 : 1000 + metric.length * 37,
    ]),
  ) as Record<SeriesMetric, number>;
  const series = assembleCampaignSeries(
    plan,
    instantsFor(startDate, days, empty),
    before,
    FIXTURE_NOW,
  );

  const summary = summariseUsers(userRows(empty));
  const messageCounts = empty
    ? []
    : Array.from({ length: 120 }, (_, i) => 1 + (i % 4 === 0 ? i % 9 : 0));

  const window = { start: zoneMidnight(startDate), end: zoneMidnight(endDate) };
  const weekLabels = generateWeekLabels([window.start, window.end]);
  const dated = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      dateCreated: new Date(window.start.getTime() + (i % days) * DAY_MS),
    }));

  return {
    collectedAt: FIXTURE_NOW.toISOString(),
    campaign: {
      metadata: {
        capturedAt: FIXTURE_NOW.toISOString(),
        collectionDate: endDate,
        timezone: "America/New_York",
        weekStartsOn: "monday",
        definitionsVersion: 1,
        startDate,
        endDate,
        staffExcludedCount: empty ? 0 : 9,
      },
      series,
      current: {
        countedUsers: empty ? 0 : 4012,
        onboardedUsers: empty ? 0 : 3410,
        searchOn: empty
          ? { DRIVER: 0, RIDER: 0, VIEWER: 0 }
          : { DRIVER: 480, RIDER: 801, VIEWER: 322 },
        liveSearch: empty
          ? { DRIVER: 0, RIDER: 0, VIEWER: 0 }
          : { DRIVER: 288, RIDER: 480, VIEWER: 190 },
        inCarpool: empty
          ? { DRIVER: 0, RIDER: 0, VIEWER: 0 }
          : { DRIVER: 47, RIDER: 75, VIEWER: 0 },
        conversations: {
          withMessages: empty ? 0 : 3228,
          twoWay: empty ? 0 : 912,
        },
        lastSeen: empty
          ? {
              under1Day: 0,
              days1To7: 0,
              days7To14: 0,
              days14To30: 0,
              lapsed: 0,
              beyondMaxAge: 0,
              noSession: 0,
            }
          : {
              under1Day: 150,
              days1To7: 450,
              days7To14: 300,
              days14To30: 450,
              lapsed: 1500,
              beyondMaxAge: 150,
              noSession: 1012,
            },
      },
    },
    legacyStats: {
      userCounts: summary.userCounts,
      daysFrequency: summary.daysFrequency,
      daysByWeekday: summary.daysByWeekday,
      supplyByCity: summariseSupplyByCity(cityRows(cities, empty), cities),
      groups: { groupCount: empty ? 0 : 47, ...summary.membership },
      conversations: summariseConversations(empty ? 0 : 3848, messageCounts),
      requestFunnel: empty
        ? { requestsSent: 0, requestsAccepted: 0, ridersInGroup: 0 }
        : { requestsSent: 3717, requestsAccepted: 74, ridersInGroup: 75 },
    },
    legacySeries: empty
      ? null
      : {
          weekLabels,
          ...buildLineChartData(
            dated(50),
            dated(5),
            dated(40),
            dated(15),
            dated(25),
            weekLabels,
          ),
        },
  } as AdminReportDataset;
};
