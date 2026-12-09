import type { Trace } from "./trace";
import {
  SERIES_COLUMNS,
  SERIES_METRIC_ORDER,
} from "../analyticsMetricDefinitions";
import type { AdminReportDataset } from "../types";
import type { Series } from "./charts";
import { SERIES } from "./tokens";

/**
 * What the redesigned report's pages share about reading one export dataset
 * (SCRUM-837, SCRUM-839): the growth series at the report's granularity, the
 * CSV cell each printed number traces to, the drivers/riders pair, and the
 * migration caveats' dates. The design samples and the Executive report both
 * read the dataset through these, so the two cannot disagree about which
 * cell a number came from.
 */

export type Granularity = "daily" | "weekly";
export type SeriesMetric = (typeof SERIES_METRIC_ORDER)[number];

/** The longest range, in days, drawn per day rather than per week. */
export const DAILY_MAX_DAYS = 30;

/** Daily for a range of {@link DAILY_MAX_DAYS} days or fewer, weekly beyond. */
export const granularityFor = (dataset: AdminReportDataset): Granularity =>
  dataset.campaign.series.daily.length <= DAILY_MAX_DAYS ? "daily" : "weekly";

const CURRENT = "campaign_current_state";

/** A cell of `campaign_current_state.csv`: one row, one column per figure. */
export const currentTrace = (column: string): Trace => ({
  stem: CURRENT,
  column,
  row: 0,
});

export const DRIVERS: Series = {
  key: "drivers",
  label: "Drivers",
  colour: SERIES.primary,
};

export const RIDERS: Series = {
  key: "riders",
  label: "Riders",
  colour: SERIES.secondary,
};

export const STAFF_EXCLUDED = "Staff excluded";
export const STAFF_INCLUDED = "Staff included";

/**
 * The last day of the week whose signup dates the import overwrote, and the
 * month the carpool_search table was introduced: the two migration caveats
 * in `SERIES_COLUMNS`. A caveat is printed only for a range that reaches back
 * to its date, so a report about this month does not explain 2024.
 */
export const SIGNUP_IMPORT_WEEK_END = "2024-10-27";
export const PROFILE_TABLE_INTRODUCED = "2025-11-30";

export const rangeReaches = (dataset: AdminReportDataset, date: string) =>
  dataset.campaign.metadata.startDate <= date;

/** A metric's total over the selected period, from the daily series. */
export const seriesTotal = (
  dataset: AdminReportDataset,
  metric: SeriesMetric,
) =>
  dataset.campaign.series.daily.reduce(
    (sum, day) => sum + day.counts[metric],
    0,
  );

/** The CSV cell a period total equals: the sum of the daily column. */
export const periodTrace = (metric: SeriesMetric): Trace => ({
  stem: "campaign_daily_series",
  column: `${SERIES_COLUMNS[metric].column}_on_day`,
  row: "sum",
});

/** Periods of the growth series at the report's granularity. */
export const periods = (
  dataset: AdminReportDataset,
  granularity: Granularity,
) =>
  granularity === "daily"
    ? dataset.campaign.series.daily.map((day, row) => ({
        date: day.date,
        complete: day.complete,
        counts: day.counts,
        cumulative: day.cumulative,
        row,
        daysInRange: 1,
      }))
    : dataset.campaign.series.weekly.map((week, row) => ({
        date: week.weekStart,
        complete: week.complete,
        counts: week.counts,
        cumulative: week.cumulative,
        row,
        daysInRange: week.daysInRange,
      }));

export const seriesStem = (granularity: Granularity) =>
  granularity === "daily" ? "campaign_daily_series" : "campaign_weekly_series";

export const periodSuffix = (granularity: Granularity) =>
  granularity === "daily" ? "on_day" : "in_week";

export const allZero = (values: readonly (number | null)[]) =>
  values.every((value) => !value);
