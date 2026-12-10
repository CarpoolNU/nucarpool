import {
  buildDaysByWeekdayCSV,
  buildDaysFrequencyCSV,
  buildLineChartCSV,
  buildQuickStatsCSV,
  buildRequestFunnelCSV,
  buildSupplyByCityCSV,
  buildUserCountsCSV,
} from "./adminDashboardCsv";
import { averagePerGroup, percentOf } from "./adminQuickStats";
import {
  buildCampaignCurrentStateCSV,
  buildCampaignDailyCSV,
  buildCampaignWeeklyCSV,
  buildExportManifestCSV,
  buildMetricDefinitionsCSV,
  CAMPAIGN_FILE_NAMES,
  type ManifestEntry,
} from "./campaignExportCsv";
import type { AdminReportDataset } from "./types";

/**
 * The files in an admin Data-tab export, built from one `getReportDataset`
 * read (SCRUM-832).
 *
 * The CSVs are exactly what the export has written since SCRUM-829: the
 * seven legacy files under their old names and columns, the three campaign
 * files, `metric_definitions.csv` and `export_manifest.csv`. What changed is
 * where they come from. Every one is now built from the same dataset, read
 * in one transaction, so the manifest records one collection time for all of
 * them, and the PDF report built from the same object cannot disagree with
 * them.
 *
 * Pure, so the file list and every file's contents are unit-tested without
 * rendering the dashboard.
 */

/** When an export runs, in the three spellings its file names use. */
export type ExportStamp = {
  /**
   * The legacy CSVs' date suffix, `toLocaleDateString()` with `/` replaced:
   * kept exactly, so a spreadsheet keyed to those names keeps working.
   */
  legacyDate: string;
  /** Local `HHmmss`, as the CSV zip's name has carried since SCRUM-829. */
  localTime: string;
  /** The Boston date and time for the new file names, `YYYY-MM-DD`, `HHmmss`. */
  bostonDate: string;
  bostonTime: string;
};

const BOSTON = "America/New_York";

const bostonParts = (now: Date) =>
  Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: BOSTON,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map((part) => [part.type, part.value]),
  );

const pad = (n: number) => String(n).padStart(2, "0");

export const exportStamp = (now: Date): ExportStamp => {
  const boston = bostonParts(now);
  return {
    legacyDate: now.toLocaleDateString().replace(/\//g, "_"),
    localTime: `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`,
    bostonDate: `${boston.year}-${boston.month}-${boston.day}`,
    bostonTime: `${boston.hour}${boston.minute}${boston.second}`,
  };
};

/** "CSV data": today's zip name, unchanged. */
export const csvZipName = (stamp: ExportStamp) =>
  `all_data_${stamp.legacyDate}_${stamp.localTime}.zip`;

/** "Complete data package": every CSV and both PDFs. */
export const allZipName = (stamp: ExportStamp) =>
  `nucarpool_analytics_${stamp.bostonDate}_${stamp.bostonTime}.zip`;

/**
 * "Detailed analytics report", alone or inside the complete data package.
 * The button was "PDF report" until SCRUM-839, and the report was redrawn
 * on the new design system in SCRUM-840; the file name is unchanged, so
 * anything keyed to it keeps working.
 */
export const reportPdfName = (stamp: ExportStamp) =>
  `nucarpool_analytics_report_${stamp.bostonDate}_${stamp.bostonTime}.pdf`;

/** "Executive report" (SCRUM-839): the short summary PDF, alone or in the package. */
export const executiveReportPdfName = (stamp: ExportStamp) =>
  `nucarpool_executive_report_${stamp.bostonDate}_${stamp.bostonTime}.pdf`;

/** The seven legacy files, by stem, in the order the zip has always held them. */
export const LEGACY_STEMS = [
  "line_chart",
  "user_counts",
  "days_frequency",
  "days_by_weekday",
  "request_funnel",
  "supply_by_city",
  "quick_stats",
] as const;

export type LegacyStem = (typeof LEGACY_STEMS)[number];

export const legacyFileName = (stem: LegacyStem, stamp: ExportStamp) =>
  `${stem}_${stamp.legacyDate}.csv`;

/** One file of the export: its name in the zip, the stem the definitions key it by, and its text. */
export type CsvFile = { name: string; stem: string; contents: string };

/**
 * The quick-stats row exactly as the dashboard derives it: the two
 * percentages and the average come from the same helpers `AdminData` uses.
 * The PDF reads these values from here too, so it prints what the CSV holds.
 */
export const quickStatsFigures = (
  stats: AdminReportDataset["legacyStats"],
) => ({
  ...stats.conversations,
  groupCount: stats.groups.groupCount,
  percentDriversInGroup: percentOf(
    stats.groups.driversInGroup,
    stats.groups.totalDrivers,
  ),
  percentRidersInGroup: percentOf(
    stats.groups.ridersInGroup,
    stats.groups.totalRiders,
  ),
  averageRidersPerGroup: averagePerGroup(
    stats.groups.ridersInGroup,
    stats.groups.groupCount,
  ),
});

const legacyCsv = (stem: LegacyStem, dataset: AdminReportDataset): string => {
  const stats = dataset.legacyStats;
  switch (stem) {
    case "line_chart":
      return buildLineChartCSV(dataset.legacySeries ?? undefined);
    case "user_counts":
      return buildUserCountsCSV(stats.userCounts);
    case "days_frequency":
      return buildDaysFrequencyCSV(stats.daysFrequency);
    case "days_by_weekday":
      return buildDaysByWeekdayCSV(stats.daysByWeekday);
    case "request_funnel":
      return buildRequestFunnelCSV(stats.requestFunnel);
    case "supply_by_city":
      return buildSupplyByCityCSV(stats.supplyByCity);
    case "quick_stats":
      return buildQuickStatsCSV(quickStatsFigures(stats));
  }
};

const LEGACY_CONTENTS: Record<Exclude<LegacyStem, "line_chart">, string> = {
  user_counts: "users by role, status and onboarding.",
  days_frequency: "active drivers and riders per weekday.",
  days_by_weekday:
    "active drivers and riders per weekday, with the unspecified count.",
  request_funnel: "the request funnel.",
  supply_by_city: "live drivers, riders and open seats per city.",
  quick_stats: "conversation and group statistics.",
};

/**
 * Every CSV in the export, in zip order, and the manifest last. `extra`
 * adds manifest rows for files that are not CSVs, which is how the complete
 * data package records its two PDFs beside them.
 */
export const buildCsvExportFiles = (
  dataset: AdminReportDataset,
  stamp: ExportStamp,
  extra: readonly ManifestEntry[] = [],
): CsvFile[] => {
  const { campaign, collectedAt } = dataset;
  const legacyFiles: CsvFile[] = LEGACY_STEMS.map((stem) => ({
    name: legacyFileName(stem, stamp),
    stem,
    contents: legacyCsv(stem, dataset),
  }));

  const campaignFiles: CsvFile[] = [
    {
      name: CAMPAIGN_FILE_NAMES.weekly,
      stem: "campaign_weekly_series",
      contents: buildCampaignWeeklyCSV(campaign.series),
    },
    {
      name: CAMPAIGN_FILE_NAMES.daily,
      stem: "campaign_daily_series",
      contents: buildCampaignDailyCSV(campaign.series),
    },
    {
      name: CAMPAIGN_FILE_NAMES.current,
      stem: "campaign_current_state",
      contents: buildCampaignCurrentStateCSV(campaign),
    },
    {
      name: CAMPAIGN_FILE_NAMES.definitions,
      stem: "metric_definitions",
      contents: buildMetricDefinitionsCSV(),
    },
  ];

  const seriesRange = {
    startDate: campaign.metadata.startDate,
    endDate: campaign.metadata.endDate,
  };
  const shared = (
    file: string,
    stem: string,
    dateRange: ManifestEntry["dateRange"],
    contents: string,
  ): ManifestEntry => ({
    file,
    stem,
    definitions: "shared",
    definitionsVersion: campaign.metadata.definitionsVersion,
    collectedAt,
    dateRange,
    contents,
  });
  const legacySnapshot = (
    stem: Exclude<LegacyStem, "line_chart">,
  ): ManifestEntry => ({
    file: legacyFileName(stem, stamp),
    stem,
    definitions: "legacy",
    definitionsVersion: null,
    collectedAt,
    dateRange: null,
    contents: `Current-state snapshot on legacy definitions (staff included), read in the same transaction as every other file: ${LEGACY_CONTENTS[stem]}`,
  });

  const manifest: ManifestEntry[] = [
    shared(
      CAMPAIGN_FILE_NAMES.weekly,
      "campaign_weekly_series",
      seriesRange,
      "Historical and surviving-record series per Monday-start America/New_York week, staff excluded, with totals since the beginning.",
    ),
    shared(
      CAMPAIGN_FILE_NAMES.daily,
      "campaign_daily_series",
      seriesRange,
      "The same series per America/New_York day.",
    ),
    shared(
      CAMPAIGN_FILE_NAMES.current,
      "campaign_current_state",
      null,
      "Current-state snapshot and estimated last-seen buckets, staff excluded, read in the same transaction as the two series.",
    ),
    {
      file: legacyFileName("line_chart", stamp),
      stem: "line_chart",
      definitions: "legacy",
      definitionsVersion: null,
      collectedAt,
      dateRange: dataset.legacySeries ? seriesRange : null,
      contents:
        "Legacy growth series (staff included, Sunday-start weeks in the server's timezone, running totals that restart at the start of the window).",
    },
    legacySnapshot("user_counts"),
    legacySnapshot("days_frequency"),
    legacySnapshot("days_by_weekday"),
    legacySnapshot("request_funnel"),
    legacySnapshot("supply_by_city"),
    legacySnapshot("quick_stats"),
    {
      file: CAMPAIGN_FILE_NAMES.definitions,
      stem: "metric_definitions",
      definitions: "none",
      definitionsVersion: null,
      collectedAt,
      dateRange: null,
      contents:
        "What every column of every data file means: kind, definition, source, population and limitations.",
    },
    ...extra,
  ];

  return [
    ...legacyFiles,
    ...campaignFiles,
    {
      name: CAMPAIGN_FILE_NAMES.manifest,
      stem: "export_manifest",
      contents: buildExportManifestCSV(manifest),
    },
  ];
};

const reportRange = (dataset: AdminReportDataset) => ({
  startDate: dataset.campaign.metadata.startDate,
  endDate: dataset.campaign.metadata.endDate,
});

/**
 * The manifest row the complete data package adds for the Detailed report.
 * `definitions` is "none" because the report uses both sets, each figure
 * labelled with its own; the contents say which.
 */
export const reportPdfManifestEntry = (
  dataset: AdminReportDataset,
  stamp: ExportStamp,
): ManifestEntry => ({
  file: reportPdfName(stamp),
  stem: "analytics_report",
  definitions: "none",
  definitionsVersion: dataset.campaign.metadata.definitionsVersion,
  collectedAt: dataset.collectedAt,
  dateRange: reportRange(dataset),
  contents:
    "The Detailed analytics report (PDF): every table in this package, with the period's growth charts, every city, the request stages and the data dictionary, built from the same read as every CSV here. Staff-excluded figures use the shared definitions and staff-included figures the legacy definitions, as the matching CSVs do; each figure says which.",
});

/** The manifest row the complete data package adds for the Executive report. */
export const executiveReportPdfManifestEntry = (
  dataset: AdminReportDataset,
  stamp: ExportStamp,
): ManifestEntry => ({
  file: executiveReportPdfName(stamp),
  stem: "executive_report",
  definitions: "none",
  definitionsVersion: dataset.campaign.metadata.definitionsVersion,
  collectedAt: dataset.collectedAt,
  dateRange: reportRange(dataset),
  contents:
    "The Executive report (PDF): a one-page summary, then growth, engagement, marketplace and geography, carpools and communication, built from the same read as every CSV here and as the Detailed analytics report.",
});
