import { UNSPECIFIED_DAYS_LABEL } from "../adminDashboardLabels";
import { quickStatsFigures } from "../adminExportFiles";
import { UNDEFINED_STAT } from "../adminQuickStats";
import { buildFunnelStages, type FunnelStage } from "../adminRequestFunnel";
import {
  METRIC_DEFINITIONS,
  METRIC_KINDS,
  type MetricDefinition,
  type MetricKind,
  SERIES_COLUMNS,
  SERIES_METRIC_ORDER,
} from "../analyticsMetricDefinitions";
import type { AdminReportDataset } from "../types";
import {
  figure,
  figureRow,
  type HeadlineFigure,
  masthead,
  notes,
  sectionHeading,
} from "./blocks";
import {
  columnChart,
  grid,
  groupedBars,
  legend,
  lineChart,
  orEmpty,
  proportionBar,
} from "./charts";
import {
  createReportDocument,
  type ReportDocument,
  type ReportFonts,
  type ReportLogo,
} from "./document";
import { GLOSSARY } from "./executive";
import { createFlow, type Flow, row } from "./flow";
import { bostonDateTime, dateLabel, integer, rangeLabel } from "./format";
import {
  allZero,
  currentTrace,
  DAILY_MAX_DAYS,
  DRIVERS,
  type Granularity,
  granularityFor,
  PROFILE_TABLE_INTRODUCED,
  periods,
  periodSuffix,
  periodTrace,
  rangeReaches,
  RIDERS,
  seriesStem,
  seriesTotal,
  SIGNUP_IMPORT_WEEK_END,
  STAFF_EXCLUDED,
  STAFF_INCLUDED,
} from "./series";
import {
  compactTable,
  drawTable,
  type TableCell,
  tableLeadHeight,
  type TableSpec,
} from "./table";
import { COLOUR, RAMP, SERIES, SPACE } from "./tokens";
import type { Trace } from "./trace";

/**
 * The Detailed analytics report (SCRUM-840, phase 4 of SCRUM-836): every
 * table SCRUM-832's PDF printed, on the phase 1 design system, for the
 * engineers and analysts who need every number rather than a summary.
 *
 * It replaces SCRUM-832's renderer and its Chart.js raster charts. What it
 * prints is the same set of numbers, each from the same CSV cell: the
 * selected period's totals, the current snapshot by role, the growth series
 * per period with running totals, accounts by role and status, last seen,
 * availability by weekday (both of the dashboard's tables), every city, the
 * conversation and carpool statistics, and the request stages with the
 * share each is of the one before. Then a methodology, and the data
 * dictionary on landscape pages.
 *
 * Built from the same single `getReportDataset` read as every CSV in the
 * export and as the Executive report beside it, so the two PDFs and the CSVs
 * cannot disagree.
 *
 * **Every printed number carries the trace of the CSV cell it equals**;
 * `detailed.test.ts` reads each one back out of the CSVs, checks that every
 * measured column SCRUM-832 printed is still printed, and builds the report
 * from rescaled counts to prove no other digit depends on the data. As in
 * the Executive report, populations are never mixed in one row, and the
 * definition-set names ("shared", "legacy") appear only from the
 * methodology on.
 */

export type DetailedAssets = { fonts: ReportFonts; logo: ReportLogo };

export const DETAILED_REPORT_TITLE = "NUCarpool Detailed Analytics Report";

/** The section from which the definition-set names may appear. */
export const DETAILED_METHODOLOGY_TITLE = "Methodology";

export const APPENDIX_TITLE = "Appendix: data dictionary";

/**
 * Printed in the data dictionary for a source, population or limitation
 * identical to the row above it in the same file. A third of the
 * dictionary's prose repeats that way; stating it once keeps every row's
 * meaning while sparing the reader pages of the same sentence.
 */
export const AS_ABOVE = "As above.";

/** The most city rows the chart draws; the table after it has every one. */
const CITY_CHART_ROWS = 12;

const NOTHING_IN_PERIOD = "Nothing was recorded in this period.";
const NOTHING_NOW =
  "No one is in this population at the moment of the snapshot.";

/**
 * The request-status note. "Conversion" appears only to deny it, as it did
 * in SCRUM-832's report.
 */
export const REQUEST_STATUS_NOTE =
  "Counts of requests and carpool members that exist now. Declined or withdrawn requests and dissolved carpools are removed, and a rider can be in a carpool with no accepted request behind them, so the share of the previous stage is not a conversion rate over time. Drivers are not counted in the last stage: a driver has no request of their own to be accepted.";

export const REQUEST_STATUS_EXCEEDS_NOTE =
  "n/a *: this stage is larger than the one before it, so it has no share.";

/** A kind's short name: the phrase its `METRIC_KINDS` sentence opens with. */
export const kindLabel = (kind: MetricKind): string =>
  METRIC_KINDS[kind].split(":")[0];

/** A kind's sentence after its short name, from a capital: "Counts rows…". */
const meaningOf = (kind: MetricKind): string => {
  const rest = METRIC_KINDS[kind].slice(kindLabel(kind).length + 2);
  return rest.charAt(0).toUpperCase() + rest.slice(1);
};

/** The definition row for a column; throws so a typo cannot pass silently. */
export const definitionFor = (
  stem: string,
  column: string,
): MetricDefinition => {
  const found = METRIC_DEFINITIONS.find(
    (entry) => entry.file === stem && entry.column === column,
  );
  if (!found) throw new Error(`No metric definition for ${stem}.${column}`);
  return found;
};

/** The report for one dataset, as a finished PDF and its draw log. */
export const buildDetailedReport = (
  dataset: AdminReportDataset,
  assets: DetailedAssets,
) => {
  const { campaign, collectedAt } = dataset;
  const { metadata } = campaign;
  const period = rangeLabel(metadata.startDate, metadata.endDate);
  const generated = bostonDateTime(collectedAt);
  const granularity = granularityFor(dataset);

  const pdf = createReportDocument({
    ...assets,
    title: DETAILED_REPORT_TITLE,
    subject: `${period}, generated ${generated}`,
  });
  const flow = createFlow(pdf);
  const context: Context = {
    pdf,
    flow,
    dataset,
    period,
    generated,
    granularity,
  };

  overview(context);
  growth(context);
  accounts(context);
  marketplace(context);
  carpoolsAndCommunication(context);
  methodology(context);
  flow.newPage("landscape");
  appendix(context);

  const pageCount = pdf.finish({
    headerLeft: DETAILED_REPORT_TITLE,
    headerRight: `Selected reporting period: ${period}`,
    footerLeft: `Generated ${generated} · Aggregate figures only`,
  });
  return { doc: pdf.doc, log: pdf.log, pageCount, pdf };
};

type Context = {
  pdf: ReportDocument;
  flow: Flow;
  dataset: AdminReportDataset;
  period: string;
  generated: string;
  granularity: Granularity;
};

const countItem = (
  label: string,
  value: number,
  trace: Trace,
  qualifier?: string,
): HeadlineFigure => ({ label, value: integer(value), trace, qualifier });

const counted = (value: number, trace: Trace): TableCell => ({
  text: integer(value),
  trace,
});

// ---------------------------------------------------------------------------
// 1. Overview: what the report covers, and the headline figures
// ---------------------------------------------------------------------------

const PERIOD_LABELS: Record<(typeof SERIES_METRIC_ORDER)[number], string> = {
  signups: "New signups",
  profilesCreated: "Profiles created",
  requestsCreated: "Requests sent",
  mixedRoleGroupsCreated: "Carpools formed",
  messagesSent: "Messages sent",
};

const PERIOD_QUALIFIERS: Record<(typeof SERIES_METRIC_ORDER)[number], string> =
  {
    signups: "Accounts created",
    profilesCreated: "Carpool profiles first saved",
    requestsCreated: "Surviving records",
    mixedRoleGroupsCreated: "Surviving records",
    messagesSent: "Surviving records",
  };

const utcDateTime = (iso: string) =>
  `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;

const overview = ({
  pdf,
  flow,
  dataset,
  period,
  generated,
  granularity,
}: Context) => {
  const { metadata, current: now } = dataset.campaign;

  flow.place(
    masthead(pdf, {
      title: DETAILED_REPORT_TITLE,
      period: `Selected reporting period: ${period}`,
      generated: `Generated ${generated}`,
      scope:
        "Every table in the data package, each number traced to its CSV cell · Staff accounts are excluded unless a figure says staff included",
    }),
  );

  flow.place(
    figureRow(pdf, {
      kicker: "Selected reporting period",
      detail: `${period} · ${STAFF_EXCLUDED}`,
      items: SERIES_METRIC_ORDER.map((metric) =>
        countItem(
          PERIOD_LABELS[metric],
          seriesTotal(dataset, metric),
          periodTrace(metric),
          PERIOD_QUALIFIERS[metric],
        ),
      ),
    }),
    { before: SPACE.lg },
  );

  flow.place(
    figureRow(pdf, {
      kicker: "Current snapshot",
      detail: `As of ${generated} · Not affected by the selected period · ${STAFF_EXCLUDED}`,
      items: [
        countItem(
          "Counted users",
          now.countedUsers,
          currentTrace("counted_users"),
          "All accounts, all time",
        ),
        countItem(
          "Onboarded users",
          now.onboardedUsers,
          currentTrace("onboarded_users"),
          "Finished onboarding",
        ),
        countItem(
          "Conversations with a message",
          now.conversations.withMessages,
          currentTrace("conversations_with_messages"),
          "Surviving records",
        ),
        countItem(
          "Two-way conversations",
          now.conversations.twoWay,
          currentTrace("conversations_two_way"),
          "Messages from both people",
        ),
      ],
    }),
    { before: SPACE.lg },
  );

  const roles = [
    ["DRIVER", "driver"],
    ["RIDER", "rider"],
    ["VIEWER", "viewer"],
  ] as const;
  const stages = [
    ["Search enabled", "search_on", now.searchOn],
    ["Live search", "live_search", now.liveSearch],
    ["In a carpool", "in_carpool", now.inCarpool],
  ] as const;
  const byRole = figure(pdf, {
    title: "Drivers, riders and viewers now",
    subtitle: `Current snapshot · ${STAFF_EXCLUDED}`,
    body: compactTable(pdf, {
      id: "snapshot-roles",
      head: ["", "Drivers", "Riders", "Viewers"],
      align: ["left", "right", "right", "right"],
      widths: [1.5, 1, 1, 1],
      rows: stages.map(([label, prefix, counts]) => [
        { text: label },
        ...roles.map(([role, suffix]) =>
          counted(counts[role], currentTrace(`${prefix}_${suffix}`)),
        ),
      ]),
    }),
    notes: [
      "Search enabled: search switched on. Live search: switched on and the co-op dates include today. In a carpool: a member of a carpool group. Each row is a subset of the one above.",
    ],
  });
  const supply = figure(pdf, {
    title: "Drivers and riders, by stage",
    subtitle: `Current snapshot · ${STAFF_EXCLUDED}`,
    legend: allZero([now.searchOn.DRIVER, now.searchOn.RIDER])
      ? undefined
      : legend(pdf, [DRIVERS, RIDERS], { chart: "overview-supply" }),
    body: orEmpty(
      pdf,
      groupedBars(pdf, {
        id: "overview-supply",
        series: [DRIVERS, RIDERS],
        labelWidth: 62,
        rows: stages.map(([label, prefix, counts]) => ({
          label,
          values: [counts.DRIVER, counts.RIDER],
          traces: [
            currentTrace(`${prefix}_driver`),
            currentTrace(`${prefix}_rider`),
          ],
        })),
      }),
      allZero([now.searchOn.DRIVER, now.searchOn.RIDER]),
      NOTHING_NOW,
    ),
  });
  flow.place(row([byRole, supply], [1, 1]), { before: SPACE.xl });

  flow.place(
    figure(pdf, {
      title: "About this report",
      body: compactTable(pdf, {
        id: "about",
        head: ["", ""],
        align: ["left", "left"],
        widths: [1, 2.6],
        rows: [
          [
            { text: "Selected reporting period" },
            {
              text: `${rangeLabel(metadata.startDate, metadata.endDate)} (America/New_York dates, inclusive)`,
            },
          ],
          [
            { text: "Generated" },
            { text: `${generated} (${utcDateTime(dataset.collectedAt)})` },
          ],
          [
            { text: "Growth detail" },
            {
              text:
                granularity === "daily"
                  ? `Per day (periods of ${DAILY_MAX_DAYS} days or fewer)`
                  : `Per Monday-start week (periods longer than ${DAILY_MAX_DAYS} days)`,
            },
          ],
          [
            { text: "Staff accounts excluded" },
            counted(
              metadata.staffExcludedCount,
              currentTrace("staff_excluded"),
            ),
          ],
          [
            { text: "Definitions version" },
            {
              text: String(metadata.definitionsVersion),
              trace: currentTrace("definitions_version"),
            },
          ],
        ],
      }),
      notes: [
        "Every number was read from the database in one transaction, together with every CSV in the same download, so a number here equals its cell there. The data dictionary at the end names every file and column.",
        "Selected-period figures count what was created during the chosen dates. Current-snapshot figures describe the platform when the report was generated and are not affected by the dates. Surviving records count only rows that still exist, so a past period can read lower in a later report. Estimated figures are inferred rather than recorded.",
      ],
    }),
    { before: SPACE.xl },
  );
};

// ---------------------------------------------------------------------------
// 2. Growth over the selected period
// ---------------------------------------------------------------------------

const PERIOD_LEGEND = [
  { label: "Complete period", colour: SERIES.primary },
  { label: "Period in progress", colour: SERIES.primary, hollow: true },
];

const growth = ({ pdf, flow, dataset, period, granularity }: Context) => {
  const points = periods(dataset, granularity);
  const stem = seriesStem(granularity);
  const suffix = periodSuffix(granularity);
  const unit = granularity === "daily" ? "day" : "week";
  const anyPartial = points.some((p) => !p.complete);
  const caveats = [
    ...(rangeReaches(dataset, SIGNUP_IMPORT_WEEK_END)
      ? [SERIES_COLUMNS.signups.limitations]
      : []),
    ...(rangeReaches(dataset, PROFILE_TABLE_INTRODUCED)
      ? [SERIES_COLUMNS.profilesCreated.limitations.split(".")[0] + "."]
      : []),
  ];

  const heading = sectionHeading(
    pdf,
    "Growth over the selected period",
    `What was created in the selected reporting period, ${period}, per America/New_York ${unit}${granularity === "weekly" ? " starting Monday" : ""}, and the running total since the beginning of the data. ${STAFF_EXCLUDED}.`,
  );

  const growthTable: TableSpec = {
    id: "growth-table",
    title: `New and running total, per ${unit}`,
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
        ...(granularity === "weekly" ? [{ text: "Days" }] : []),
        ...SERIES_METRIC_ORDER.flatMap(() => [
          { text: "New" },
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
      1.5,
      ...(granularity === "weekly" ? [0.6] : []),
      ...SERIES_METRIC_ORDER.flatMap(() => [0.9, 1]),
    ],
    rows: points.map((p) => [
      { text: `${dateLabel(p.date)}${p.complete ? "" : " †"}` },
      ...(granularity === "weekly"
        ? [
            {
              text: String(p.daysInRange),
              trace: { stem, column: "days_in_range", row: p.row } as Trace,
            },
          ]
        : []),
      ...SERIES_METRIC_ORDER.flatMap((metric) => {
        const column = SERIES_COLUMNS[metric].column;
        return [
          counted(p.counts[metric], {
            stem,
            column: `${column}_${suffix}`,
            row: p.row,
          }),
          counted(p.cumulative[metric], {
            stem,
            column: `${column}_cumulative`,
            row: p.row,
          }),
        ];
      }),
    ]),
  };

  if (points.length < 2) {
    // One period has no shape to chart; its row in the table says it all,
    // so the heading is kept on the page the table starts on.
    flow.ensure(
      heading.height(pdf.box().width) +
        SPACE.xl +
        tableLeadHeight(pdf, growthTable),
    );
    flow.place(heading, { before: SPACE.xl });
  } else {
    const runningTotal = figure(pdf, {
      title: "Accounts created, running total",
      subtitle: `All counted accounts created up to the end of each ${unit}, not only those in the period · ${STAFF_EXCLUDED}`,
      body: orEmpty(
        pdf,
        lineChart(pdf, {
          id: "growth-users",
          height: 112,
          axis: {
            kind: "dates",
            dates: points.map((p) => p.date),
            granularity,
          },
          partial: points.map((p) => !p.complete),
          series: [
            {
              ...DRIVERS,
              key: "signups",
              label: "Counted users",
              values: points.map((p) => p.cumulative.signups),
              traces: points.map((p) => ({
                stem,
                column: "signups_cumulative",
                row: p.row,
              })),
            },
          ],
        }),
        allZero(points.map((p) => p.cumulative.signups)),
        "No counted accounts yet.",
      ),
      notes:
        anyPartial && !allZero(points.map((p) => p.cumulative.signups))
          ? ["Shaded: a period still in progress."]
          : [],
    });
    flow.placeTogether([heading, runningTotal], { before: SPACE.xl });

    // One small chart per metric, each on its own scale: low-volume carpools
    // are never drawn against thousands of messages.
    const panels = SERIES_METRIC_ORDER.map((metric) => {
      const meaning = SERIES_COLUMNS[metric];
      const surviving = meaning.kind === "surviving_record_count";
      return figure(pdf, {
        title: meaning.chartLabel,
        subtitle: surviving ? "Surviving records" : "All records",
        body: orEmpty(
          pdf,
          columnChart(pdf, {
            id: `growth-${metric}`,
            height: 74,
            series: [
              {
                key: metric,
                label: meaning.chartLabel,
                colour: SERIES.primary,
              },
            ],
            axis: {
              kind: "dates",
              dates: points.map((p) => p.date),
              granularity,
            },
            labels: "max",
            data: points.map((p) => ({
              values: [p.counts[metric]],
              partial: !p.complete,
              traces: [
                { stem, column: `${meaning.column}_${suffix}`, row: p.row },
              ],
            })),
          }),
          points.every((p) => p.counts[metric] === 0),
          NOTHING_IN_PERIOD,
        ),
      });
    });
    const explainer = notes(pdf, [
      "Each chart has its own scale; compare shapes, not heights, across charts. The labelled column is the largest.",
      anyPartial
        ? `Hollow ${unit}s are still in progress${granularity === "weekly" ? " or cut by the period's edges" : ""}: their counts are lower than a full ${unit}'s.`
        : `Every ${unit} shown is complete.`,
      "Surviving records: declined requests, dissolved carpools and deleted conversations are not counted.",
    ]);
    flow.place(
      figure(pdf, {
        title: `New activity per ${unit}`,
        subtitle: `Selected reporting period · ${STAFF_EXCLUDED}`,
        legend: legend(pdf, PERIOD_LEGEND, { chart: "growth-legend" }),
        body: grid([...panels, explainer], 3, { rowGap: SPACE.lg }),
      }),
      { before: SPACE.xl },
    );
  }

  drawTable(pdf, flow, growthTable);
  flow.place(
    notes(pdf, [
      `New: created in the ${unit}. Total: created up to the end of the ${unit}, since the beginning of the data, so a ${unit} reads the same whichever period is selected.${anyPartial ? ` † A ${unit} still in progress${granularity === "weekly" ? " or cut by the period's edges" : ""}.` : ""}`,
      "Requests, carpools and messages count surviving records only: a declined request, a dissolved carpool or a deleted conversation no longer counts.",
      ...caveats,
    ]),
    { before: SPACE.xs },
  );
};

// ---------------------------------------------------------------------------
// 3. Accounts and engagement
// ---------------------------------------------------------------------------

/**
 * The last-seen buckets in the current-state file's order, each with its
 * colour: the grey ramp dark to light, and the accent for sessions whose age
 * cannot be read, as in the Executive report.
 */
const LAST_SEEN = [
  ["under1Day", "Under 1 day", "last_seen_under_1_day", RAMP[0]],
  ["days1To7", "1–7 days", "last_seen_1_to_7_days", RAMP[1]],
  ["days7To14", "7–14 days", "last_seen_7_to_14_days", RAMP[2]],
  ["days14To30", "14–30 days", "last_seen_14_to_30_days", RAMP[3]],
  ["lapsed", "30 days or more", "last_seen_lapsed", RAMP[4]],
  ["beyondMaxAge", "Unclassified", "last_seen_beyond_max_age", COLOUR.accent],
  ["noSession", "No session", "last_seen_no_session", RAMP[5]],
] as const;

const accounts = ({ pdf, flow, dataset }: Context) => {
  const u = dataset.legacyStats.userCounts;
  // The rows and columns of user_counts.csv, in its order.
  const statusColumns = [
    "Active Onboarded",
    "Active Not Onboarded",
    "Inactive Onboarded",
    "Inactive Not Onboarded",
  ] as const;
  const roleRows: [string, number[]][] = [
    ["All", [u.totalAO, u.totalANO, u.totalIO, u.totalINO]],
    ["Drivers", [u.driverAO, u.driverANO, u.driverIO, u.driverINO]],
    ["Riders", [u.riderAO, u.riderANO, u.riderIO, u.riderINO]],
    ["Viewers", [u.viewerAO, u.viewerANO, u.viewerIO, u.viewerINO]],
  ];
  const accountsTable = figure(pdf, {
    title: "Accounts by role, status and onboarding",
    subtitle: `Current snapshot · ${STAFF_INCLUDED}`,
    body: compactTable(pdf, {
      id: "accounts",
      head: [
        "",
        "Active, onboarded",
        "Active, not onboarded",
        "Inactive, onboarded",
        "Inactive, not onboarded",
      ],
      align: ["left", "right", "right", "right", "right"],
      widths: [1, 1.3, 1.5, 1.4, 1.6],
      rows: roleRows.map(([label, values], roleRow) => [
        { text: label },
        ...values.map((value, index) =>
          counted(value, {
            stem: "user_counts",
            column: statusColumns[index],
            row: roleRow,
          }),
        ),
      ]),
    }),
    notes: [
      `Status is each user's own on/off switch, not whether their co-op is running; a user with no carpool profile is an inactive Viewer. Includes staff, so "All" can exceed counted users.`,
    ],
  });

  const seen = dataset.campaign.current.lastSeen;
  const counts = dataset.campaign.current;
  const lastSeenChart = figure(pdf, {
    title: "When counted users were last seen",
    subtitle: `Estimated from session expiry · Current snapshot · ${STAFF_EXCLUDED}`,
    body: orEmpty(
      pdf,
      proportionBar(pdf, {
        id: "last-seen",
        parts: LAST_SEEN.filter(
          ([key]) => key !== "beyondMaxAge" || seen.beyondMaxAge > 0,
        ).map(([key, label, column, colour]) => ({
          key,
          label,
          value: seen[key],
          colour,
          trace: currentTrace(column),
        })),
        sharesInside: true,
      }),
      counts.countedUsers === 0,
      NOTHING_NOW,
    ),
    notes: [
      'Accurate to about a day. "No session" includes users who signed out, so it is not the same as never having signed in. Unclassified: sessions that expire later than the 30-day lifetime allows, so their age cannot be read.',
    ],
  });
  const lastSeenTable = figure(pdf, {
    title: "Last seen, by bucket",
    subtitle: `Current snapshot · ${STAFF_EXCLUDED}`,
    body: compactTable(pdf, {
      id: "last-seen-table",
      head: ["Last seen", "Users", "Kind"],
      align: ["left", "right", "left"],
      widths: [1.3, 0.8, 1.5],
      rows: LAST_SEEN.map(([key, label, column]) => [
        { text: label },
        counted(seen[key], currentTrace(column)),
        {
          text: kindLabel(definitionFor("campaign_current_state", column).kind),
        },
      ]),
    }),
  });

  flow.placeTogether(
    [
      sectionHeading(
        pdf,
        "Accounts and engagement",
        "Who has an account, how far each got through sign-up, and when counted users were last seen. All figures are a current snapshot.",
      ),
      accountsTable,
    ],
    { before: SPACE.xl },
  );
  flow.place(row([lastSeenChart, lastSeenTable], [1.25, 1]), {
    before: SPACE.xl,
  });
};

// ---------------------------------------------------------------------------
// 4. Marketplace: availability by weekday, and every city
// ---------------------------------------------------------------------------

const FREQUENCY_DAYS = ["Su", "M", "Tu", "W", "Th", "F", "S"];

const marketplace = ({ pdf, flow, dataset }: Context) => {
  const { daysByWeekday, daysFrequency, supplyByCity } = dataset.legacyStats;
  const days = daysByWeekday.days;

  const weekdayChart = figure(pdf, {
    title: "Availability by weekday",
    subtitle: `Search enabled · any co-op dates · ${STAFF_INCLUDED}`,
    legend: allZero(days.flatMap((day) => [day.drivers, day.riders]))
      ? undefined
      : legend(pdf, [DRIVERS, RIDERS], { chart: "weekday" }),
    body: orEmpty(
      pdf,
      columnChart(pdf, {
        id: "weekday",
        height: 120,
        series: [DRIVERS, RIDERS],
        axis: {
          kind: "categories",
          labels: days.map((day) => day.day.slice(0, 3)),
        },
        labels: "each",
        data: days.map((day, rowIndex) => ({
          values: [day.drivers, day.riders],
          traces: [
            { stem: "days_by_weekday", column: "Drivers", row: rowIndex },
            { stem: "days_by_weekday", column: "Riders", row: rowIndex },
          ],
          flag: day.stranded ? "No driver" : undefined,
        })),
      }),
      allZero(days.flatMap((day) => [day.drivers, day.riders])),
      NOTHING_NOW,
    ),
    notes: [
      "Anyone whose search is switched on, whatever their co-op dates: a wider population than live search. Someone available on several days is counted on each.",
    ],
  });

  const weekday = (column: "Drivers" | "Riders" | "No Driver", row: number) =>
    ({ stem: "days_by_weekday", column, row }) as Trace;
  const weekdayTable = figure(pdf, {
    title: "By weekday, with no day chosen",
    subtitle: "As days_by_weekday.csv holds it",
    body: compactTable(pdf, {
      id: "weekday-table",
      head: ["Day", "Drivers", "Riders", "No driver"],
      align: ["left", "right", "right", "right"],
      widths: [1.2, 0.8, 0.8, 0.9],
      flaggedRows: days.flatMap((day, index) => (day.stranded ? [index] : [])),
      rows: [
        ...days.map((day, rowIndex) => [
          { text: day.day },
          counted(day.drivers, weekday("Drivers", rowIndex)),
          counted(day.riders, weekday("Riders", rowIndex)),
          {
            text: day.stranded ? "Yes" : "No",
            trace: weekday("No Driver", rowIndex),
          },
        ]),
        [
          { text: UNSPECIFIED_DAYS_LABEL },
          counted(
            daysByWeekday.unspecified.drivers,
            weekday("Drivers", days.length),
          ),
          counted(
            daysByWeekday.unspecified.riders,
            weekday("Riders", days.length),
          ),
          { text: "" },
        ],
      ],
    }),
    notes: ["Unspecified: chose no weekday, so not drawn in the chart."],
  });

  const frequencyTable = figure(pdf, {
    title: "Days per week",
    subtitle: "As days_frequency.csv holds it",
    body: compactTable(pdf, {
      id: "frequency-table",
      head: ["Day", "Riders", "Drivers"],
      align: ["left", "right", "right"],
      widths: [0.8, 1, 1],
      rows: FREQUENCY_DAYS.map((day, rowIndex) => [
        { text: day },
        counted(daysFrequency.riderDayCount[rowIndex] ?? 0, {
          stem: "days_frequency",
          column: "RiderCount",
          row: rowIndex,
        }),
        counted(daysFrequency.driverDayCount[rowIndex] ?? 0, {
          stem: "days_frequency",
          column: "DriverCount",
          row: rowIndex,
        }),
      ]),
    }),
    notes: [
      "The dashboard's days-per-week chart: the same people counted the same way, so each weekday matches the table beside it.",
    ],
  });

  flow.placeTogether(
    [
      sectionHeading(
        pdf,
        "Marketplace: supply and demand",
        "Drivers are the constraint: each one can carry a few riders, so the balance of riders to drivers, by day and by place, decides how many riders can be matched. Current snapshot.",
      ),
      weekdayChart,
    ],
    { before: SPACE.xl },
  );
  flow.place(row([weekdayTable, frequencyTable], [1.25, 1]), {
    before: SPACE.lg,
  });

  // The chart keeps the largest cities, then Unknown and Other as the
  // aggregation produced them; the table after it has every row.
  const indexed = supplyByCity.map((city, index) => ({ city, index }));
  const named = indexed.filter(({ city }) => city.kind === "city");
  const shown = [
    ...named.slice(0, CITY_CHART_ROWS),
    ...indexed.filter(({ city }) => city.kind !== "city"),
  ];
  const cut = named.length > CITY_CHART_ROWS;
  flow.place(
    figure(pdf, {
      title: "Drivers and riders by home city",
      subtitle: `Live search · ${STAFF_INCLUDED} · Ordered by riders${cut ? ` · Largest ${CITY_CHART_ROWS} cities` : ""}`,
      legend: shown.length
        ? legend(pdf, [DRIVERS, RIDERS], { chart: "city" })
        : undefined,
      body: orEmpty(
        pdf,
        groupedBars(pdf, {
          id: "city",
          series: [DRIVERS, RIDERS],
          labelWidth: 90,
          rows: shown.map(({ city, index: rowIndex }) => ({
            label: city.city,
            values: [city.drivers, city.riders],
            traces: [
              { stem: "supply_by_city", column: "Drivers", row: rowIndex },
              { stem: "supply_by_city", column: "Riders", row: rowIndex },
            ],
            flag: city.stranded ? "No driver" : undefined,
          })),
        }),
        shown.length === 0,
        NOTHING_NOW,
      ),
      notes: [
        ...(cut
          ? ["Smaller cities are not drawn; every city is in the table below."]
          : []),
        "City is the free-text city of each home address, not a geocoded area; addresses with no city are Unknown. Includes staff, so totals can exceed the live-search figures on the first page.",
      ],
    }),
    { before: SPACE.xl },
  );

  const city = (column: string, row: number): Trace => ({
    stem: "supply_by_city",
    column,
    row,
  });
  // With no city there is no table: the chart above already says so.
  if (supplyByCity.length === 0) return;
  drawTable(pdf, flow, {
    id: "city-table",
    title: "Every city: drivers, riders and open seats",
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
    align: ["left", "right", "right", "right", "right", "right"],
    widths: [2.6, 1, 1, 1, 1.2, 1],
    rows: supplyByCity.map((entry, rowIndex) => [
      { text: entry.city },
      counted(entry.drivers, city("Drivers", rowIndex)),
      counted(entry.riders, city("Riders", rowIndex)),
      counted(entry.openSeats, city("Open Seats", rowIndex)),
      {
        text:
          entry.ridersPerDriver === null ? "—" : String(entry.ridersPerDriver),
        trace: city("Riders Per Driver", rowIndex),
      },
      {
        text: entry.stranded ? "Yes" : "No",
        trace: city("No Driver", rowIndex),
      },
    ]),
  });
  flow.place(
    notes(pdf, [
      `Live search · ${STAFF_INCLUDED} · Current snapshot. Open seats: seats the city's drivers offer. —: no driver, so no ratio.`,
    ]),
    { before: SPACE.xs },
  );
};

// ---------------------------------------------------------------------------
// 5. Carpools and communication
// ---------------------------------------------------------------------------

const quickStat = (
  label: string,
  column: string,
  value: number | string,
  qualifier: string,
  round = false,
): HeadlineFigure => ({
  label,
  value:
    typeof value === "string"
      ? value
      : round
        ? String(Math.round(value * 10) / 10)
        : integer(value),
  trace: {
    stem: "quick_stats",
    column,
    row: 0,
    ...(round ? { format: "round1" as const } : {}),
  },
  qualifier,
});

const rateText = (stage: FunnelStage) =>
  stage.rate === null
    ? stage.exceedsPrevious
      ? "n/a *"
      : "—"
    : `${stage.rate}%`;

const carpoolsAndCommunication = ({ pdf, flow, dataset }: Context) => {
  const q = quickStatsFigures(dataset.legacyStats);
  const stages = buildFunnelStages(dataset.legacyStats.requestFunnel);

  const conversations = figureRow(pdf, {
    kicker: "Conversations",
    detail: `Current snapshot · ${STAFF_INCLUDED} · Surviving records`,
    items: [
      quickStat(
        "Conversations",
        "Total Conversations",
        q.totalConversationCount,
        "That exist now",
      ),
      quickStat(
        "With more than one message",
        "Total Conversations With > 1 Message",
        q.totalWithMsgCount,
        "Of those",
      ),
      quickStat(
        "Average messages",
        "Avg Messages Per Conversation with > 1 Message",
        q.avgConvWithMsg,
        "Per conversation with more than one message",
        typeof q.avgConvWithMsg === "number",
      ),
      quickStat(
        "Average messages, all",
        "Avg Messages",
        q.avgMsg,
        "Per conversation",
        typeof q.avgMsg === "number",
      ),
    ],
  });

  const carpools = figureRow(pdf, {
    kicker: "Carpools",
    detail: `Current snapshot · ${STAFF_INCLUDED}`,
    items: [
      quickStat(
        "Carpools",
        "Total Groups",
        q.groupCount,
        "Groups that exist now",
      ),
      quickStat(
        "Share of drivers in a carpool",
        "PercentDriversInGroup",
        q.percentDriversInGroup,
        "Of drivers",
      ),
      quickStat(
        "Share of riders in a carpool",
        "PercentRidersInGroup",
        q.percentRidersInGroup,
        "Of riders",
      ),
      quickStat(
        "Riders per carpool",
        "AverageRidersPerGroup",
        q.averageRidersPerGroup,
        "Average",
        typeof q.averageRidersPerGroup === "number",
      ),
    ],
  });

  const requests = figure(pdf, {
    title: "Request status",
    subtitle: `Current snapshot · ${STAFF_INCLUDED} · Surviving records`,
    body: compactTable(pdf, {
      id: "request-status",
      head: ["Stage", "Count now", "Share of previous stage, today"],
      align: ["left", "right", "right"],
      widths: [1.4, 0.9, 1.7],
      rows: stages.map((stage, stageRow) => [
        { text: stage.label },
        counted(stage.count, {
          stem: "request_funnel",
          column: "Count (current state)",
          row: stageRow,
        }),
        {
          text: rateText(stage),
          trace: {
            stem: "request_funnel",
            column: "PercentOfPreviousStage",
            row: stageRow,
          },
        },
      ]),
    }),
    notes: [
      REQUEST_STATUS_NOTE,
      ...(stages.some((stage) => stage.exceedsPrevious)
        ? [REQUEST_STATUS_EXCEEDS_NOTE]
        : []),
    ],
  });

  flow.placeTogether(
    [
      sectionHeading(
        pdf,
        "Carpools and communication",
        "Conversations, carpools as they stand, and the requests behind them. All figures are a current snapshot, staff included.",
      ),
      conversations,
      carpools,
      ...([
        q.percentDriversInGroup,
        q.percentRidersInGroup,
        q.averageRidersPerGroup,
      ].includes(UNDEFINED_STAT)
        ? [
            notes(pdf, [
              `A figure shown as ${UNDEFINED_STAT} has nothing to take a share or an average of.`,
            ]),
          ]
        : []),
    ],
    { before: SPACE.xl, between: SPACE.lg },
  );
  flow.place(requests, { before: SPACE.xl });
};

// ---------------------------------------------------------------------------
// 6. Methodology
// ---------------------------------------------------------------------------

/** Known limitations, quoted from the definitions rather than restated. */
export const KNOWN_LIMITATIONS: readonly [string, string][] = [
  ["campaign_daily_series", "signups_on_day"],
  ["campaign_daily_series", "profiles_created_on_day"],
  ["campaign_daily_series", "requests_created_on_day"],
  ["campaign_daily_series", "messages_sent_on_day"],
  ["campaign_current_state", "last_seen_under_1_day"],
];

const methodology = ({ pdf, flow }: Context) => {
  flow.placeTogether(
    [
      sectionHeading(
        pdf,
        DETAILED_METHODOLOGY_TITLE,
        "How to read the labels above, the kinds of number, and how each can mislead.",
      ),
      compactTable(pdf, {
        id: "glossary",
        head: ["Label", "Meaning"],
        align: ["left", "left"],
        widths: [1, 3],
        rows: GLOSSARY.map(([label, meaning]) => [
          { text: label },
          { text: meaning },
        ]),
      }),
    ],
    { before: SPACE.xl },
  );

  drawTable(pdf, flow, {
    id: "kinds",
    title: "Kinds of number",
    head: [[{ text: "Kind" }, { text: "Meaning" }]],
    align: ["left", "left"],
    widths: [1, 3],
    valign: "top",
    rows: (Object.keys(METRIC_KINDS) as MetricKind[]).map((kind) => [
      { text: kindLabel(kind) },
      { text: meaningOf(kind) },
    ]),
  });

  flow.place(
    figure(pdf, {
      title: "Two sets of definitions",
      body: notes(pdf, [
        "Staff-excluded figures use the data package's shared definitions: staff (ADMIN and MANAGER accounts) are excluded, weeks start on Monday in America/New_York, and totals count from the beginning of the data. Staff-included figures use the dashboard's original, legacy definitions: every user with an email, staff among them. Two similar-looking counts can therefore differ, and each is correct for its own definition.",
        "The legacy growth series (line_chart in the CSV export: staff included, Sunday-start weeks, running totals that restart at the start of the window) is no longer on the dashboard and is not printed here. It remains in the CSV export, described in metric_definitions.csv.",
      ]),
    }),
    { before: SPACE.lg },
  );

  drawTable(pdf, flow, {
    id: "limitations",
    title: "Known limitations",
    head: [[{ text: "File" }, { text: "Column" }, { text: "Limitation" }]],
    align: ["left", "left", "left"],
    // The file and column names on one line each.
    widths: [92, 110, 302],
    valign: "top",
    rows: KNOWN_LIMITATIONS.map(([stem, column]) => [
      { text: `${stem}.csv` },
      { text: column },
      { text: definitionFor(stem, column).limitations },
    ]),
  });
};

// ---------------------------------------------------------------------------
// 7. Appendix: the data dictionary, landscape
// ---------------------------------------------------------------------------

/** The dictionary's columns: a header, and the definition field it prints. */
export const DICTIONARY_COLUMNS = [
  ["Column", "column"],
  ["Kind", "kind"],
  ["Date range", "affectedByDateRange"],
  ["Definition", "definition"],
  ["Source", "source"],
  ["Population", "population"],
  ["Limitations", "limitations"],
] as const satisfies readonly [string, keyof MetricDefinition][];

/** The fields a row prints as {@link AS_ABOVE} when the row above has the same. */
export const REPEATABLE: ReadonlySet<keyof MetricDefinition> = new Set([
  "source",
  "population",
  "limitations",
]);

const dictionaryCell = (
  entry: MetricDefinition,
  key: (typeof DICTIONARY_COLUMNS)[number][1],
  previous: MetricDefinition | undefined,
): string => {
  if (REPEATABLE.has(key) && previous && previous[key] === entry[key])
    return AS_ABOVE;
  switch (key) {
    case "kind":
      return kindLabel(entry.kind);
    case "affectedByDateRange":
      return entry.affectedByDateRange ? "Yes" : "No";
    default:
      return entry[key];
  }
};

const appendix = ({ pdf, flow }: Context) => {
  flow.place(
    sectionHeading(
      pdf,
      APPENDIX_TITLE,
      `Every column of every CSV file in the data package, by file, as metric_definitions.csv holds it. "Shared" definitions exclude staff and use Monday-start America/New_York weeks; "legacy" definitions are the dashboard's original ones and include staff. ${AS_ABOVE.slice(0, -1)}: the same as the row above, in the same file.`,
    ),
  );
  const files = [...new Set(METRIC_DEFINITIONS.map((entry) => entry.file))];
  const rows: TableCell[][] = [];
  const groupRows: number[] = [];
  for (const file of files) {
    const entries = METRIC_DEFINITIONS.filter((entry) => entry.file === file);
    groupRows.push(rows.length);
    rows.push([
      {
        text: `${file}.csv · ${entries[0].definitions} definitions`,
        colSpan: DICTIONARY_COLUMNS.length,
      },
    ]);
    entries.forEach((entry, index) =>
      rows.push(
        DICTIONARY_COLUMNS.map(([, key]) => ({
          text: dictionaryCell(entry, key, entries[index - 1]),
        })),
      ),
    );
  }
  drawTable(pdf, flow, {
    id: "dictionary",
    title: "Columns, by file",
    head: [DICTIONARY_COLUMNS.map(([text]) => ({ text }))],
    align: DICTIONARY_COLUMNS.map(() => "left" as const),
    // In points, summing to the landscape content width. Column and Source
    // fit the longest identifier on one line (conversations_with_messages,
    // carpool_search.days_working); the prose shares what is left.
    widths: [108, 64, 36, 135, 106, 110, 125],
    valign: "top",
    strongRows: groupRows,
    rows,
  });
};
