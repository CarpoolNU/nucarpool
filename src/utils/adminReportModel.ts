import type { ChartConfiguration } from "chart.js";
import {
  buildDailyGrowthChartConfig,
  buildLineChartCountConfig,
  GROWTH_CHART_EMPTY,
} from "../components/Admin/LineChartCount";
import { buildUserCountsChartConfig } from "../components/Admin/BarChartUserCounts";
import { buildDaysFrequencyChartConfig } from "../components/Admin/BarChartDaysFrequency";
import {
  buildDaysByWeekdayChartConfig,
  DAYS_BY_WEEKDAY_EMPTY,
  isDaysByWeekdayEmpty,
} from "../components/Admin/BarChartDaysByWeekday";
import {
  buildSupplyByCityChartConfig,
  SUPPLY_BY_CITY_EMPTY,
  supplyByCityChartHeight,
} from "../components/Admin/BarChartSupplyByCity";
import { UNSPECIFIED_DAYS_LABEL } from "./adminDashboardLabels";
import { UNDEFINED_STAT } from "./adminQuickStats";
import { buildFunnelStages, isFunnelEmpty } from "./adminRequestFunnel";
import { quickStatsFigures } from "./adminExportFiles";
import {
  METRIC_DEFINITIONS,
  METRIC_KINDS,
  type MetricDefinition,
  type MetricKind,
  SERIES_COLUMNS,
  SERIES_METRIC_ORDER,
} from "./analyticsMetricDefinitions";
import type { AdminReportDataset } from "./types";

/**
 * The admin PDF report, as data (SCRUM-832).
 *
 * `buildReportModel` turns one export's dataset into ordered sections of
 * headings, KPI cards, charts and tables. It draws nothing: the renderer in
 * `adminReportPdf.ts` only lays this out. Being pure, everything the report
 * *says* is tested here without a PDF: which sections exist, every badge,
 * the daily/weekly switch, the request-status wording, and that every number
 * it prints traces to the CSV cell it came from.
 *
 * **Readers are not engineers**, so every number carries a badge saying what
 * kind of number it is, taken from `METRIC_DEFINITIONS` and never relabelled
 * here, and history is kept apart from snapshots: the growth section holds
 * what the date range changes, the current-state section what it does not.
 *
 * **Aggregates only.** Every input is a count, a Boston date, a version, a
 * fixed string from this repository or a city label the dashboard already
 * shows.
 */

// ---------------------------------------------------------------------------
// Model types
// ---------------------------------------------------------------------------

/**
 * Where a printed number lives in the CSVs of the same export: the file's
 * stem, the column header, and the data row (0-based, after the header), or
 * `"sum"` for a total of the whole column. `round1` marks a number the
 * dashboard shows to one decimal place while the CSV keeps every digit.
 */
export type Trace = {
  stem: string;
  column: string;
  row: number | "sum";
  format?: "round1";
};

/** One printed cell. A number always carries its trace. */
export type Cell = { text: string; trace?: Trace };

export type KindBadge = { kind: MetricKind; label: string };

export type Kpi = { label: string; value: Cell; badge: KindBadge };

export type ChartSpec = {
  id: string;
  /** Exactly what the dashboard component's builder returns. */
  config: ChartConfiguration;
  /** The printed height, in points; the width is the content width. */
  heightPt: number;
  /** Per category, whether that period is still growing; shaded in print. */
  incomplete?: boolean[];
};

export type HeadCell = { text: string; colSpan?: number };

export type ReportTable = {
  id: string;
  /** One or more header rows, repeated on every page the table runs onto. */
  head: HeadCell[][];
  /** Alignment per column; numbers are right-aligned. */
  align: ("left" | "right")[];
  /** Relative column widths; equal when omitted. */
  widths?: number[];
  rows: Cell[][];
  fontSize?: number;
};

export type FunnelBar = {
  label: string;
  widthPercent: number;
  count: Cell;
  rate: Cell;
};

export type Block =
  | { type: "heading"; text: string; badges?: KindBadge[] }
  | { type: "paragraph"; text: string; tone?: "body" | "caption" }
  | { type: "kpis"; items: Kpi[] }
  | { type: "chart"; chart: ChartSpec; caption: string[] }
  | { type: "table"; table: ReportTable; caption?: string[] }
  | { type: "funnel"; bars: FunnelBar[] }
  | { type: "empty"; text: string };

export type SectionId = "summary" | "growth" | "current" | "definitions";

export type ReportSection = {
  id: SectionId;
  title: string;
  /** One line under the title saying what kind of numbers the section holds. */
  lede: string;
  blocks: Block[];
  orientation: "portrait" | "landscape";
};

export type ReportCover = {
  title: string;
  /** "Oct 26, 2026 – Nov 8, 2026" */
  rangeLabel: string;
  /** "Dec 8, 2026, 12:07:31 PM EST (2026-12-08 17:07:31 UTC)" */
  generatedLabel: string;
  /** A fact whose value is a number carries the trace to its CSV cell. */
  facts: { label: string; value: string; trace?: Trace }[];
  howToRead: string[];
};

export type ReportModel = {
  cover: ReportCover;
  sections: ReportSection[];
  /** Footer text on every page, before "Page X of Y". */
  footer: string;
  granularity: "daily" | "weekly";
};

// ---------------------------------------------------------------------------
// Badges and definitions
// ---------------------------------------------------------------------------

/**
 * A kind's short name is the phrase `METRIC_KINDS` opens its sentence with,
 * "Historical series", "Surviving-record count", "Current-state snapshot",
 * "Estimated", so a badge and the legend explaining it read the same.
 */
export const kindLabel = (kind: MetricKind): string =>
  METRIC_KINDS[kind].split(":")[0];

export const badgeFor = (kind: MetricKind): KindBadge => ({
  kind,
  label: kindLabel(kind),
});

/** The definition row for a column; throws so a typo cannot pass silently. */
export const definitionFor = (
  stem: string,
  column: string,
): MetricDefinition => {
  const found = METRIC_DEFINITIONS.find(
    (row) => row.file === stem && row.column === column,
  );
  if (!found) {
    throw new Error(`No metric definition for ${stem}.${column}`);
  }
  return found;
};

const badgeOf = (stem: string, column: string) =>
  badgeFor(definitionFor(stem, column).kind);

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const integer = (value: number) => value.toLocaleString("en-US");

const traced = (text: string, trace: Trace): Cell => ({ text, trace });

const count = (value: number, trace: Trace): Cell =>
  traced(integer(value), trace);

/** "2026-12-07" as "Dec 7, 2026", read as a plain date so no zone shifts it. */
const calendarLabel = (date: string, withYear = true): string => {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    ...(withYear ? { year: "numeric" } : {}),
  });
};

const bostonDateTime = (iso: string): string =>
  new Date(iso).toLocaleString("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
  });

const utcDateTime = (iso: string): string =>
  `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;

// ---------------------------------------------------------------------------
// Fixed wording
// ---------------------------------------------------------------------------

/** The longest range, in days, drawn per day rather than per week. */
export const DAILY_MAX_DAYS = 30;

export const REPORT_TITLE = "NUCarpool Analytics Report";

export const REPORT_FOOTER = "NUCarpool · Internal · aggregate data only";

export const INCOMPLETE_MARK = "†";

export const REQUEST_STATUS_TITLE = "Request status (current-state snapshot)";

export const REQUEST_STATUS_RATE_HEADER = "Share of previous stage, today";

/**
 * The request-status caption. It is the only place the report may say
 * "conversion", and only to deny it; a test pins that.
 */
export const REQUEST_STATUS_CAPTION =
  "A count of requests and groups that exist right now. Declined or withdrawn requests and dissolved groups are removed, so this is not a conversion rate over time. Drivers are not counted in the last stage: a driver has no request of their own to be accepted.";

export const REQUEST_STATUS_EMPTY =
  "No requests have been sent yet, so there is no funnel to show.";

export const REQUEST_STATUS_EXCEEDS_NOTE =
  "* This stage is larger than the one before it, so it has no share. A rider can be in a group with no accepted request behind them: the pair's request was erased, or the group predates acceptances being recorded.";

export const DEFINITION_SETS_NOTE =
  "Two sets of definitions appear in this report. The summary and the growth section use the shared definitions: staff (ADMIN and MANAGER accounts) are excluded, weeks start on Monday in America/New_York, and totals count from the beginning of the data. The current-state section uses the dashboard's legacy definitions: every user with an email, staff included. Two similar-looking counts can therefore differ, and each is correct for its own definition.";

export const LEGACY_SERIES_NOTE =
  "The legacy growth series (line_chart in the CSV export: staff included, Sunday-start weeks, running totals that restart at the start of the window) is no longer on the dashboard and is not printed here. It remains in the CSV export, described in metric_definitions.csv.";

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

type Campaign = AdminReportDataset["campaign"];
type LegacyStats = AdminReportDataset["legacyStats"];

const CURRENT = "campaign_current_state";

const currentKpi = (label: string, column: string, value: number): Kpi => ({
  label,
  value: count(value, { stem: CURRENT, column, row: 0 }),
  badge: badgeOf(CURRENT, column),
});

const ROLE_COLUMNS = [
  ["DRIVER", "driver", "drivers"],
  ["RIDER", "rider", "riders"],
  ["VIEWER", "viewer", "viewers"],
] as const;

const seriesFile = (granularity: "daily" | "weekly") =>
  granularity === "daily" ? "campaign_daily_series" : "campaign_weekly_series";

const periodSuffix = (granularity: "daily" | "weekly") =>
  granularity === "daily" ? "on_day" : "in_week";

const summarySection = (campaign: Campaign): ReportSection => {
  const { current, series } = campaign;
  const roleKpis = (
    prefix: "search_on" | "live_search" | "in_carpool",
    noun: string,
    counts: Record<"DRIVER" | "RIDER" | "VIEWER", number>,
  ) =>
    ROLE_COLUMNS.map(([role, suffix, plural]) =>
      currentKpi(`${noun}: ${plural}`, `${prefix}_${suffix}`, counts[role]),
    );

  // Range totals: the per-day column summed, so the trace is the whole
  // column of the daily file, which holds every day of the range.
  const rangeTotals: Kpi[] = SERIES_METRIC_ORDER.map((metric) => {
    const column = `${SERIES_COLUMNS[metric].column}_on_day`;
    const total = series.daily.reduce(
      (sum, day) => sum + day.counts[metric],
      0,
    );
    return {
      label: `${SERIES_COLUMNS[metric].chartLabel} in range`,
      value: count(total, {
        stem: "campaign_daily_series",
        column,
        row: "sum",
      }),
      badge: badgeOf("campaign_daily_series", column),
    };
  });

  return {
    id: "summary",
    title: "Summary",
    lede: "Shared definitions, staff excluded. Totals for the selected range, then the platform as it stood when this report was generated.",
    orientation: "portrait",
    blocks: [
      { type: "heading", text: "Over the selected range" },
      { type: "kpis", items: rangeTotals },
      { type: "heading", text: "At export time" },
      {
        type: "kpis",
        items: [
          currentKpi("Counted users", "counted_users", current.countedUsers),
          currentKpi(
            "Onboarded users",
            "onboarded_users",
            current.onboardedUsers,
          ),
          ...roleKpis("search_on", "Search on", current.searchOn),
          ...roleKpis("live_search", "Live search", current.liveSearch),
          ...roleKpis("in_carpool", "In a carpool", current.inCarpool),
          currentKpi(
            "Conversations with messages",
            "conversations_with_messages",
            current.conversations.withMessages,
          ),
          currentKpi(
            "Two-way conversations",
            "conversations_two_way",
            current.conversations.twoWay,
          ),
        ],
      },
    ],
  };
};

const growthSection = (
  campaign: Campaign,
  granularity: "daily" | "weekly",
): ReportSection => {
  const stem = seriesFile(granularity);
  const suffix = periodSuffix(granularity);
  const points =
    granularity === "daily"
      ? campaign.series.daily.map((day) => ({
          label: calendarLabel(day.date),
          extra: [] as Cell[],
          complete: day.complete,
          counts: day.counts,
          cumulative: day.cumulative,
        }))
      : campaign.series.weekly.map((week, index) => ({
          label: calendarLabel(week.weekStart),
          extra: [
            count(week.daysInRange, {
              stem,
              column: "days_in_range",
              row: index,
            }),
          ],
          complete: week.complete,
          counts: week.counts,
          cumulative: week.cumulative,
        }));

  const badges = [
    ...new Set(
      SERIES_METRIC_ORDER.map((metric) => SERIES_COLUMNS[metric].kind),
    ),
  ].map(badgeFor);

  if (points.length === 0) {
    return {
      id: "growth",
      title: "Growth over the selected range",
      lede: "",
      orientation: "portrait",
      blocks: [{ type: "empty", text: GROWTH_CHART_EMPTY }],
    };
  }

  const config =
    granularity === "daily"
      ? buildDailyGrowthChartConfig({ daily: campaign.series.daily })
      : buildLineChartCountConfig({ weekly: campaign.series.weekly });

  const anyIncomplete = points.some((point) => !point.complete);
  const periodNoun = granularity === "daily" ? "day" : "week";

  const table: ReportTable = {
    id: "growth-table",
    head: [
      [
        { text: "" },
        ...(granularity === "weekly" ? [{ text: "" }] : []),
        ...SERIES_METRIC_ORDER.map((metric) => ({
          text: SERIES_COLUMNS[metric].chartLabel,
          colSpan: 2,
        })),
      ],
      [
        { text: granularity === "daily" ? "Day" : "Week of" },
        ...(granularity === "weekly" ? [{ text: "Days in range" }] : []),
        ...SERIES_METRIC_ORDER.flatMap(() => [
          { text: `This ${periodNoun}` },
          { text: "Total" },
        ]),
      ],
    ],
    align: [
      "left",
      ...(granularity === "weekly" ? (["right"] as const) : []),
      ...SERIES_METRIC_ORDER.flatMap(() => ["right", "right"] as const),
    ],
    widths: [
      1.6,
      ...(granularity === "weekly" ? [0.8] : []),
      ...SERIES_METRIC_ORDER.flatMap(() => [1, 1]),
    ],
    fontSize: 7,
    rows: points.map((point, index) => [
      { text: `${point.label}${point.complete ? "" : ` ${INCOMPLETE_MARK}`}` },
      ...point.extra,
      ...SERIES_METRIC_ORDER.flatMap((metric) => {
        const column = SERIES_COLUMNS[metric].column;
        return [
          count(point.counts[metric], {
            stem,
            column: `${column}_${suffix}`,
            row: index,
          }),
          count(point.cumulative[metric], {
            stem,
            column: `${column}_cumulative`,
            row: index,
          }),
        ];
      }),
    ]),
  };

  const range = `${calendarLabel(campaign.metadata.startDate)} to ${calendarLabel(campaign.metadata.endDate)}`;

  return {
    id: "growth",
    title: "Growth over the selected range",
    lede: `What was created from ${range}, ${granularity === "daily" ? "per America/New_York day" : "per Monday-start America/New_York week"}. Shared definitions, staff excluded.`,
    orientation: "portrait",
    blocks: [
      {
        type: "heading",
        text: `Cumulative growth, ${granularity === "daily" ? "daily" : "weekly"}`,
        badges,
      },
      {
        type: "chart",
        chart: {
          id: "growth-chart",
          config: config as unknown as ChartConfiguration,
          heightPt: 290,
          incomplete: points.map((point) => !point.complete),
        },
        caption: [
          "Each line is a total since the beginning of the data, to the end of each period, so a period reads the same whichever range is selected. Every series is shown, including messages, which the dashboard hides until its legend is clicked.",
          "Requests, carpools and messages count surviving records only: a declined request, a dissolved carpool or a deleted conversation no longer counts, so an earlier period can read lower in a later report. Profiles created before November 2025 carry the date they were migrated.",
          ...(anyIncomplete
            ? [
                `Shaded periods are not complete (${granularity === "daily" ? "today" : "a week not yet over, or cut by the range"}); their counts are still growing.`,
              ]
            : []),
        ],
      },
      {
        type: "heading",
        text: `Per ${periodNoun} and cumulative`,
      },
      {
        type: "table",
        table,
        caption: anyIncomplete
          ? [
              `${INCOMPLETE_MARK} Not complete: ${granularity === "daily" ? "today, whose counts are still growing" : "a week cut by the range or not yet over, so its counts cover fewer than seven days or are still growing"}.`,
            ]
          : undefined,
      },
    ],
  };
};

const userCountsBlocks = (stats: LegacyStats): Block[] => {
  const u = stats.userCounts;
  const rows: [string, number, number, number, number][] = [
    ["Total", u.totalAO, u.totalANO, u.totalIO, u.totalINO],
    ["Driver", u.driverAO, u.driverANO, u.driverIO, u.driverINO],
    ["Rider", u.riderAO, u.riderANO, u.riderIO, u.riderINO],
    ["Viewer", u.viewerAO, u.viewerANO, u.viewerIO, u.viewerINO],
  ];
  const columns = [
    "Active Onboarded",
    "Active Not Onboarded",
    "Inactive Onboarded",
    "Inactive Not Onboarded",
  ];
  return [
    {
      type: "heading",
      text: "Users by role, status and onboarding",
      badges: [badgeOf("user_counts", "Active Onboarded")],
    },
    {
      type: "chart",
      chart: {
        id: "user-counts-chart",
        config: buildUserCountsChartConfig(u) as unknown as ChartConfiguration,
        heightPt: 250,
      },
      caption: [
        "Status is each user's own on/off switch, not whether their co-op is running. A user with no carpool profile counts as a Viewer with status Inactive.",
      ],
    },
    {
      type: "table",
      table: {
        id: "user-counts-table",
        head: [[{ text: "Role" }, ...columns.map((text) => ({ text }))]],
        align: ["left", "right", "right", "right", "right"],
        rows: rows.map(([label, ...values], row) => [
          { text: label },
          ...values.map((value, index) =>
            count(value, { stem: "user_counts", column: columns[index], row }),
          ),
        ]),
      },
    },
  ];
};

/** A quick-stats figure the CSV may leave blank, printed as the dashboard does. */
const quickStat = (
  label: string,
  column: string,
  value: number | string,
  round = false,
): Kpi => {
  const text =
    typeof value === "string"
      ? value
      : round
        ? String(Math.round(value * 10) / 10)
        : integer(value);
  return {
    label,
    value: traced(text, {
      stem: "quick_stats",
      column,
      row: 0,
      ...(round ? { format: "round1" as const } : {}),
    }),
    badge: badgeOf("quick_stats", column),
  };
};

const quickStatsBlocks = (stats: LegacyStats): Block[] => {
  const q = quickStatsFigures(stats);
  return [
    { type: "heading", text: "Conversations and groups" },
    {
      type: "kpis",
      items: [
        quickStat(
          "Total conversations",
          "Total Conversations",
          q.totalConversationCount,
        ),
        quickStat(
          "Conversations with > 1 message",
          "Total Conversations With > 1 Message",
          q.totalWithMsgCount,
        ),
        quickStat(
          "Avg messages per conversation with > 1 message",
          "Avg Messages Per Conversation with > 1 Message",
          q.avgConvWithMsg,
          true,
        ),
        quickStat("Avg messages", "Avg Messages", q.avgMsg, true),
        quickStat("Total groups", "Total Groups", q.groupCount),
        quickStat(
          "Drivers in a group",
          "PercentDriversInGroup",
          q.percentDriversInGroup,
        ),
        quickStat(
          "Riders in a group",
          "PercentRidersInGroup",
          q.percentRidersInGroup,
        ),
        quickStat(
          "Average riders per group",
          "AverageRidersPerGroup",
          q.averageRidersPerGroup,
        ),
      ],
    },
    {
      type: "paragraph",
      tone: "caption",
      text: `Legacy definitions, staff included. A figure shown as ${UNDEFINED_STAT} has nothing to take a share of.`,
    },
  ];
};

const requestStatusBlocks = (stats: LegacyStats): Block[] => {
  const heading: Block = {
    type: "heading",
    text: REQUEST_STATUS_TITLE,
    badges: [badgeOf("request_funnel", "Count (current state)")],
  };
  if (isFunnelEmpty(stats.requestFunnel)) {
    return [heading, { type: "empty", text: REQUEST_STATUS_EMPTY }];
  }
  const stages = buildFunnelStages(stats.requestFunnel);
  const rateText = (stage: (typeof stages)[number]) =>
    stage.rate === null
      ? stage.exceedsPrevious
        ? "n/a *"
        : "-"
      : `${stage.rate}%`;
  const bars: FunnelBar[] = stages.map((stage, row) => ({
    label: stage.label,
    widthPercent: stage.widthPercent,
    count: count(stage.count, {
      stem: "request_funnel",
      column: "Count (current state)",
      row,
    }),
    rate: traced(rateText(stage), {
      stem: "request_funnel",
      column: "PercentOfPreviousStage",
      row,
    }),
  }));
  return [
    heading,
    { type: "funnel", bars },
    {
      type: "table",
      table: {
        id: "request-status-table",
        head: [
          [
            { text: "Stage" },
            { text: "Count (current state)" },
            { text: REQUEST_STATUS_RATE_HEADER },
          ],
        ],
        align: ["left", "right", "right"],
        rows: bars.map((bar) => [{ text: bar.label }, bar.count, bar.rate]),
      },
      caption: [
        REQUEST_STATUS_CAPTION,
        ...(stages.some((stage) => stage.exceedsPrevious)
          ? [REQUEST_STATUS_EXCEEDS_NOTE]
          : []),
      ],
    },
  ];
};

const DAY_ABBREVIATIONS = ["Su", "M", "Tu", "W", "Th", "F", "S"];

const daysFrequencyBlocks = (stats: LegacyStats): Block[] => {
  const { riderDayCount, driverDayCount } = stats.daysFrequency;
  return [
    {
      type: "heading",
      text: "Days carpooling frequency",
      badges: [badgeOf("days_frequency", "RiderCount")],
    },
    {
      type: "chart",
      chart: {
        id: "days-frequency-chart",
        config: buildDaysFrequencyChartConfig(
          stats.daysFrequency,
        ) as unknown as ChartConfiguration,
        heightPt: 210,
      },
      caption: [
        'All bars currently only include active users aside from "Inactive".',
      ],
    },
    {
      type: "table",
      table: {
        id: "days-frequency-table",
        head: [[{ text: "Day" }, { text: "Riders" }, { text: "Drivers" }]],
        align: ["left", "right", "right"],
        rows: DAY_ABBREVIATIONS.map((day, row) => [
          { text: day },
          count(riderDayCount[row] ?? 0, {
            stem: "days_frequency",
            column: "RiderCount",
            row,
          }),
          count(driverDayCount[row] ?? 0, {
            stem: "days_frequency",
            column: "DriverCount",
            row,
          }),
        ]),
      },
    },
  ];
};

const weekdayBlocks = (stats: LegacyStats): Block[] => {
  const heading: Block = {
    type: "heading",
    text: "Drivers and riders by day of the week",
    badges: [badgeOf("days_by_weekday", "Drivers")],
  };
  const weekday = stats.daysByWeekday;
  if (isDaysByWeekdayEmpty(weekday)) {
    return [heading, { type: "empty", text: DAYS_BY_WEEKDAY_EMPTY }];
  }
  const stem = "days_by_weekday";
  const unspecifiedRow = weekday.days.length;
  return [
    heading,
    {
      type: "chart",
      chart: {
        id: "weekday-chart",
        config: buildDaysByWeekdayChartConfig({
          daysByWeekday: weekday,
        }) as unknown as ChartConfiguration,
        heightPt: 230,
      },
      caption: [
        "Active drivers and riders only. Viewers are not counted. Someone available on several days is counted on each.",
      ],
    },
    {
      type: "table",
      table: {
        id: "weekday-table",
        head: [
          [
            { text: "Day" },
            { text: "Drivers" },
            { text: "Riders" },
            { text: "No driver" },
          ],
        ],
        align: ["left", "right", "right", "left"],
        rows: [
          ...weekday.days.map((day, row) => [
            { text: day.day },
            count(day.drivers, { stem, column: "Drivers", row }),
            count(day.riders, { stem, column: "Riders", row }),
            traced(day.stranded ? "Yes" : "No", {
              stem,
              column: "No Driver",
              row,
            }),
          ]),
          [
            { text: UNSPECIFIED_DAYS_LABEL },
            count(weekday.unspecified.drivers, {
              stem,
              column: "Drivers",
              row: unspecifiedRow,
            }),
            count(weekday.unspecified.riders, {
              stem,
              column: "Riders",
              row: unspecifiedRow,
            }),
            { text: "" },
          ],
        ],
      },
    },
  ];
};

const cityBlocks = (stats: LegacyStats): Block[] => {
  const heading: Block = {
    type: "heading",
    text: "Supply and demand by city",
    badges: [badgeOf("supply_by_city", "Drivers")],
  };
  const rows = stats.supplyByCity;
  if (rows.length === 0) {
    return [heading, { type: "empty", text: SUPPLY_BY_CITY_EMPTY }];
  }
  const stem = "supply_by_city";
  return [
    heading,
    {
      type: "chart",
      chart: {
        id: "city-chart",
        config: buildSupplyByCityChartConfig({
          supplyByCity: rows,
        }) as unknown as ChartConfiguration,
        // The dashboard's own row-based height, at print scale.
        heightPt: Math.round(supplyByCityChartHeight(rows.length) * 0.5),
      },
      caption: [
        "Active drivers and riders only, whose co-op is live today. Viewers are not counted. A city marked (no driver) has riders and no driver.",
      ],
    },
    {
      type: "table",
      table: {
        id: "city-table",
        head: [
          [
            { text: "City" },
            { text: "Drivers" },
            { text: "Riders" },
            { text: "Open seats" },
            { text: "Riders per driver" },
            { text: "No driver" },
          ],
        ],
        align: ["left", "right", "right", "right", "right", "left"],
        widths: [2, 1, 1, 1, 1.2, 1],
        rows: rows.map((city, row) => [
          { text: city.city },
          count(city.drivers, { stem, column: "Drivers", row }),
          count(city.riders, { stem, column: "Riders", row }),
          count(city.openSeats, { stem, column: "Open Seats", row }),
          traced(
            city.ridersPerDriver === null ? "-" : String(city.ridersPerDriver),
            { stem, column: "Riders Per Driver", row },
          ),
          traced(city.stranded ? "Yes" : "No", {
            stem,
            column: "No Driver",
            row,
          }),
        ]),
      },
    },
  ];
};

const LAST_SEEN_ROWS = [
  ["Under 1 day", "last_seen_under_1_day", "under1Day"],
  ["1 to 7 days", "last_seen_1_to_7_days", "days1To7"],
  ["7 to 14 days", "last_seen_7_to_14_days", "days7To14"],
  ["14 to 30 days", "last_seen_14_to_30_days", "days14To30"],
  ["Lapsed", "last_seen_lapsed", "lapsed"],
  ["Beyond the session lifetime", "last_seen_beyond_max_age", "beyondMaxAge"],
  ["No session", "last_seen_no_session", "noSession"],
] as const;

const lastSeenBlocks = (campaign: Campaign): Block[] => [
  {
    type: "heading",
    text: "Last seen (shared definitions, staff excluded)",
    badges: [badgeOf(CURRENT, "last_seen_under_1_day")],
  },
  {
    type: "table",
    table: {
      id: "last-seen-table",
      head: [[{ text: "Last seen" }, { text: "Users" }, { text: "Kind" }]],
      align: ["left", "right", "left"],
      widths: [2, 1, 1.4],
      rows: LAST_SEEN_ROWS.map(([label, column, key]) => [
        { text: label },
        count(campaign.current.lastSeen[key], {
          stem: CURRENT,
          column,
          row: 0,
        }),
        { text: kindLabel(definitionFor(CURRENT, column).kind) },
      ]),
    },
    caption: [definitionFor(CURRENT, "last_seen_under_1_day").limitations],
  },
];

const currentSection = (
  stats: LegacyStats,
  campaign: Campaign,
): ReportSection => ({
  id: "current",
  title: "Current state at export time",
  lede: "A snapshot of the platform when this report was generated. The selected date range does not affect anything in this section. Legacy definitions (staff included), except the last-seen table.",
  orientation: "portrait",
  blocks: [
    ...userCountsBlocks(stats),
    ...quickStatsBlocks(stats),
    ...requestStatusBlocks(stats),
    ...daysFrequencyBlocks(stats),
    ...weekdayBlocks(stats),
    ...cityBlocks(stats),
    ...lastSeenBlocks(campaign),
  ],
});

/** The columns of the definitions table, in the order `metric_definitions.csv` writes them. */
export const DEFINITIONS_TABLE_COLUMNS = [
  ["File", "file"],
  ["Column", "column"],
  ["Kind", "kind"],
  ["Set", "definitions"],
  ["Range", "affected_by_date_range"],
  ["Definition", "definition"],
  ["Source", "source"],
  ["Population", "population"],
  ["Limitations", "limitations"],
] as const;

const definitionCell = (
  row: MetricDefinition,
  key: (typeof DEFINITIONS_TABLE_COLUMNS)[number][1],
): string => {
  switch (key) {
    case "affected_by_date_range":
      return row.affectedByDateRange ? "yes" : "no";
    default:
      return row[key];
  }
};

/** Known limitations, quoted from the definitions rather than restated. */
const KNOWN_LIMITATIONS: [string, string][] = [
  ["campaign_daily_series", "signups_on_day"],
  ["campaign_daily_series", "profiles_created_on_day"],
  ["campaign_daily_series", "requests_created_on_day"],
  ["campaign_daily_series", "messages_sent_on_day"],
  ["campaign_current_state", "last_seen_under_1_day"],
];

const definitionsSection = (): ReportSection => ({
  id: "definitions",
  title: "Definitions and limitations",
  lede: "What every number in this report and in the CSV export means, and how it can mislead.",
  orientation: "landscape",
  blocks: [
    { type: "heading", text: "Kinds of number" },
    {
      type: "table",
      table: {
        id: "kinds-table",
        head: [[{ text: "Kind" }, { text: "Meaning" }]],
        align: ["left", "left"],
        widths: [1, 5],
        rows: (Object.keys(METRIC_KINDS) as MetricKind[]).map((kind) => [
          { text: kindLabel(kind) },
          { text: METRIC_KINDS[kind] },
        ]),
      },
    },
    { type: "heading", text: "Two sets of definitions" },
    { type: "paragraph", text: DEFINITION_SETS_NOTE },
    { type: "paragraph", text: LEGACY_SERIES_NOTE },
    { type: "heading", text: "Known limitations" },
    ...KNOWN_LIMITATIONS.map(([stem, column]): Block => ({
      type: "paragraph",
      text: `${column}: ${definitionFor(stem, column).limitations}`,
    })),
    { type: "heading", text: "Every column of every file" },
    {
      type: "table",
      table: {
        id: "definitions-table",
        head: [DEFINITIONS_TABLE_COLUMNS.map(([text]) => ({ text }))],
        align: DEFINITIONS_TABLE_COLUMNS.map(() => "left" as const),
        // Wide enough that the longest identifiers ("campaign_weekly_series",
        // "current_state_snapshot", "carpool_search.date_created") stay on
        // one line at 6pt; the prose columns take what is left.
        widths: [1.75, 1.6, 1.5, 0.5, 0.5, 2.1, 1.75, 1.7, 2.1],
        fontSize: 6,
        rows: METRIC_DEFINITIONS.map((row) =>
          DEFINITIONS_TABLE_COLUMNS.map(([, key]) => ({
            text: definitionCell(row, key),
          })),
        ),
      },
    },
  ],
});

// ---------------------------------------------------------------------------
// The model
// ---------------------------------------------------------------------------

/** Daily for a range of {@link DAILY_MAX_DAYS} days or fewer, weekly beyond. */
export const granularityFor = (dataset: AdminReportDataset) =>
  dataset.campaign.series.daily.length <= DAILY_MAX_DAYS
    ? ("daily" as const)
    : ("weekly" as const);

export const buildReportModel = (dataset: AdminReportDataset): ReportModel => {
  const { campaign, legacyStats, collectedAt } = dataset;
  const granularity = granularityFor(dataset);
  const { metadata } = campaign;

  return {
    granularity,
    footer: REPORT_FOOTER,
    cover: {
      title: REPORT_TITLE,
      rangeLabel: `${calendarLabel(metadata.startDate)} – ${calendarLabel(metadata.endDate)}`,
      generatedLabel: `${bostonDateTime(collectedAt)} (${utcDateTime(collectedAt)})`,
      facts: [
        {
          label: "Selected range",
          value: `${calendarLabel(metadata.startDate)} – ${calendarLabel(metadata.endDate)} (America/New_York dates, inclusive)`,
        },
        {
          label: "Generated",
          value: `${bostonDateTime(collectedAt)} (${utcDateTime(collectedAt)})`,
        },
        {
          label: "Definitions version",
          value: String(metadata.definitionsVersion),
          trace: { stem: CURRENT, column: "definitions_version", row: 0 },
        },
        {
          label: "Staff accounts excluded from the summary and growth",
          value: integer(metadata.staffExcludedCount),
          trace: { stem: CURRENT, column: "staff_excluded", row: 0 },
        },
        {
          label: "Growth detail",
          value:
            granularity === "daily"
              ? `Per day (ranges of ${DAILY_MAX_DAYS} days or fewer)`
              : `Per week (ranges longer than ${DAILY_MAX_DAYS} days)`,
        },
      ],
      howToRead: [
        "Every number in this report was read from the database in one transaction when the report was generated, together with every CSV in the same download, so the two always agree.",
        `Each number carries a badge. ${kindLabel("historical_series")}: counts by creation date from records that are never removed, so a past period reads the same in every report. ${kindLabel("surviving_record_count")}: counts only records that still exist, so a past period can read lower later. ${kindLabel("current_state_snapshot")}: true at the moment the report was generated, and not affected by the date range. ${kindLabel("estimated")}: inferred, accurate only within its stated tolerance.`,
        "The growth section is history over the selected range. The current-state section is a snapshot of now. The last section defines every number and lists the known limitations.",
      ],
    },
    sections: [
      summarySection(campaign),
      growthSection(campaign, granularity),
      currentSection(legacyStats, campaign),
      definitionsSection(),
    ],
  };
};

/** Every cell and KPI value the model will print, with its section. */
export const printedValues = (
  model: ReportModel,
): { section: SectionId | "cover"; cell: Cell }[] => [
  ...model.cover.facts.map((fact) => ({
    section: "cover" as const,
    cell: { text: fact.value, trace: fact.trace },
  })),
  ...model.sections.flatMap((section) =>
    section.blocks.flatMap((block) => {
      const cells: Cell[] =
        block.type === "kpis"
          ? block.items.map((item) => item.value)
          : block.type === "table"
            ? block.table.rows.flat()
            : block.type === "funnel"
              ? block.bars.flatMap((bar) => [bar.count, bar.rate])
              : [];
      return cells.map((cell) => ({ section: section.id, cell }));
    }),
  ),
];
