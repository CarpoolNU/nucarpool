import type { PrismaClient } from "@prisma/client";
import {
  addCalendarDays,
  calendarDatesBetween,
  easternDateOf,
  easternDay,
  easternWeek,
  easternWeekStartOf,
  isCalendarDate,
  zoneMidnight,
} from "./easternCalendar";
import { DEFINITIONS_VERSION } from "./definitions";
import {
  assembleCurrentState,
  bucketSeries,
  countsFrom,
  type CurrentState,
  currentStateQueries,
  instantsFrom,
  MAX_LOOKBACK_DAYS,
  readInOneTransaction,
  type Resolved,
  SERIES_METRICS,
  type SeriesMetric,
  seriesCountQueries,
  seriesInstantQueries,
  type SeriesRange,
} from "./aggregates";
import { SCHEDULE_TIMEZONE } from "../../utils/scheduleTime";

/**
 * The admin dashboard's campaign series and export (SCRUM-829).
 *
 * Built entirely from `aggregates.ts`, which the daily baseline also runs, so
 * the dashboard, the export and the baseline count the same populations by
 * the same Boston days and Monday weeks. Read-only, like everything it calls.
 *
 * **Cumulative means since the beginning, not since the left edge of the
 * range.** Each series is read as a count of everything created before the
 * range plus the per-period counts inside it, so the total shown for a week
 * is the same whichever range it is viewed in. The dashboard's legacy series
 * restarts at zero at the start of whatever window is selected; this one
 * does not.
 */

/** Reported when a campaign range runs backwards. */
export const CAMPAIGN_RANGE_ORDER_MESSAGE =
  "End date cannot be before the start date";

/** Reported when a campaign range is wider than {@link MAX_LOOKBACK_DAYS}. */
export const CAMPAIGN_RANGE_SPAN_MESSAGE = `Date range cannot span more than ${MAX_LOOKBACK_DAYS} days`;

/** Reported when a campaign range ends after today in America/New_York. */
export const CAMPAIGN_RANGE_FUTURE_MESSAGE =
  "End date cannot be after today (America/New_York)";

/** Reported when either end is not a real `YYYY-MM-DD`. */
export const CAMPAIGN_RANGE_DATE_MESSAGE =
  "Dates must be real calendar dates, written YYYY-MM-DD";

/** Boston calendar dates, both inclusive. */
export type CampaignRange = { startDate: string; endDate: string };

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Days from `first` to `last`, both inclusive, by arithmetic on the plain
 * dates. Deliberately not `calendarDatesBetween(...).length`: that allocates a
 * string per day, and the range comes from the client, so a request for year
 * 1 to year 9999 would allocate millions before it could be refused. The
 * dates are UTC-anchored, where a day is exactly 24 hours, so this is exact.
 */
const daysSpanned = (first: string, last: string): number =>
  Math.round((Date.parse(last) - Date.parse(first)) / DAY_MS) + 1;

/**
 * What is wrong with `range` as of `now`, or `null` if nothing is. One
 * message, the first that applies, so the admin is told the thing they can
 * act on.
 */
export const campaignRangeProblem = (
  range: CampaignRange,
  now: Date,
): string | null => {
  if (!isCalendarDate(range.startDate) || !isCalendarDate(range.endDate)) {
    return CAMPAIGN_RANGE_DATE_MESSAGE;
  }
  if (range.endDate < range.startDate) {
    return CAMPAIGN_RANGE_ORDER_MESSAGE;
  }
  if (range.endDate > easternDateOf(now)) {
    return CAMPAIGN_RANGE_FUTURE_MESSAGE;
  }
  if (daysSpanned(range.startDate, range.endDate) > MAX_LOOKBACK_DAYS) {
    return CAMPAIGN_RANGE_SPAN_MESSAGE;
  }
  return null;
};

/**
 * The days, weeks and instants a range covers.
 *
 * Weeks are every Monday-start week the range touches, so a range that opens
 * or closes mid-week has a partial first or last week. Such a week's period
 * count covers only its days inside the range, and `daysInRange` says so.
 *
 * Throws on a range {@link campaignRangeProblem} would refuse: every caller
 * validates first, and a plan for a bad range has no correct answer.
 */
export const campaignPlan = (range: CampaignRange, now: Date) => {
  const problem = campaignRangeProblem(range, now);
  if (problem !== null) {
    throw new RangeError(problem);
  }
  const dailyDates = calendarDatesBetween(range.startDate, range.endDate);
  const lastMonday = easternWeekStartOf(zoneMidnight(range.endDate));
  const weekStarts: string[] = [];
  for (
    let monday = easternWeekStartOf(zoneMidnight(range.startDate));
    monday <= lastMonday;
    monday = addCalendarDays(monday, 7)
  ) {
    weekStarts.push(monday);
  }

  const instants: Required<SeriesRange> = {
    gte: zoneMidnight(range.startDate),
    lt: zoneMidnight(addCalendarDays(range.endDate, 1)),
  };
  return {
    dailyDates,
    weekStarts,
    instants,
    /** Everything before the range, read as one count per metric. */
    before: { lt: instants.gte } satisfies SeriesRange,
  };
};

export type MetricCounts = Record<SeriesMetric, number>;

export type CampaignDailyPoint = {
  /** A Boston calendar date. */
  date: string;
  /** False for today: the day has not ended, so its count is still growing. */
  complete: boolean;
  /** Rows created on this day. */
  counts: MetricCounts;
  /** Rows created up to the end of this day, since the beginning. */
  cumulative: MetricCounts;
};

export type CampaignWeeklyPoint = {
  /** The Monday that opens the week, a Boston calendar date. */
  weekStart: string;
  /** The Sunday that closes it. */
  weekEnd: string;
  /** How many of the week's seven days fall inside the range. */
  daysInRange: number;
  /** True only for a week wholly inside the range and already over. */
  complete: boolean;
  /** Rows created on this week's days inside the range. */
  counts: MetricCounts;
  /** Rows created up to the end of this week, or of the range if sooner. */
  cumulative: MetricCounts;
};

export type CampaignSeries = {
  daily: CampaignDailyPoint[];
  weekly: CampaignWeeklyPoint[];
};

const pick = (point: Record<SeriesMetric, number>): MetricCounts =>
  Object.fromEntries(
    SERIES_METRICS.map((metric) => [metric, point[metric]]),
  ) as MetricCounts;

const plus = (a: MetricCounts, b: MetricCounts): MetricCounts =>
  Object.fromEntries(
    SERIES_METRICS.map((metric) => [metric, a[metric] + b[metric]]),
  ) as MetricCounts;

/**
 * Turns the per-period counts into the series, with cumulative totals that
 * start from `before`: the count of every row created before the range.
 *
 * Pure, so the arithmetic is tested without a database.
 */
export const assembleCampaignSeries = (
  plan: ReturnType<typeof campaignPlan>,
  instants: Record<SeriesMetric, readonly Date[]>,
  before: MetricCounts,
  now: Date,
): CampaignSeries => {
  const bucketed = bucketSeries(plan.dailyDates, plan.weekStarts, instants);
  const inRange = new Set(plan.dailyDates);
  const nowMs = now.getTime();

  let dailyTotal = before;
  const daily = bucketed.daily.map((point) => {
    const counts = pick(point);
    dailyTotal = plus(dailyTotal, counts);
    return {
      date: point.date,
      complete: easternDay(point.date).end.getTime() <= nowMs,
      counts,
      cumulative: dailyTotal,
    };
  });

  let weeklyTotal = before;
  const weekly = bucketed.weekly.map((point) => {
    const counts = pick(point);
    weeklyTotal = plus(weeklyTotal, counts);
    const days = Array.from({ length: 7 }, (_, offset) =>
      addCalendarDays(point.weekStart, offset),
    );
    const daysInRange = days.filter((day) => inRange.has(day)).length;
    return {
      weekStart: point.weekStart,
      weekEnd: days[6],
      daysInRange,
      complete:
        daysInRange === 7 &&
        easternWeek(point.weekStart).end.getTime() <= nowMs,
      counts,
      cumulative: weeklyTotal,
    };
  });

  return { daily, weekly };
};

/**
 * The growth chart's series: both read in one transaction, so the starting
 * offset and the counts after it come from the same snapshot and a row
 * created mid-read cannot be counted twice or not at all.
 */
export const collectCampaignSeries = async (
  prisma: PrismaClient,
  range: CampaignRange,
  now: Date,
): Promise<CampaignSeries> => {
  const plan = campaignPlan(range, now);
  const { instants, before } = await readInOneTransaction(prisma, {
    instants: seriesInstantQueries(prisma, plan.instants),
    before: seriesCountQueries(prisma, plan.before),
  });
  return assembleCampaignSeries(
    plan,
    instantsFrom(instants),
    countsFrom(before),
    now,
  );
};

type CampaignExportRows = {
  [K in keyof ReturnType<typeof campaignExportQueries>]: Resolved<
    ReturnType<typeof campaignExportQueries>[K]
  >;
};

export type CampaignExport = {
  metadata: {
    /** When the reads began, ISO UTC. Every number below is as of then. */
    capturedAt: string;
    /** The Boston date of `capturedAt`. */
    collectionDate: string;
    timezone: string;
    weekStartsOn: "monday";
    definitionsVersion: number;
    startDate: string;
    endDate: string;
    /** ADMIN and MANAGER accounts left out of every count. */
    staffExcludedCount: number;
  };
  series: CampaignSeries;
  current: CurrentState;
};

/**
 * Everything the campaign files in the dashboard export hold: the series
 * above and the baseline's current-state snapshot, **in one transaction**, so
 * the snapshot and the series describe the same instant.
 */
export const collectCampaignExport = async (
  prisma: PrismaClient,
  range: CampaignRange,
  now: Date,
): Promise<CampaignExport> => {
  const plan = campaignPlan(range, now);
  const rows = await readInOneTransaction(
    prisma,
    campaignExportQueries(prisma, plan, now),
  );
  return assembleCampaignExport(rows, plan, range, now);
};

/**
 * The export's reads as query groups, lazy, so a caller can run them in one
 * transaction beside reads of its own: the admin report does (SCRUM-832).
 */
export const campaignExportQueries = (
  prisma: PrismaClient,
  plan: ReturnType<typeof campaignPlan>,
  now: Date,
) => ({
  instants: seriesInstantQueries(prisma, plan.instants),
  before: seriesCountQueries(prisma, plan.before),
  current: currentStateQueries(prisma, now),
});

/** The resolved {@link campaignExportQueries}, as the export. */
export const assembleCampaignExport = (
  { instants, before, current }: CampaignExportRows,
  plan: ReturnType<typeof campaignPlan>,
  range: CampaignRange,
  now: Date,
): CampaignExport => {
  return {
    metadata: {
      capturedAt: now.toISOString(),
      collectionDate: easternDateOf(now),
      timezone: SCHEDULE_TIMEZONE,
      weekStartsOn: "monday",
      definitionsVersion: DEFINITIONS_VERSION,
      startDate: range.startDate,
      endDate: range.endDate,
      staffExcludedCount: current.staffExcludedCount,
    },
    series: assembleCampaignSeries(
      plan,
      instantsFrom(instants),
      countsFrom(before),
      now,
    ),
    current: assembleCurrentState(current, now),
  };
};
