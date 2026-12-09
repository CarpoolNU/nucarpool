import { granularityFor, type Trace } from "../adminReportModel";
import {
  METRIC_DEFINITIONS,
  SERIES_COLUMNS,
  SERIES_METRIC_ORDER,
} from "../analyticsMetricDefinitions";
import type { AdminReportDataset } from "../types";
import {
  figure,
  figureRow,
  masthead,
  notes,
  observations,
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
  type Series,
} from "./charts";
import {
  createReportDocument,
  type ReportDocument,
  type ReportFonts,
  type ReportLogo,
} from "./document";
import { createFlow, row, stack } from "./flow";
import {
  bostonDateTime,
  dateLabel,
  integer,
  percent,
  rangeLabel,
  ratio,
} from "./format";
import { compactTable, drawTable, type TableCell } from "./table";
import { COLOUR, RAMP, SERIES, SPACE } from "./tokens";

/**
 * Design-validation sample pages (SCRUM-837, phase 1 of SCRUM-836).
 *
 * Six pages, built from a real export dataset with the phase 1 primitives,
 * so the visual direction can be approved before every report section is
 * written:
 *
 * 1. an executive overview, 2. growth and acquisition, 3. marketplace supply
 * and demand, 4. a dense data table, 5. a table long enough to run across
 * pages with its header repeated, 6. a landscape technical appendix.
 *
 * **These are not the Executive report.** Phase 3 (SCRUM-839) builds that,
 * and phase 2 (SCRUM-838) replaces the three inline observations below with
 * the tested rule set. Nothing in the app imports this module.
 *
 * Numbers come straight from the dataset, never recomputed with different
 * semantics; each printed count carries the trace to the CSV cell it equals,
 * as SCRUM-832's report does. Population labels are the reader-facing ones —
 * staff excluded or included, current snapshot, search enabled, live search,
 * surviving records, estimated — and the definition-set names appear only in
 * the appendix.
 */

export type SampleAssets = { fonts: ReportFonts; logo: ReportLogo };

const CURRENT = "campaign_current_state";
const DRIVERS: Series = {
  key: "drivers",
  label: "Drivers",
  colour: SERIES.primary,
};
const RIDERS: Series = {
  key: "riders",
  label: "Riders",
  colour: SERIES.secondary,
};

const current = (column: string): Trace => ({ stem: CURRENT, column, row: 0 });

const STAFF_EXCLUDED = "Staff excluded";
const STAFF_INCLUDED = "Staff included";

/**
 * The last day of the week whose signup dates the import overwrote, and the
 * month the carpool_search table was introduced: the two migration caveats
 * in `SERIES_COLUMNS`. A caveat is printed only for a range that reaches back
 * to its date, so a report about this month does not explain 2024.
 */
const SIGNUP_IMPORT_WEEK_END = "2024-10-27";
const PROFILE_TABLE_INTRODUCED = "2025-11-30";

const rangeReaches = (dataset: AdminReportDataset, date: string) =>
  dataset.campaign.metadata.startDate <= date;

/** The most city rows the summary chart draws; the table has every one. */
const CITY_CHART_ROWS = 12;

const NOTHING_IN_PERIOD = "Nothing was recorded in this period.";
const NOTHING_NOW =
  "No one is in this population at the moment of the snapshot.";

const allZero = (values: readonly (number | null)[]) =>
  values.every((value) => !value);

/** The six pages for one dataset, as a finished PDF and its draw log. */
export const buildSamplePages = (
  dataset: AdminReportDataset,
  assets: SampleAssets,
) => {
  const { campaign, legacyStats, collectedAt } = dataset;
  const { metadata } = campaign;
  const period = rangeLabel(metadata.startDate, metadata.endDate);
  const generated = bostonDateTime(collectedAt);
  const granularity = granularityFor(dataset);

  const pdf = createReportDocument({
    ...assets,
    title: "NUCarpool Analytics Report — design samples",
    subject: `${period}, generated ${generated}`,
  });
  const flow = createFlow(pdf);

  overviewPage(pdf, flow, dataset, { period, generated, granularity });
  flow.newPage("portrait");
  growthPage(pdf, flow, dataset, granularity);
  flow.newPage("portrait");
  marketplacePage(pdf, flow, dataset);
  flow.newPage("portrait");
  growthTablePage(pdf, flow, dataset, granularity);
  flow.newPage("portrait");
  cityTablePage(pdf, flow, legacyStats.supplyByCity);
  flow.newPage("landscape");
  appendixPage(pdf, flow);

  const pageCount = pdf.finish({
    headerLeft: "NUCarpool Analytics Report",
    headerRight: `Selected reporting period: ${period}`,
    footerLeft: `Generated ${generated} · Aggregate figures only · Design samples (SCRUM-837)`,
  });
  return { doc: pdf.doc, log: pdf.log, pageCount, pdf };
};

type Flow = ReturnType<typeof createFlow>;

// ---------------------------------------------------------------------------
// 1. Executive overview
// ---------------------------------------------------------------------------

const seriesTotal = (
  dataset: AdminReportDataset,
  metric: (typeof SERIES_METRIC_ORDER)[number],
) =>
  dataset.campaign.series.daily.reduce(
    (sum, day) => sum + day.counts[metric],
    0,
  );

const periodTrace = (metric: (typeof SERIES_METRIC_ORDER)[number]): Trace => ({
  stem: "campaign_daily_series",
  column: `${SERIES_COLUMNS[metric].column}_on_day`,
  row: "sum",
});

/** Periods of the growth series at the report's granularity. */
const periods = (
  dataset: AdminReportDataset,
  granularity: "daily" | "weekly",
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

const seriesStem = (granularity: "daily" | "weekly") =>
  granularity === "daily" ? "campaign_daily_series" : "campaign_weekly_series";
const periodSuffix = (granularity: "daily" | "weekly") =>
  granularity === "daily" ? "on_day" : "in_week";

/**
 * Placeholder observations for the sample page only; phase 2 replaces these
 * with the tested, suppressible rule set. Each is skipped when its
 * denominator is zero, and each names its population.
 */
const sampleObservations = (dataset: AdminReportDataset): string[] => {
  const { current: now } = dataset.campaign;
  const out: string[] = [];
  const onboarded = percent(now.onboardedUsers, now.countedUsers);
  if (onboarded) {
    out.push(
      `${integer(now.onboardedUsers)} of ${integer(now.countedUsers)} counted users have completed onboarding, ${onboarded}.`,
    );
  }
  const perDriver = ratio(now.liveSearch.RIDER, now.liveSearch.DRIVER);
  if (perDriver) {
    out.push(
      `${integer(now.liveSearch.RIDER)} riders and ${integer(now.liveSearch.DRIVER)} drivers have a live search, about ${perDriver} riders per driver.`,
    );
  } else if (now.liveSearch.RIDER > 0) {
    out.push(
      `${integer(now.liveSearch.RIDER)} riders have a live search and no driver does.`,
    );
  }
  const stranded = dataset.legacyStats.supplyByCity
    .filter((city) => city.kind === "city" && city.stranded)
    .sort((a, b) => b.riders - a.riders)[0];
  if (stranded) {
    out.push(
      `${stranded.city} has ${integer(stranded.riders)} riders with a live search and no driver (staff included).`,
    );
  }
  return out;
};

const overviewPage = (
  pdf: ReportDocument,
  flow: Flow,
  dataset: AdminReportDataset,
  {
    period,
    generated,
    granularity,
  }: { period: string; generated: string; granularity: "daily" | "weekly" },
) => {
  const { campaign } = dataset;
  const now = campaign.current;
  const { metadata } = campaign;

  flow.place(
    masthead(pdf, {
      title: "NUCarpool Analytics Report",
      period: `Selected reporting period: ${period}`,
      generated: `Generated ${generated}`,
      scope: `Counted users exclude ${integer(metadata.staffExcludedCount)} staff accounts · Definitions version ${metadata.definitionsVersion}`,
    }),
  );

  flow.place(
    figureRow(pdf, {
      kicker: "Selected reporting period",
      detail: `${period} · ${STAFF_EXCLUDED}`,
      items: [
        {
          label: "New signups",
          value: integer(seriesTotal(dataset, "signups")),
          trace: periodTrace("signups"),
          qualifier: "Accounts created",
        },
        {
          label: "Profiles created",
          value: integer(seriesTotal(dataset, "profilesCreated")),
          trace: periodTrace("profilesCreated"),
          qualifier: "Carpool profiles first saved",
        },
        {
          label: "Requests sent",
          value: integer(seriesTotal(dataset, "requestsCreated")),
          trace: periodTrace("requestsCreated"),
          qualifier: "Surviving records",
        },
        {
          label: "Carpools formed",
          value: integer(seriesTotal(dataset, "mixedRoleGroupsCreated")),
          trace: periodTrace("mixedRoleGroupsCreated"),
          qualifier: "Surviving records",
        },
      ],
    }),
    { before: SPACE.lg },
  );

  const onboarded = percent(now.onboardedUsers, now.countedUsers);
  flow.place(
    figureRow(pdf, {
      kicker: "Current snapshot",
      detail: `As of ${generated} · Not affected by the selected period · ${STAFF_EXCLUDED}`,
      items: [
        {
          label: "Counted users",
          value: integer(now.countedUsers),
          trace: current("counted_users"),
          qualifier: "All time",
        },
        {
          label: "Onboarding completed",
          value: onboarded ?? "—",
          qualifier: `${integer(now.onboardedUsers)} of ${integer(now.countedUsers)} counted users`,
        },
        {
          label: "Drivers, live search",
          value: integer(now.liveSearch.DRIVER),
          trace: current("live_search_driver"),
          qualifier: "Search on, co-op live today",
        },
        {
          label: "Riders, live search",
          value: integer(now.liveSearch.RIDER),
          trace: current("live_search_rider"),
          qualifier: "Search on, co-op live today",
        },
        {
          label: "In a carpool",
          value: integer(now.inCarpool.DRIVER + now.inCarpool.RIDER),
          qualifier: `${integer(now.inCarpool.DRIVER)} drivers, ${integer(now.inCarpool.RIDER)} riders`,
        },
      ],
    }),
    { before: SPACE.lg },
  );

  const points = periods(dataset, granularity);
  const stem = seriesStem(granularity);
  const growth = figure(pdf, {
    title: "Accounts created, running total",
    subtitle: `All counted accounts created up to the end of each ${granularity === "daily" ? "day" : "week"} · ${STAFF_EXCLUDED}`,
    body: orEmpty(
      pdf,
      lineChart(pdf, {
        id: "overview-users",
        height: 112,
        axis: { kind: "dates", dates: points.map((p) => p.date), granularity },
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
    notes: points.some((p) => !p.complete)
      ? ["Shaded: a period still in progress."]
      : [],
  });

  const supply = figure(pdf, {
    title: "Drivers and riders now",
    subtitle: `Current snapshot · ${STAFF_EXCLUDED}`,
    legend: legend(pdf, [DRIVERS, RIDERS], { chart: "overview-supply" }),
    body: orEmpty(
      pdf,
      groupedBars(pdf, {
        id: "overview-supply",
        series: [DRIVERS, RIDERS],
        labelWidth: 62,
        rows: [
          {
            label: "Search enabled",
            values: [now.searchOn.DRIVER, now.searchOn.RIDER],
            traces: [current("search_on_driver"), current("search_on_rider")],
          },
          {
            label: "Live search",
            values: [now.liveSearch.DRIVER, now.liveSearch.RIDER],
            traces: [
              current("live_search_driver"),
              current("live_search_rider"),
            ],
          },
          {
            label: "In a carpool",
            values: [now.inCarpool.DRIVER, now.inCarpool.RIDER],
            traces: [current("in_carpool_driver"), current("in_carpool_rider")],
          },
        ],
      }),
      allZero([now.searchOn.DRIVER, now.searchOn.RIDER]),
      NOTHING_NOW,
    ),
    notes: [
      "Search enabled: the user's search is switched on. Live search: switched on and the co-op dates include today. Each row is a subset of the one above.",
    ],
  });

  flow.place(row([growth, supply], [1.15, 1]), { before: SPACE.xl });

  const seen = now.lastSeen;
  const lastSeen = figure(pdf, {
    title: "When counted users were last seen",
    subtitle: `Estimated from session expiry · Current snapshot · ${STAFF_EXCLUDED}`,
    body: orEmpty(
      pdf,
      proportionBar(pdf, {
        id: "overview-last-seen",
        parts: [
          {
            key: "under1Day",
            label: "Under 1 day",
            value: seen.under1Day,
            colour: RAMP[0],
            trace: current("last_seen_under_1_day"),
          },
          {
            key: "days1To7",
            label: "1–7 days",
            value: seen.days1To7,
            colour: RAMP[1],
            trace: current("last_seen_1_to_7_days"),
          },
          {
            key: "days7To14",
            label: "7–14 days",
            value: seen.days7To14,
            colour: RAMP[2],
            trace: current("last_seen_7_to_14_days"),
          },
          {
            key: "days14To30",
            label: "14–30 days",
            value: seen.days14To30,
            colour: RAMP[3],
            trace: current("last_seen_14_to_30_days"),
          },
          {
            key: "lapsed",
            label: "30 days or more",
            value: seen.lapsed,
            colour: RAMP[4],
            trace: current("last_seen_lapsed"),
          },
          ...(seen.beyondMaxAge > 0
            ? [
                {
                  key: "beyondMaxAge",
                  label: "Unclassified",
                  value: seen.beyondMaxAge,
                  colour: COLOUR.accent,
                  trace: current("last_seen_beyond_max_age"),
                },
              ]
            : []),
          {
            key: "noSession",
            label: "No session",
            value: seen.noSession,
            colour: RAMP[5],
            trace: current("last_seen_no_session"),
          },
        ],
        sharesInside: true,
      }),
      now.countedUsers === 0,
      NOTHING_NOW,
    ),
    notes: [
      'Accurate to about a day. "No session" includes users who signed out, so it is not the same as never having signed in.',
    ],
  });
  const conversations = now.conversations;
  const talk = figure(pdf, {
    title: "Conversations with messages",
    subtitle: `Surviving records · Current snapshot · ${STAFF_EXCLUDED}`,
    body: orEmpty(
      pdf,
      proportionBar(pdf, {
        id: "overview-conversations",
        parts: [
          {
            key: "twoWay",
            label: "Two-way",
            value: conversations.twoWay,
            colour: SERIES.primary,
            trace: current("conversations_two_way"),
          },
          {
            key: "oneWay",
            label: "One-way",
            value: Math.max(
              0,
              conversations.withMessages - conversations.twoWay,
            ),
            colour: SERIES.secondary,
          },
        ],
        sharesInside: true,
      }),
      conversations.withMessages === 0,
      "No conversation has a message yet.",
    ),
    notes: [
      `${integer(conversations.withMessages)} conversations have at least one message. Two-way: messages from both people.`,
    ],
  });
  flow.place(row([lastSeen, talk], [1.15, 1]), { before: SPACE.xl });

  const statements = sampleObservations(dataset);
  if (statements.length)
    flow.place(observations(pdf, statements), { before: SPACE.xl });

  flow.place(
    notes(pdf, [
      "Selected-period figures count records created during the period, by America/New_York date. Requests and carpools count surviving records only: a declined request or a dissolved carpool is removed, so a past period can read lower in a later report.",
      "Current-snapshot figures describe the platform when this report was generated and cannot be reconstructed for an earlier date.",
    ]),
    { before: SPACE.lg },
  );
};

// ---------------------------------------------------------------------------
// 2. Growth and acquisition
// ---------------------------------------------------------------------------

const PERIOD_LEGEND = [
  { label: "Complete period", colour: SERIES.primary },
  { label: "Period in progress", colour: SERIES.primary, hollow: true },
];

const growthPage = (
  pdf: ReportDocument,
  flow: Flow,
  dataset: AdminReportDataset,
  granularity: "daily" | "weekly",
) => {
  const points = periods(dataset, granularity);
  const stem = seriesStem(granularity);
  const suffix = periodSuffix(granularity);
  const unit = granularity === "daily" ? "day" : "week";
  const range = rangeLabel(
    dataset.campaign.metadata.startDate,
    dataset.campaign.metadata.endDate,
  );

  flow.place(
    sectionHeading(
      pdf,
      "Growth and acquisition",
      `What was created in the selected reporting period, ${range}, per America/New_York ${unit}${granularity === "weekly" ? " starting Monday" : ""}. ${STAFF_EXCLUDED}.`,
    ),
  );

  flow.place(
    figure(pdf, {
      title: "Accounts created, running total",
      subtitle: `All counted accounts created up to the end of each ${unit}, not only those in the period`,
      body: orEmpty(
        pdf,
        lineChart(pdf, {
          id: "growth-users",
          height: 120,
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
      notes: rangeReaches(dataset, SIGNUP_IMPORT_WEEK_END)
        ? [SERIES_COLUMNS.signups.limitations]
        : [],
    }),
    { before: SPACE.lg },
  );

  // One small chart per metric, each on its own scale: low-volume carpools
  // are never drawn against thousands of messages.
  const panels = SERIES_METRIC_ORDER.map((metric) => {
    const meaning = SERIES_COLUMNS[metric];
    const total = points.reduce((sum, p) => sum + p.counts[metric], 0);
    const surviving = meaning.kind === "surviving_record_count";
    return figure(pdf, {
      title: `${meaning.chartLabel}`,
      subtitle: `${integer(total)} in the period${surviving ? " · Surviving records" : ""}`,
      body: orEmpty(
        pdf,
        columnChart(pdf, {
          id: `growth-${metric}`,
          height: 74,
          series: [
            { key: metric, label: meaning.chartLabel, colour: SERIES.primary },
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
        total === 0,
        NOTHING_IN_PERIOD,
      ),
    });
  });
  const anyPartial = points.some((p) => !p.complete);
  const explainer = stack([
    notes(pdf, [
      `Each chart has its own scale; compare shapes, not heights, across charts.`,
      anyPartial
        ? `Hollow ${unit === "day" ? "days" : "weeks"} are still in progress${granularity === "weekly" ? " or cut by the period's edges" : ""}: their counts are lower than a full ${unit}'s and still growing.`
        : `Every ${unit} shown is complete.`,
      "Surviving records: requests, carpools and messages that still exist. Declined requests, dissolved carpools and deleted conversations are not counted.",
      ...(rangeReaches(dataset, PROFILE_TABLE_INTRODUCED)
        ? [SERIES_COLUMNS.profilesCreated.limitations.split(".")[0] + "."]
        : []),
    ]),
  ]);

  flow.placeTogether(
    [
      figure(pdf, {
        title: `New activity per ${unit}`,
        subtitle: `Selected reporting period · ${STAFF_EXCLUDED}`,
        legend: legend(pdf, PERIOD_LEGEND, { chart: "growth-legend" }),
        body: grid([...panels, explainer], 3, { rowGap: SPACE.lg }),
      }),
    ],
    { before: SPACE.xl },
  );
};

// ---------------------------------------------------------------------------
// 3. Marketplace supply and demand
// ---------------------------------------------------------------------------

const marketplacePage = (
  pdf: ReportDocument,
  flow: Flow,
  dataset: AdminReportDataset,
) => {
  const now = dataset.campaign.current;
  const { daysByWeekday, supplyByCity } = dataset.legacyStats;

  flow.place(
    sectionHeading(
      pdf,
      "Marketplace supply and demand",
      "Drivers are the constraint: each one can carry a few riders, so the ratio of riders to drivers decides how many riders can be matched. All figures are a current snapshot.",
    ),
  );

  const perDriver = ratio(now.liveSearch.RIDER, now.liveSearch.DRIVER);
  flow.place(
    figureRow(pdf, {
      kicker: "Live search",
      detail: `Current snapshot · ${STAFF_EXCLUDED}`,
      items: [
        {
          label: "Drivers",
          value: integer(now.liveSearch.DRIVER),
          trace: current("live_search_driver"),
        },
        {
          label: "Riders",
          value: integer(now.liveSearch.RIDER),
          trace: current("live_search_rider"),
        },
        {
          label: "Riders per driver",
          value: perDriver ?? "—",
          qualifier: perDriver ? undefined : "No driver has a live search",
        },
      ],
    }),
    { before: SPACE.lg },
  );

  const days = daysByWeekday.days;
  const weekdayChart = figure(pdf, {
    title: "Availability by weekday",
    subtitle: `Search enabled · any co-op dates · ${STAFF_INCLUDED}`,
    legend: legend(pdf, [DRIVERS, RIDERS], { chart: "weekday" }),
    body: orEmpty(
      pdf,
      columnChart(pdf, {
        id: "weekday",
        height: 104,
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
      `A different population from the live-search figures above: anyone whose search is switched on, whatever their co-op dates, staff included. Someone available on several days is counted on each. ${integer(daysByWeekday.unspecified.drivers)} drivers and ${integer(daysByWeekday.unspecified.riders)} riders chose no day.`,
    ],
  });

  const weekdayTable = compactTable(pdf, {
    id: "weekday-table",
    head: ["Day", "Drivers", "Riders", "Riders per driver"],
    align: ["left", "right", "right", "right"],
    widths: [1.25, 0.85, 0.85, 1.5],
    flaggedRows: days.flatMap((day, index) => (day.stranded ? [index] : [])),
    rows: [
      ...days.map((day, rowIndex) => [
        { text: day.day },
        {
          text: integer(day.drivers),
          trace: {
            stem: "days_by_weekday",
            column: "Drivers",
            row: rowIndex,
          } as Trace,
        },
        {
          text: integer(day.riders),
          trace: {
            stem: "days_by_weekday",
            column: "Riders",
            row: rowIndex,
          } as Trace,
        },
        {
          text:
            ratio(day.riders, day.drivers) ??
            (day.riders > 0 ? "No driver" : "—"),
        },
      ]),
      [
        { text: "No day chosen" },
        {
          text: integer(daysByWeekday.unspecified.drivers),
          trace: {
            stem: "days_by_weekday",
            column: "Drivers",
            row: days.length,
          } as Trace,
        },
        {
          text: integer(daysByWeekday.unspecified.riders),
          trace: {
            stem: "days_by_weekday",
            column: "Riders",
            row: days.length,
          } as Trace,
        },
        { text: "" },
      ],
    ],
  });
  const weekday = stack([weekdayChart, weekdayTable], SPACE.md);

  // The chart keeps the largest cities, then Unknown and Other as the
  // aggregation produced them; the table on the next page has every row.
  const named = supplyByCity
    .map((city, index) => ({ city, index }))
    .filter(({ city }) => city.kind === "city");
  const shown = [
    ...named.slice(0, CITY_CHART_ROWS),
    ...supplyByCity
      .map((city, index) => ({ city, index }))
      .filter(({ city }) => city.kind !== "city"),
  ];
  const cut = named.length - Math.min(named.length, CITY_CHART_ROWS);
  const cities = figure(pdf, {
    title: "Drivers and riders by home city",
    subtitle: `Live search · ${STAFF_INCLUDED} · Ordered by riders${cut > 0 ? ` · Largest ${CITY_CHART_ROWS} of ${named.length} cities` : ""}`,
    legend: legend(pdf, [DRIVERS, RIDERS], { chart: "city" }),
    body: orEmpty(
      pdf,
      groupedBars(pdf, {
        id: "city",
        series: [DRIVERS, RIDERS],
        labelWidth: 70,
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
      ...(cut > 0
        ? [
            `${cut} smaller cities are not drawn; every city is in the table that follows.`,
          ]
        : []),
      "City is the free-text city of each home address, trimmed and lower-cased, not a geocoded area. Cities beyond the largest are combined in Other; addresses with no city are Unknown.",
      `Includes staff, so totals can exceed the live-search figures above by the number of staff with a live search.`,
    ],
  });

  flow.place(row([weekday, cities], [1, 1.1]), { before: SPACE.xl });
};

// ---------------------------------------------------------------------------
// 4. A dense table: growth by period
// ---------------------------------------------------------------------------

const growthTablePage = (
  pdf: ReportDocument,
  flow: Flow,
  dataset: AdminReportDataset,
  granularity: "daily" | "weekly",
) => {
  const points = periods(dataset, granularity);
  const stem = seriesStem(granularity);
  const suffix = periodSuffix(granularity);
  const unit = granularity === "daily" ? "Day" : "Week of";

  flow.place(
    sectionHeading(
      pdf,
      "Growth by period",
      `Every ${granularity === "daily" ? "day" : "week"} of the selected reporting period: what was created in it, and the running total since the beginning of the data. ${STAFF_EXCLUDED}. † marks a period still in progress.`,
    ),
  );

  drawTable(pdf, flow, {
    id: "growth-table",
    title: "New and cumulative, by period",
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
        { text: unit },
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
          {
            text: integer(p.counts[metric]),
            trace: { stem, column: `${column}_${suffix}`, row: p.row } as Trace,
          },
          {
            text: integer(p.cumulative[metric]),
            trace: {
              stem,
              column: `${column}_cumulative`,
              row: p.row,
            } as Trace,
          },
        ];
      }),
    ]),
  });
};

// ---------------------------------------------------------------------------
// 5. A table across pages: supply by city
// ---------------------------------------------------------------------------

const cityTablePage = (
  pdf: ReportDocument,
  flow: Flow,
  rows: AdminReportDataset["legacyStats"]["supplyByCity"],
) => {
  flow.place(
    sectionHeading(
      pdf,
      "Supply and demand by city",
      `Every city with a live search, ordered by riders. Live search · ${STAFF_INCLUDED} · Current snapshot.`,
    ),
  );
  drawTable(pdf, flow, {
    id: "city-table",
    title: "Drivers, riders and open seats by home city",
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
    widths: [2.6, 1, 1, 1, 1.2, 1],
    rows: rows.map((city, rowIndex) => [
      { text: city.city },
      {
        text: integer(city.drivers),
        trace: { stem: "supply_by_city", column: "Drivers", row: rowIndex },
      },
      {
        text: integer(city.riders),
        trace: { stem: "supply_by_city", column: "Riders", row: rowIndex },
      },
      {
        text: integer(city.openSeats),
        trace: { stem: "supply_by_city", column: "Open Seats", row: rowIndex },
      },
      {
        text:
          city.ridersPerDriver === null ? "—" : String(city.ridersPerDriver),
        trace: {
          stem: "supply_by_city",
          column: "Riders Per Driver",
          row: rowIndex,
        },
      },
      { text: city.stranded ? "Yes" : "" },
    ]),
  });
  if (rows.length === 0) {
    flow.place(
      notes(pdf, [
        "No driver or rider has a live search, so there is no city to show.",
      ]),
    );
  }
};

// ---------------------------------------------------------------------------
// 6. A landscape technical appendix: the data dictionary
// ---------------------------------------------------------------------------

const appendixPage = (pdf: ReportDocument, flow: Flow) => {
  flow.place(
    sectionHeading(
      pdf,
      "Appendix: data dictionary",
      'Every column of every CSV file in the data package. "Shared" definitions exclude staff and use Monday-start America/New_York weeks; "legacy" definitions are the dashboard\'s original ones and include staff.',
    ),
  );
  const files = [
    ...new Set(METRIC_DEFINITIONS.map((definition) => definition.file)),
  ];
  const rows: TableCell[][] = [];
  const groupRows: number[] = [];
  for (const file of files) {
    groupRows.push(rows.length);
    rows.push([{ text: `${file}.csv`, colSpan: 6 }]);
    for (const definition of METRIC_DEFINITIONS.filter(
      (entry) => entry.file === file,
    )) {
      rows.push([
        { text: definition.column },
        { text: definition.kind.replace(/_/g, " ") },
        { text: definition.definitions },
        { text: definition.definition },
        { text: definition.population },
        { text: definition.limitations },
      ]);
    }
  }
  drawTable(pdf, flow, {
    id: "dictionary",
    title: "Columns, by file",
    head: [
      [
        { text: "Column" },
        { text: "Kind" },
        { text: "Set" },
        { text: "Definition" },
        { text: "Population" },
        { text: "Limitations" },
      ],
    ],
    align: ["left", "left", "left", "left", "left", "left"],
    widths: [1.9, 1.05, 0.5, 2.8, 2.3, 2.9],
    valign: "top",
    strongRows: groupRows,
    rows,
  });
};

/** Every value the samples print with a trace: the PDF-equals-CSV check's input. */
export const tracedRecords = (
  log: ReturnType<typeof buildSamplePages>["log"],
) =>
  log.filter(
    (entry) =>
      entry.trace &&
      (entry.kind === "cell" ||
        entry.role === "figure-value" ||
        entry.role === "value-label"),
  );
