import {
  allZipName,
  buildCsvExportFiles,
  csvZipName,
  executiveReportPdfManifestEntry,
  executiveReportPdfName,
  exportStamp,
  LEGACY_STEMS,
  reportPdfManifestEntry,
  reportPdfName,
} from "./adminExportFiles";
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
  buildMetricDefinitionsCSV,
  MANIFEST_HEADERS,
} from "./campaignExportCsv";
import { parseCsv } from "../testing/reportCsvTrace";
import {
  FIXTURE_NOW,
  reportDatasetFixture,
} from "../testing/reportDatasetFixture";

/**
 * The CSVs of a Data-tab export (SCRUM-832).
 *
 * The export moved from `AdminData` into `buildCsvExportFiles` so the CSV zip
 * and the complete data package (once "Download all") share one builder and
 * one dataset. Nothing a spreadsheet could depend on may change: these pin
 * every file to the very builder it came from before the move, the legacy
 * names to `<stem>_<date>.csv`, and the zip names. What did change is pinned
 * too: one collection time for every file, and a manifest row for each PDF
 * in the package (SCRUM-840).
 */

const stamp = exportStamp(FIXTURE_NOW);
const dataset = reportDatasetFixture({ days: 45 });
const files = buildCsvExportFiles(dataset, stamp);
const contentsOf = (name: string) =>
  files.find((file) => file.name === name)?.contents;

describe("the CSV files are exactly what the export wrote before", () => {
  it("holds the seven legacy CSVs, each from its own builder, under <stem>_<date>.csv", () => {
    const stats = dataset.legacyStats;
    const legacy = (stem: string) =>
      contentsOf(`${stem}_${stamp.legacyDate}.csv`);

    expect(legacy("line_chart")).toBe(
      buildLineChartCSV(dataset.legacySeries ?? undefined),
    );
    expect(legacy("user_counts")).toBe(buildUserCountsCSV(stats.userCounts));
    expect(legacy("days_frequency")).toBe(
      buildDaysFrequencyCSV(stats.daysFrequency),
    );
    expect(legacy("days_by_weekday")).toBe(
      buildDaysByWeekdayCSV(stats.daysByWeekday),
    );
    expect(legacy("request_funnel")).toBe(
      buildRequestFunnelCSV(stats.requestFunnel),
    );
    expect(legacy("supply_by_city")).toBe(
      buildSupplyByCityCSV(stats.supplyByCity),
    );
    expect(legacy("quick_stats")).toBe(
      buildQuickStatsCSV({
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
      }),
    );
    for (const stem of LEGACY_STEMS) {
      expect(`${stem}_${stamp.legacyDate}.csv`).toMatch(
        /^[a-z_]+_\d+_\d+_\d+\.csv$/,
      );
    }
  });

  it("holds the campaign files and the definitions beside them", () => {
    expect(contentsOf("campaign_weekly_series.csv")).toBe(
      buildCampaignWeeklyCSV(dataset.campaign.series),
    );
    expect(contentsOf("campaign_daily_series.csv")).toBe(
      buildCampaignDailyCSV(dataset.campaign.series),
    );
    expect(contentsOf("campaign_current_state.csv")).toBe(
      buildCampaignCurrentStateCSV(dataset.campaign),
    );
    expect(contentsOf("metric_definitions.csv")).toBe(
      buildMetricDefinitionsCSV(),
    );
    expect(files).toHaveLength(12);
  });

  it("writes the legacy line_chart file as its header alone when there is no legacy series", () => {
    const empty = reportDatasetFixture({ days: 1, empty: true });
    const line = buildCsvExportFiles(empty, stamp).find(
      (file) => file.stem === "line_chart",
    )!;
    expect(line.contents).toBe(buildLineChartCSV(undefined));
    expect(line.contents.split("\n")).toHaveLength(1);
  });

  it("keeps today's CSV zip name, and names the new files by Boston date and time", () => {
    expect(csvZipName(stamp)).toMatch(/^all_data_\d+_\d+_\d+_\d{6}\.zip$/);
    // FIXTURE_NOW is 2026-12-08 12:00:00 EST.
    expect(allZipName(stamp)).toBe("nucarpool_analytics_2026-12-08_120000.zip");
    expect(reportPdfName(stamp)).toBe(
      "nucarpool_analytics_report_2026-12-08_120000.pdf",
    );
    expect(executiveReportPdfName(stamp)).toBe(
      "nucarpool_executive_report_2026-12-08_120000.pdf",
    );
  });
});

describe("the manifest", () => {
  const manifestOf = (extra = files) =>
    parseCsv(extra.find((file) => file.stem === "export_manifest")!.contents);

  it("has a row per other file, and the same columns as before", () => {
    const [header, ...rows] = manifestOf();
    expect(header).toEqual([...MANIFEST_HEADERS]);
    expect(rows.map((row) => row[0]).sort()).toEqual(
      files
        .filter((file) => file.stem !== "export_manifest")
        .map((file) => file.name)
        .sort(),
    );
  });

  it("records one collection time, the dataset's, for every file", () => {
    const [header, ...rows] = manifestOf();
    const at = header.indexOf("collected_at_utc");
    expect(new Set(rows.map((row) => row[at]))).toEqual(
      new Set([dataset.collectedAt]),
    );
  });

  it("gains a row for each PDF in the complete data package, from the same read", () => {
    const withPdfs = buildCsvExportFiles(dataset, stamp, [
      executiveReportPdfManifestEntry(dataset, stamp),
      reportPdfManifestEntry(dataset, stamp),
    ]);
    const [header, ...rows] = manifestOf(withPdfs);
    const column = (row: string[], name: string) => row[header.indexOf(name)];
    const pdfRows = rows.filter((row) => row[0].endsWith(".pdf"));
    expect(
      pdfRows.map((row) => [row[0], column(row, "definitions_file_key")]),
    ).toEqual([
      [executiveReportPdfName(stamp), "executive_report"],
      [reportPdfName(stamp), "analytics_report"],
    ]);
    for (const pdf of pdfRows) {
      expect(column(pdf, "collected_at_utc")).toBe(dataset.collectedAt);
      expect(column(pdf, "date_range")).toBe(
        `${dataset.campaign.metadata.startDate} to ${dataset.campaign.metadata.endDate}`,
      );
      expect(column(pdf, "definitions")).toBe("none");
    }
    // The CSV rows are unchanged, and come first.
    expect(rows.slice(0, rows.length - 2)).toEqual(manifestOf().slice(1));
    // Every CSV is unchanged by the PDFs' presence, apart from the manifest.
    withPdfs
      .filter((file) => file.stem !== "export_manifest")
      .forEach((file, index) => expect(file).toEqual(files[index]));
  });
});
