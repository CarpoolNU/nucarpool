import type { Trace } from "./trace";
import {
  SERIES_COLUMNS,
  SERIES_METRIC_ORDER,
} from "../analyticsMetricDefinitions";
import { quickStatsFigures } from "../adminExportFiles";
import type { AdminReportDataset } from "../types";
import {
  figure,
  figureRow,
  type HeadlineFigure,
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
} from "./charts";
import { type DerivedFigure, derivedFigures } from "./derived";
import {
  createReportDocument,
  type ReportDocument,
  type ReportFonts,
  type ReportLogo,
} from "./document";
import { createFlow, type Flow, row, stack } from "./flow";
import { bostonDateTime, integer, rangeLabel } from "./format";
import { buildObservations } from "./observations";
import {
  allZero,
  currentTrace,
  DRIVERS,
  granularityFor,
  type Granularity,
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
import { compactTable } from "./table";
import { COLOUR, RAMP, SERIES, SPACE } from "./tokens";

/**
 * The Executive analytics report (SCRUM-839, phase 3 of SCRUM-836): a short
 * PDF whose first page stands alone as a summary, followed by growth,
 * engagement, marketplace, geography, carpools and communication, and a
 * concise methodology.
 *
 * Built on the phase 1 primitives (`blocks`, `charts`, `flow`, `table`) and
 * the phase 2 observations and derived figures, from the same single
 * `getReportDataset` read as every CSV in the export. The Detailed analytics
 * report (SCRUM-832's PDF) is unchanged beside it.
 *
 * **Every printed number traces to a CSV cell.** A count carries the cell it
 * equals; a share or a ratio carries the cells it is computed from
 * (a `derivation` in the draw log); an observation's numbers are its traced
 * quotes. Prose, notes and qualifiers carry no number that depends on the
 * data, which `executive.test.ts` checks by building the report from two
 * datasets and comparing every untraced digit.
 *
 * **Populations are never mixed in one figure or one row.** Each row of
 * headline figures has one kicker naming its timeframe and staff scope; the
 * staff-included figures (weekday availability, cities, carpools, request
 * stages, accounts by status) are labelled so wherever they appear. The two
 * dashboard weekday charts count the same population, so this report draws
 * one. Request statistics are separate stage counts with no rate between
 * them: a request is erased when a pair parts, and a rider can be in a
 * carpool with no accepted request behind them, so no stage is a share of
 * the one before. The definition-set names ("shared", "legacy") appear only
 * in the methodology.
 */

export type ExecutiveAssets = { fonts: ReportFonts; logo: ReportLogo };

export const EXECUTIVE_REPORT_TITLE = "NUCarpool Executive Report";

/** The section that holds the definition-set names; nothing before it may. */
export const METHODOLOGY_TITLE = "Methodology";

/** The most city rows the chart draws; every city is in the CSV. */
const CITY_CHART_ROWS = 12;

const NOTHING_IN_PERIOD = "Nothing was recorded in this period.";
const NOTHING_NOW =
  "No one is in this population at the moment of the snapshot.";

/** The report for one dataset, as a finished PDF and its draw log. */
export const buildExecutiveReport = (
  dataset: AdminReportDataset,
  assets: ExecutiveAssets,
) => {
  const { campaign, collectedAt } = dataset;
  const { metadata } = campaign;
  const period = rangeLabel(metadata.startDate, metadata.endDate);
  const generated = bostonDateTime(collectedAt);
  const granularity = granularityFor(dataset);
  const derived = derivedFigures(dataset);

  const pdf = createReportDocument({
    ...assets,
    title: EXECUTIVE_REPORT_TITLE,
    subject: `${period}, generated ${generated}`,
  });
  const flow = createFlow(pdf);
  const context: Context = {
    pdf,
    flow,
    dataset,
    derived,
    period,
    generated,
    granularity,
  };

  summary(context);
  // The summary is the first page and nothing else: it can be printed,
  // forwarded or read alone.
  flow.newPage("portrait");
  growth(context);
  engagement(context);
  marketplaceAndGeography(context);
  carpoolsAndCommunication(context);
  methodology(context);

  const pageCount = pdf.finish({
    headerLeft: EXECUTIVE_REPORT_TITLE,
    headerRight: `Selected reporting period: ${period}`,
    footerLeft: `Generated ${generated} · Aggregate figures only`,
  });
  return { doc: pdf.doc, log: pdf.log, pageCount, pdf };
};

type Context = {
  pdf: ReportDocument;
  flow: Flow;
  dataset: AdminReportDataset;
  derived: ReturnType<typeof derivedFigures>;
  period: string;
  generated: string;
  granularity: Granularity;
};

// ---------------------------------------------------------------------------
// Derived figures as headline figures
// ---------------------------------------------------------------------------

/**
 * A derived figure as a headline figure: its text and the cells it was
 * computed from, or a dash and a reader-facing reason when `derived.ts`
 * suppressed it. The reason never quotes a number.
 */
const derivedItem = (
  label: string,
  figure: DerivedFigure,
  {
    qualifier,
    nothingToDivide,
    inconsistent = "Not shown: the counts it is computed from do not agree",
  }: { qualifier: string; nothingToDivide: string; inconsistent?: string },
): HeadlineFigure => {
  if (figure.text === null) {
    const why =
      figure.suppressed === "zero-denominator"
        ? nothingToDivide
        : figure.suppressed === "inconsistent-data"
          ? inconsistent
          : figure.suppressed === "mixed-population"
            ? "Not shown: its two counts cover different people"
            : "Not shown: a count it needs is missing";
    return { label, value: "—", qualifier: why };
  }
  return {
    label,
    value: figure.text,
    qualifier,
    derivation: {
      kind: figure.kind,
      numerator: figure.numerator.traces,
      denominator: figure.denominator.traces,
    },
  };
};

const countItem = (
  label: string,
  value: number,
  trace: Trace,
  qualifier?: string,
): HeadlineFigure => ({ label, value: integer(value), trace, qualifier });

// ---------------------------------------------------------------------------
// 1. Summary: the first page, which must stand alone
// ---------------------------------------------------------------------------

const PERIOD_QUALIFIERS: Record<(typeof SERIES_METRIC_ORDER)[number], string> =
  {
    signups: "Accounts created",
    profilesCreated: "Carpool profiles first saved",
    requestsCreated: "Surviving records",
    mixedRoleGroupsCreated: "Surviving records",
    messagesSent: "Surviving records",
  };

const PERIOD_LABELS: Record<(typeof SERIES_METRIC_ORDER)[number], string> = {
  signups: "New signups",
  profilesCreated: "Profiles created",
  requestsCreated: "Requests sent",
  mixedRoleGroupsCreated: "Carpools formed",
  messagesSent: "Messages sent",
};

const summary = ({
  pdf,
  flow,
  dataset,
  derived,
  period,
  generated,
  granularity,
}: Context) => {
  const now = dataset.campaign.current;

  flow.place(
    masthead(pdf, {
      title: EXECUTIVE_REPORT_TITLE,
      period: `Selected reporting period: ${period}`,
      generated: `Generated ${generated}`,
      scope:
        "Aggregate figures only · Staff accounts are excluded unless a figure says staff included",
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
        derivedItem("Onboarding completed", derived.onboardingShare, {
          qualifier: "Of counted users",
          nothingToDivide: "No counted users yet",
        }),
        countItem(
          "Drivers, live search",
          now.liveSearch.DRIVER,
          currentTrace("live_search_driver"),
          "Search on, co-op live today",
        ),
        countItem(
          "Riders, live search",
          now.liveSearch.RIDER,
          currentTrace("live_search_rider"),
          "Search on, co-op live today",
        ),
        derivedItem("Riders per live driver", derived.ridersPerLiveDriver, {
          qualifier: "Live search",
          nothingToDivide: "No driver has a live search",
        }),
      ],
    }),
    { before: SPACE.lg },
  );

  const points = periods(dataset, granularity);
  const stem = seriesStem(granularity);
  const growthChart = figure(pdf, {
    title: "Accounts created, running total",
    subtitle: `All counted accounts created up to the end of each ${granularity === "daily" ? "day" : "week"} · ${STAFF_EXCLUDED}`,
    body: orEmpty(
      pdf,
      lineChart(pdf, {
        id: "summary-users",
        height: 104,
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
    // A single period is not shaded (its hollow end marker says enough), and
    // an empty chart has nothing to shade.
    notes:
      points.length > 1 &&
      points.some((p) => !p.complete) &&
      !allZero(points.map((p) => p.cumulative.signups))
        ? ["Shaded: a period still in progress."]
        : [],
  });

  const supply = figure(pdf, {
    title: "Drivers and riders now",
    subtitle: `Current snapshot · ${STAFF_EXCLUDED}`,
    legend: allZero([now.searchOn.DRIVER, now.searchOn.RIDER])
      ? undefined
      : legend(pdf, [DRIVERS, RIDERS], { chart: "summary-supply" }),
    body: orEmpty(
      pdf,
      groupedBars(pdf, {
        id: "summary-supply",
        series: [DRIVERS, RIDERS],
        labelWidth: 62,
        rows: [
          {
            label: "Search enabled",
            values: [now.searchOn.DRIVER, now.searchOn.RIDER],
            traces: [
              currentTrace("search_on_driver"),
              currentTrace("search_on_rider"),
            ],
          },
          {
            label: "Live search",
            values: [now.liveSearch.DRIVER, now.liveSearch.RIDER],
            traces: [
              currentTrace("live_search_driver"),
              currentTrace("live_search_rider"),
            ],
          },
          {
            label: "In a carpool",
            values: [now.inCarpool.DRIVER, now.inCarpool.RIDER],
            traces: [
              currentTrace("in_carpool_driver"),
              currentTrace("in_carpool_rider"),
            ],
          },
        ],
      }),
      allZero([now.searchOn.DRIVER, now.searchOn.RIDER]),
      NOTHING_NOW,
    ),
    notes: [
      "Search enabled: search switched on. Live search: switched on and the co-op dates include today. Each row is a subset of the one above.",
    ],
  });

  flow.place(row([growthChart, supply], [1.15, 1]), { before: SPACE.xl });

  const statements = buildObservations(dataset).map((entry) => entry.text);
  if (statements.length)
    flow.place(observations(pdf, statements), { before: SPACE.xl });

  flow.place(
    notes(pdf, [
      "Selected-period figures count what was created during the chosen dates (America/New_York). Current-snapshot figures describe the platform when this report was generated and are not affected by the dates. Methodology, last page.",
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

const growth = ({ pdf, flow, dataset, period, granularity }: Context) => {
  const points = periods(dataset, granularity);
  const stem = seriesStem(granularity);
  const suffix = periodSuffix(granularity);
  const unit = granularity === "daily" ? "day" : "week";

  // One period has no shape to chart: its totals are the summary's first
  // row, and a column per metric would only repeat them.
  if (points.length < 2) {
    flow.place(
      sectionHeading(
        pdf,
        "Growth and acquisition",
        `The selected reporting period, ${period}, is a single ${unit}, so there is no trend to chart. Its totals are the first row of the summary.`,
      ),
    );
    return;
  }

  // One small chart per metric, each on its own scale: low-volume carpools
  // are never drawn against thousands of messages.
  const panels = SERIES_METRIC_ORDER.map((metric) => {
    const meaning = SERIES_COLUMNS[metric];
    const empty = points.every((p) => p.counts[metric] === 0);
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
        empty,
        NOTHING_IN_PERIOD,
      ),
    });
  });
  const anyPartial = points.some((p) => !p.complete);
  const explainer = stack([
    notes(pdf, [
      "Each chart has its own scale; compare shapes, not heights, across charts. The labelled column is the largest.",
      anyPartial
        ? `Hollow ${unit}s are still in progress${granularity === "weekly" ? " or cut by the period's edges" : ""}: their counts are lower than a full ${unit}'s.`
        : `Every ${unit} shown is complete.`,
      "Surviving records: declined requests, dissolved carpools and deleted conversations are not counted, so a past period can read lower in a later report.",
      ...(rangeReaches(dataset, SIGNUP_IMPORT_WEEK_END)
        ? [SERIES_COLUMNS.signups.limitations]
        : []),
      ...(rangeReaches(dataset, PROFILE_TABLE_INTRODUCED)
        ? [SERIES_COLUMNS.profilesCreated.limitations.split(".")[0] + "."]
        : []),
    ]),
  ]);

  flow.placeTogether([
    sectionHeading(
      pdf,
      "Growth and acquisition",
      `What was created in the selected reporting period, ${period}, per America/New_York ${unit}${granularity === "weekly" ? " starting Monday" : ""}. ${STAFF_EXCLUDED}.`,
    ),
    figure(pdf, {
      title: `New activity per ${unit}`,
      subtitle: `Selected reporting period · ${STAFF_EXCLUDED}`,
      legend: legend(pdf, PERIOD_LEGEND, { chart: "growth-legend" }),
      body: grid([...panels, explainer], 3, { rowGap: SPACE.lg }),
    }),
  ]);
};

// ---------------------------------------------------------------------------
// 3. Engagement
// ---------------------------------------------------------------------------

const engagement = ({ pdf, flow, dataset, derived }: Context) => {
  const now = dataset.campaign.current;
  const seen = now.lastSeen;
  const lastSeen = figure(pdf, {
    title: "When counted users were last seen",
    subtitle: `Estimated from session expiry · Current snapshot · ${STAFF_EXCLUDED}`,
    body: orEmpty(
      pdf,
      proportionBar(pdf, {
        id: "engagement-last-seen",
        parts: [
          {
            key: "under1Day",
            label: "Under 1 day",
            value: seen.under1Day,
            colour: RAMP[0],
            trace: currentTrace("last_seen_under_1_day"),
          },
          {
            key: "days1To7",
            label: "1–7 days",
            value: seen.days1To7,
            colour: RAMP[1],
            trace: currentTrace("last_seen_1_to_7_days"),
          },
          {
            key: "days7To14",
            label: "7–14 days",
            value: seen.days7To14,
            colour: RAMP[2],
            trace: currentTrace("last_seen_7_to_14_days"),
          },
          {
            key: "days14To30",
            label: "14–30 days",
            value: seen.days14To30,
            colour: RAMP[3],
            trace: currentTrace("last_seen_14_to_30_days"),
          },
          {
            key: "lapsed",
            label: "30 days or more",
            value: seen.lapsed,
            colour: RAMP[4],
            trace: currentTrace("last_seen_lapsed"),
          },
          ...(seen.beyondMaxAge > 0
            ? [
                {
                  key: "beyondMaxAge",
                  label: "Unclassified",
                  value: seen.beyondMaxAge,
                  colour: COLOUR.accent,
                  trace: currentTrace("last_seen_beyond_max_age"),
                },
              ]
            : []),
          {
            key: "noSession",
            label: "No session",
            value: seen.noSession,
            colour: RAMP[5],
            trace: currentTrace("last_seen_no_session"),
          },
        ],
        sharesInside: true,
      }),
      now.countedUsers === 0,
      NOTHING_NOW,
    ),
    notes: [
      'Accurate to about a day. "No session" includes users who signed out, so it is not the same as never having signed in.',
      ...(seen.beyondMaxAge > 0
        ? [
            "Unclassified: sessions that expire later than the 30-day lifetime allows, so their age cannot be read. While any exist, the shares below are not shown.",
          ]
        : []),
    ],
  });

  const recent = figureRow(pdf, {
    kicker: "Recently seen",
    detail: `Current snapshot · ${STAFF_EXCLUDED} · Estimated`,
    items: [
      derivedItem("Seen within 7 days", derived.seenWithin7DaysShare, {
        qualifier: "Of counted users",
        nothingToDivide: "No counted users yet",
        inconsistent: "Not shown: some sessions cannot be dated",
      }),
      derivedItem("Seen within 30 days", derived.seenWithin30DaysShare, {
        qualifier: "Of counted users",
        nothingToDivide: "No counted users yet",
        inconsistent: "Not shown: some sessions cannot be dated",
      }),
    ],
  });

  // Statuses down, roles across: four short columns that fit beside the
  // recently-seen figures. Each cell is the user_counts.csv cell at the
  // role's row and the status's column.
  const u = dataset.legacyStats.userCounts;
  const statuses: [string, string, number[]][] = [
    [
      "Active, onboarded",
      "Active Onboarded",
      [u.totalAO, u.driverAO, u.riderAO, u.viewerAO],
    ],
    [
      "Active, not onboarded",
      "Active Not Onboarded",
      [u.totalANO, u.driverANO, u.riderANO, u.viewerANO],
    ],
    [
      "Inactive, onboarded",
      "Inactive Onboarded",
      [u.totalIO, u.driverIO, u.riderIO, u.viewerIO],
    ],
    [
      "Inactive, not onboarded",
      "Inactive Not Onboarded",
      [u.totalINO, u.driverINO, u.riderINO, u.viewerINO],
    ],
  ];
  const accounts = figure(pdf, {
    title: "Accounts by status and role",
    subtitle: `Current snapshot · ${STAFF_INCLUDED}`,
    body: compactTable(pdf, {
      id: "engagement-accounts",
      head: ["", "All", "Drivers", "Riders", "Viewers"],
      align: ["left", "right", "right", "right", "right"],
      widths: [1.9, 0.8, 0.8, 0.8, 0.8],
      rows: statuses.map(([label, column, values]) => [
        { text: label },
        ...values.map((value, roleRow) => ({
          text: integer(value),
          trace: {
            stem: "user_counts",
            column,
            row: roleRow,
          } as Trace,
        })),
      ]),
    }),
    notes: [
      `Status is each user's own on/off switch, not whether their co-op is running; a user with no carpool profile is an inactive Viewer. Includes staff, so "All" can exceed counted users.`,
    ],
  });
  flow.placeTogether(
    [
      sectionHeading(
        pdf,
        "Engagement",
        "How recently counted users were active, and how far accounts have got through sign-up. All figures are a current snapshot.",
      ),
      lastSeen,
    ],
    { before: SPACE.xl },
  );
  flow.place(row([recent, accounts], [0.85, 1.15]), { before: SPACE.lg });
};

// ---------------------------------------------------------------------------
// 4. Marketplace and geography
// ---------------------------------------------------------------------------

/**
 * Availability by weekday beside supply by home city, as the design spec
 * planned: both are current snapshots, staff included, and each says which
 * of the two search populations it counts.
 */
const marketplaceAndGeography = ({ pdf, flow, dataset }: Context) => {
  const { daysByWeekday, supplyByCity } = dataset.legacyStats;
  const days = daysByWeekday.days;

  // The dashboard's two weekday charts count the same people the same way;
  // this is the one with the "No driver" flag.
  const weekday = figure(pdf, {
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
      "Anyone whose search is switched on, whatever their co-op dates: a wider population than live search. Someone available on several days is counted on each; people who chose no day are not drawn, and are in days_by_weekday.csv.",
    ],
  });

  // The chart keeps the largest cities, then Unknown and Other as the
  // aggregation produced them; supply_by_city.csv has every row.
  const indexed = supplyByCity.map((city, index) => ({ city, index }));
  const named = indexed.filter(({ city }) => city.kind === "city");
  const shown = [
    ...named.slice(0, CITY_CHART_ROWS),
    ...indexed.filter(({ city }) => city.kind !== "city"),
  ];
  const cut = named.length > CITY_CHART_ROWS;

  const cities = figure(pdf, {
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
      ...(cut
        ? [
            "Smaller cities are not drawn; every city is in supply_by_city.csv and the Detailed analytics report.",
          ]
        : []),
      "City is the free-text city of each home address, not a geocoded area; addresses with no city are Unknown. Includes staff, so totals can exceed the live-search figures in the summary.",
    ],
  });

  flow.placeTogether(
    [
      sectionHeading(
        pdf,
        "Marketplace and geography",
        "Drivers are the constraint: each one can carry a few riders, so the balance of riders to drivers, by day and by place, decides how many riders can be matched. Current snapshot.",
      ),
      row([weekday, cities], [1, 1.1]),
    ],
    { before: SPACE.xl },
  );
};

// ---------------------------------------------------------------------------
// 6. Carpools and communication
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

const carpoolsAndCommunication = ({ pdf, flow, dataset, derived }: Context) => {
  const q = quickStatsFigures(dataset.legacyStats);
  const funnel = dataset.legacyStats.requestFunnel;
  const now = dataset.campaign.current;
  const stage = (row: number): Trace => ({
    stem: "request_funnel",
    column: "Count (current state)",
    row,
  });

  // One block per row, kept together: the section is short, and a reader
  // should not turn a page between a carpool count and the requests behind it.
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

  const requests = stack(
    [
      figureRow(pdf, {
        kicker: "Requests and members, counted separately",
        detail: `Current snapshot · ${STAFF_INCLUDED} · Surviving records`,
        items: [
          countItem(
            "Requests that exist",
            funnel.requestsSent,
            stage(0),
            "Any status",
          ),
          countItem(
            "Requests accepted",
            funnel.requestsAccepted,
            stage(1),
            "Status accepted",
          ),
          countItem(
            "Riders in a carpool",
            funnel.ridersInGroup,
            stage(2),
            "With or without a request",
          ),
        ],
      }),
      notes(pdf, [
        "Three separate counts, not a funnel: a request is removed when it is declined or a pair parts, and a rider can be in a carpool with no accepted request behind them, so no count is a share of the one before it.",
      ]),
    ],
    SPACE.xs,
  );

  const conversations = figureRow(pdf, {
    kicker: "Conversations",
    detail: `Current snapshot · ${STAFF_EXCLUDED} · Surviving records`,
    items: [
      countItem(
        "With a message",
        now.conversations.withMessages,
        currentTrace("conversations_with_messages"),
        "At least one message",
      ),
      countItem(
        "Two-way",
        now.conversations.twoWay,
        currentTrace("conversations_two_way"),
        "Messages from both people",
      ),
      derivedItem("Two-way share", derived.twoWayConversationShare, {
        qualifier: "Of conversations with a message",
        nothingToDivide: "No conversation has a message yet",
      }),
    ],
  });

  flow.placeTogether(
    [
      sectionHeading(
        pdf,
        "Carpools and communication",
        "Carpools as they stand, the requests behind them, and the conversations between members. All figures are a current snapshot.",
      ),
      carpools,
      requests,
      conversations,
    ],
    { before: SPACE.xl, between: SPACE.lg },
  );
};

// ---------------------------------------------------------------------------
// 7. Methodology
// ---------------------------------------------------------------------------

/** The reader-facing population labels; the Detailed report prints the same. */
export const GLOSSARY: readonly [string, string][] = [
  ["Staff excluded", "Admin and manager accounts are not counted."],
  ["Staff included", "Every account with an email, staff among them."],
  ["Selected reporting period", "Created during the chosen dates."],
  [
    "Current snapshot",
    "True when the report was generated; not affected by the dates.",
  ],
  [
    "Search enabled",
    "The user's search is switched on, whatever the co-op dates.",
  ],
  ["Live search", "Switched on, and the co-op dates include today."],
  [
    "Estimated",
    "Inferred rather than recorded: last seen, from session expiry.",
  ],
  [
    "Surviving records",
    "Rows that still exist; a past period can read lower in a later report.",
  ],
];

const methodology = ({ pdf, flow, dataset }: Context) => {
  const { metadata } = dataset.campaign;
  flow.placeTogether(
    [
      sectionHeading(
        pdf,
        METHODOLOGY_TITLE,
        "How to read the labels above, and where every number comes from.",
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
  flow.place(
    notes(pdf, [
      "Dates and weeks are America/New_York; weeks start on Monday. Staff-excluded figures use the data package's shared definitions; staff-included figures use the dashboard's original, legacy definitions, which is why the two can differ by the number of staff.",
      "Every figure was read in one database transaction, the same read as every CSV in the export, so a number here equals its cell there. metric_definitions.csv defines every column; the Detailed analytics report has every chart and table.",
    ]),
    { before: SPACE.md },
  );
  flow.place(
    figureRow(pdf, {
      kicker: "This report",
      items: [
        countItem(
          "Staff accounts excluded",
          metadata.staffExcludedCount,
          currentTrace("staff_excluded"),
          "Admin and manager accounts",
        ),
        {
          label: "Definitions version",
          value: String(metadata.definitionsVersion),
          trace: currentTrace("definitions_version"),
          qualifier: "Recorded in every data file",
        },
      ],
    }),
    { before: SPACE.lg },
  );
};
