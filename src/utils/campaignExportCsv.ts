import { csvTextField } from "./adminDashboardCsv";
import {
  METRIC_DEFINITIONS,
  METRIC_KINDS,
  type MetricDefinition,
  SERIES_COLUMNS,
  SERIES_METRIC_ORDER,
} from "./analyticsMetricDefinitions";
import type { AdminCampaignExport } from "./types";

/**
 * The campaign files in the admin dashboard export, and the two files that
 * describe the whole zip (SCRUM-829).
 *
 * The seven legacy CSVs are built by `adminDashboardCsv.ts`, unchanged, so a
 * spreadsheet built on one of them keeps working. These sit beside them:
 *
 * - `campaign_weekly_series.csv` and `campaign_daily_series.csv`: the five
 *   creation-dated metrics on the shared definitions, per period and
 *   cumulative since the beginning.
 * - `campaign_current_state.csv`: one row, the baseline's current-state
 *   snapshot. Appending the row from each export gives a history.
 * - `metric_definitions.csv`: every column of every data file.
 * - `export_manifest.csv`: every file, its definitions, and when its data was
 *   read. The legacy files were read when the dashboard loaded; the campaign
 *   files when the export ran.
 *
 * Aggregates only, like the legacy builders: every input is a count, a Boston
 * date or a fixed string from this repository. The one free text is the
 * definitions' prose, quoted by `csvTextField`.
 */

export const CAMPAIGN_FILE_NAMES = {
  weekly: "campaign_weekly_series.csv",
  daily: "campaign_daily_series.csv",
  current: "campaign_current_state.csv",
  definitions: "metric_definitions.csv",
  manifest: "export_manifest.csv",
} as const;

type Series = AdminCampaignExport["series"];
type Counts = Series["daily"][number]["counts"];

const yesNo = (value: boolean) => (value ? "yes" : "no");

const toCsv = (rows: readonly (readonly (string | number)[])[]): string =>
  rows.map((row) => row.join(",")).join("\n");

/** `<metric>_<suffix>` then `<metric>_cumulative`, for each metric in order. */
const metricHeaders = (suffix: string): string[] =>
  SERIES_METRIC_ORDER.flatMap((metric) => [
    `${SERIES_COLUMNS[metric].column}_${suffix}`,
    `${SERIES_COLUMNS[metric].column}_cumulative`,
  ]);

const metricCells = (counts: Counts, cumulative: Counts): number[] =>
  SERIES_METRIC_ORDER.flatMap((metric) => [counts[metric], cumulative[metric]]);

export function buildCampaignWeeklyCSV(series: Series): string {
  return toCsv([
    [
      "week_start",
      "week_end",
      "days_in_range",
      "complete",
      ...metricHeaders("in_week"),
    ],
    ...series.weekly.map((week) => [
      week.weekStart,
      week.weekEnd,
      week.daysInRange,
      yesNo(week.complete),
      ...metricCells(week.counts, week.cumulative),
    ]),
  ]);
}

export function buildCampaignDailyCSV(series: Series): string {
  return toCsv([
    ["date", "complete", ...metricHeaders("on_day")],
    ...series.daily.map((day) => [
      day.date,
      yesNo(day.complete),
      ...metricCells(day.counts, day.cumulative),
    ]),
  ]);
}

/** One header row and one data row: the snapshot, column per number. */
export function buildCampaignCurrentStateCSV(
  exported: Pick<AdminCampaignExport, "metadata" | "current">,
): string {
  const { metadata, current } = exported;
  const cells: [string, string | number][] = [
    ["captured_at_utc", metadata.capturedAt],
    ["collection_date_et", metadata.collectionDate],
    ["definitions_version", metadata.definitionsVersion],
    ["staff_excluded", metadata.staffExcludedCount],
    ["counted_users", current.countedUsers],
    ["onboarded_users", current.onboardedUsers],
    ["search_on_driver", current.searchOn.DRIVER],
    ["search_on_rider", current.searchOn.RIDER],
    ["search_on_viewer", current.searchOn.VIEWER],
    ["live_search_driver", current.liveSearch.DRIVER],
    ["live_search_rider", current.liveSearch.RIDER],
    ["live_search_viewer", current.liveSearch.VIEWER],
    ["in_carpool_driver", current.inCarpool.DRIVER],
    ["in_carpool_rider", current.inCarpool.RIDER],
    ["in_carpool_viewer", current.inCarpool.VIEWER],
    ["conversations_with_messages", current.conversations.withMessages],
    ["conversations_two_way", current.conversations.twoWay],
    ["last_seen_under_1_day", current.lastSeen.under1Day],
    ["last_seen_1_to_7_days", current.lastSeen.days1To7],
    ["last_seen_7_to_14_days", current.lastSeen.days7To14],
    ["last_seen_14_to_30_days", current.lastSeen.days14To30],
    ["last_seen_lapsed", current.lastSeen.lapsed],
    ["last_seen_beyond_max_age", current.lastSeen.beyondMaxAge],
    ["last_seen_no_session", current.lastSeen.noSession],
  ];
  return toCsv([cells.map(([header]) => header), cells.map(([, v]) => v)]);
}

export const METRIC_DEFINITIONS_HEADERS = [
  "file",
  "column",
  "kind",
  "kind_meaning",
  "definitions",
  "affected_by_date_range",
  "definition",
  "source",
  "population",
  "limitations",
] as const;

export function buildMetricDefinitionsCSV(
  definitions: readonly MetricDefinition[] = METRIC_DEFINITIONS,
): string {
  return toCsv([
    [...METRIC_DEFINITIONS_HEADERS],
    ...definitions.map((row) => [
      row.file,
      csvTextField(row.column),
      row.kind,
      csvTextField(METRIC_KINDS[row.kind]),
      // The set, not its version: this table is static text, and the
      // version each export ran under is in the manifest and in
      // campaign_current_state.csv, where the server supplies it.
      row.definitions,
      yesNo(row.affectedByDateRange),
      csvTextField(row.definition),
      csvTextField(row.source),
      csvTextField(row.population),
      csvTextField(row.limitations),
    ]),
  ]);
}

export type ManifestEntry = {
  file: string;
  /** The `file` column of `metric_definitions.csv` that describes it. */
  stem: string;
  definitions: "legacy" | "shared" | "none";
  definitionsVersion: number | null;
  /** When this file's data was read from the database, ISO UTC. */
  collectedAt: string;
  /** The Boston dates the file covers, or null when the range does not apply. */
  dateRange: { startDate: string; endDate: string } | null;
  contents: string;
};

/**
 * `collectedAt` as an America/New_York wall time, for a reader in Boston:
 * `2026-12-08 11:00:00 EST`. Sortable, and comma-free so it stays one cell
 * even in a reader that ignores quoting.
 */
const easternWallTime = (iso: string): string => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      timeZoneName: "short",
    })
      .formatToParts(new Date(iso))
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second} ${parts.timeZoneName}`;
};

export const MANIFEST_HEADERS = [
  "file",
  "definitions_file_key",
  "definitions",
  "definitions_version",
  "collected_at_utc",
  "collected_at_et",
  "date_range",
  "contents",
] as const;

export function buildExportManifestCSV(entries: readonly ManifestEntry[]) {
  return toCsv([
    [...MANIFEST_HEADERS],
    ...entries.map((entry) => [
      entry.file,
      entry.stem,
      entry.definitions,
      entry.definitionsVersion ?? "",
      entry.collectedAt,
      easternWallTime(entry.collectedAt),
      entry.dateRange
        ? `${entry.dateRange.startDate} to ${entry.dateRange.endDate}`
        : "not applicable",
      csvTextField(entry.contents),
    ]),
  ]);
}
