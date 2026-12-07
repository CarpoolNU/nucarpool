import {
  buildDaysByWeekdayCSV,
  buildDaysFrequencyCSV,
  buildLineChartCSV,
  buildQuickStatsCSV,
  buildRequestFunnelCSV,
  buildSupplyByCityCSV,
  buildUserCountsCSV,
} from "./adminDashboardCsv";
import {
  METRIC_DEFINITIONS,
  METRIC_KINDS,
  SERIES_COLUMNS,
} from "./analyticsMetricDefinitions";
import {
  buildCampaignCurrentStateCSV,
  buildCampaignDailyCSV,
  buildCampaignWeeklyCSV,
  buildExportManifestCSV,
  buildMetricDefinitionsCSV,
  MANIFEST_HEADERS,
  METRIC_DEFINITIONS_HEADERS,
} from "./campaignExportCsv";
import type { AdminCampaignExport } from "./types";

/**
 * The campaign files and the two files that describe the export
 * (SCRUM-829).
 *
 * The central check is coverage: **every column of every data file in the
 * zip has a row in `metric_definitions.csv`**, built here from the real
 * builders rather than from a list kept beside them, so a new column with no
 * definition fails. The legacy builders are only *read* here; their output is
 * pinned byte for byte by `adminDashboardCsv.test.ts`, which this change
 * leaves untouched.
 */

/** A minimal RFC 4180 reader: enough to prove quoting round-trips. */
const parseCsv = (text: string): string[][] => {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }
  row.push(field);
  rows.push(row);
  return rows;
};

const headersOf = (csv: string) => parseCsv(csv)[0];

const counts = (base: number) => ({
  signups: base,
  profilesCreated: base + 1,
  requestsCreated: base + 2,
  mixedRoleGroupsCreated: base + 3,
  messagesSent: base + 4,
});

const EXPORT: AdminCampaignExport = {
  metadata: {
    capturedAt: "2026-12-08T17:00:00.000Z",
    collectionDate: "2026-12-08",
    timezone: "America/New_York",
    weekStartsOn: "monday",
    definitionsVersion: 1,
    startDate: "2026-12-06",
    endDate: "2026-12-08",
    staffExcludedCount: 3,
  },
  series: {
    daily: [
      {
        date: "2026-12-06",
        complete: true,
        counts: counts(1),
        cumulative: counts(100),
      },
      {
        date: "2026-12-07",
        complete: true,
        counts: counts(2),
        cumulative: counts(110),
      },
    ],
    weekly: [
      {
        weekStart: "2026-11-30",
        weekEnd: "2026-12-06",
        daysInRange: 1,
        complete: false,
        counts: counts(1),
        cumulative: counts(100),
      },
    ],
  },
  current: {
    countedUsers: 50,
    onboardedUsers: 40,
    searchOn: { DRIVER: 5, RIDER: 6, VIEWER: 7 },
    liveSearch: { DRIVER: 4, RIDER: 5, VIEWER: 1 },
    inCarpool: { DRIVER: 2, RIDER: 3, VIEWER: 0 },
    conversations: { withMessages: 9, twoWay: 4 },
    lastSeen: {
      under1Day: 1,
      days1To7: 2,
      days7To14: 3,
      days14To30: 4,
      lapsed: 5,
      beyondMaxAge: 0,
      noSession: 35,
    },
  },
};

describe("the campaign series files", () => {
  it("writes the weekly series, per week and cumulative, metric by metric", () => {
    const rows = parseCsv(buildCampaignWeeklyCSV(EXPORT.series));
    expect(rows[0]).toEqual([
      "week_start",
      "week_end",
      "days_in_range",
      "complete",
      "signups_in_week",
      "signups_cumulative",
      "profiles_created_in_week",
      "profiles_created_cumulative",
      "requests_created_in_week",
      "requests_created_cumulative",
      "carpools_formed_in_week",
      "carpools_formed_cumulative",
      "messages_sent_in_week",
      "messages_sent_cumulative",
    ]);
    expect(rows[1]).toEqual([
      "2026-11-30",
      "2026-12-06",
      "1",
      "no",
      "1",
      "100",
      "2",
      "101",
      "3",
      "102",
      "4",
      "103",
      "5",
      "104",
    ]);
  });

  it("writes one daily row per day", () => {
    const rows = parseCsv(buildCampaignDailyCSV(EXPORT.series));
    expect(rows).toHaveLength(3);
    expect(rows[0].slice(0, 4)).toEqual([
      "date",
      "complete",
      "signups_on_day",
      "signups_cumulative",
    ]);
    expect(rows[2].slice(0, 4)).toEqual(["2026-12-07", "yes", "2", "110"]);
  });

  it("writes the current state as one row, every number in its column", () => {
    const [headers, values] = parseCsv(buildCampaignCurrentStateCSV(EXPORT));
    const row = Object.fromEntries(headers.map((h, i) => [h, values[i]]));
    expect(row).toMatchObject({
      captured_at_utc: "2026-12-08T17:00:00.000Z",
      collection_date_et: "2026-12-08",
      definitions_version: "1",
      staff_excluded: "3",
      counted_users: "50",
      search_on_viewer: "7",
      live_search_driver: "4",
      in_carpool_rider: "3",
      conversations_two_way: "4",
      last_seen_lapsed: "5",
      last_seen_no_session: "35",
    });
    expect(headers).toHaveLength(values.length);
  });
});

/** Every data file in the zip, built by its real builder from a fixture. */
const DATA_FILES: Record<string, string> = {
  campaign_weekly_series: buildCampaignWeeklyCSV(EXPORT.series),
  campaign_daily_series: buildCampaignDailyCSV(EXPORT.series),
  campaign_current_state: buildCampaignCurrentStateCSV(EXPORT),
  line_chart: buildLineChartCSV(undefined),
  user_counts: buildUserCountsCSV({
    totalAO: 0,
    totalANO: 0,
    totalIO: 0,
    totalINO: 0,
    driverAO: 0,
    driverANO: 0,
    driverIO: 0,
    driverINO: 0,
    riderAO: 0,
    riderANO: 0,
    riderIO: 0,
    riderINO: 0,
    viewerAO: 0,
    viewerANO: 0,
    viewerIO: 0,
    viewerINO: 0,
  }),
  days_frequency: buildDaysFrequencyCSV({
    riderDayCount: [0, 0, 0, 0, 0, 0, 0],
    driverDayCount: [0, 0, 0, 0, 0, 0, 0],
  }),
  days_by_weekday: buildDaysByWeekdayCSV({
    days: [],
    unspecified: { drivers: 0, riders: 0 },
  }),
  request_funnel: buildRequestFunnelCSV({
    requestsSent: 0,
    requestsAccepted: 0,
    ridersInGroup: 0,
  }),
  supply_by_city: buildSupplyByCityCSV([]),
  quick_stats: buildQuickStatsCSV({
    totalConversationCount: 0,
    totalWithMsgCount: 0,
    avgConvWithMsg: 0,
    avgMsg: 0,
    groupCount: 0,
    percentDriversInGroup: "0",
    percentRidersInGroup: "0",
    averageRidersPerGroup: 0,
  }),
};

describe("metric_definitions.csv", () => {
  it.each(Object.entries(DATA_FILES))(
    "describes every column of %s, and nothing it does not write",
    (file, csv) => {
      const described = METRIC_DEFINITIONS.filter((row) => row.file === file)
        .map((row) => row.column)
        .sort();
      expect(described).toEqual([...headersOf(csv)].sort());
    },
  );

  it("describes no file the export does not contain", () => {
    const files = new Set(METRIC_DEFINITIONS.map((row) => row.file));
    expect([...files].sort()).toEqual(Object.keys(DATA_FILES).sort());
  });

  it("has one row per file and column", () => {
    const keys = METRIC_DEFINITIONS.map((row) => `${row.file}/${row.column}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("gives every row a known kind and every text field some words", () => {
    for (const row of METRIC_DEFINITIONS) {
      expect(Object.keys(METRIC_KINDS)).toContain(row.kind);
      for (const text of [
        row.definition,
        row.source,
        row.population,
        row.limitations,
      ]) {
        expect(text.trim().length).toBeGreaterThan(3);
        // A cell starting with one of these is read as a formula.
        expect(text).not.toMatch(/^[=+\-@]/);
      }
    }
  });

  it("uses all four measurement kinds, and labels each legacy column legacy", () => {
    const kinds = new Set(METRIC_DEFINITIONS.map((row) => row.kind));
    for (const kind of [
      "historical_series",
      "surviving_record_count",
      "current_state_snapshot",
      "estimated",
    ]) {
      expect(kinds).toContain(kind);
    }
    for (const row of METRIC_DEFINITIONS) {
      expect(row.definitions).toBe(
        row.file.startsWith("campaign_") ? "shared" : "legacy",
      );
    }
  });

  it("never says a snapshot moves with the date range", () => {
    for (const row of METRIC_DEFINITIONS) {
      if (row.kind === "current_state_snapshot" || row.kind === "estimated") {
        expect(row.affectedByDateRange).toBe(false);
      }
    }
  });

  it("says each surviving-record series is a lower bound that can fall", () => {
    for (const meaning of Object.values(SERIES_COLUMNS)) {
      if (meaning.kind === "surviving_record_count") {
        expect(meaning.limitations).toMatch(/Surviving/);
        expect(meaning.limitations).toMatch(/can read lower|lower later/);
      }
    }
  });

  it("round-trips through a CSV reader with every comma and quote intact", () => {
    const rows = parseCsv(buildMetricDefinitionsCSV());
    expect(rows[0]).toEqual([...METRIC_DEFINITIONS_HEADERS]);
    expect(rows).toHaveLength(METRIC_DEFINITIONS.length + 1);
    rows.slice(1).forEach((row, index) => {
      const source = METRIC_DEFINITIONS[index];
      expect(row).toHaveLength(METRIC_DEFINITIONS_HEADERS.length);
      expect(row[1]).toBe(source.column);
      expect(row[6]).toBe(source.definition);
      expect(row[9]).toBe(source.limitations);
    });
  });
});

describe("export_manifest.csv", () => {
  it("records each file's definitions, collection time and range", () => {
    const rows = parseCsv(
      buildExportManifestCSV([
        {
          file: "line_chart_12_8_2026.csv",
          stem: "line_chart",
          definitions: "legacy",
          definitionsVersion: null,
          collectedAt: "2026-12-08T16:00:00.000Z",
          dateRange: { startDate: "2026-11-30", endDate: "2026-12-08" },
          contents: "Legacy growth series, staff included.",
        },
        {
          file: "user_counts_12_8_2026.csv",
          stem: "user_counts",
          definitions: "legacy",
          definitionsVersion: null,
          collectedAt: "2026-12-08T15:30:00.000Z",
          dateRange: null,
          contents: "Snapshot",
        },
      ]),
    );
    expect(rows[0]).toEqual([...MANIFEST_HEADERS]);
    expect(rows[1]).toEqual([
      "line_chart_12_8_2026.csv",
      "line_chart",
      "legacy",
      "",
      "2026-12-08T16:00:00.000Z",
      "2026-12-08 11:00:00 EST",
      "2026-11-30 to 2026-12-08",
      "Legacy growth series, staff included.",
    ]);
    expect(rows[2][6]).toBe("not applicable");
    expect(rows[2][5]).toBe("2026-12-08 10:30:00 EST");
  });

  it("writes Eastern time with the right offset on each side of a DST change", () => {
    const at = (iso: string) =>
      parseCsv(
        buildExportManifestCSV([
          {
            file: "f",
            stem: "f",
            definitions: "none",
            definitionsVersion: null,
            collectedAt: iso,
            dateRange: null,
            contents: "c",
          },
        ]),
      )[1][5];
    expect(at("2026-11-01T05:30:00.000Z")).toBe("2026-11-01 01:30:00 EDT");
    expect(at("2026-11-01T06:30:00.000Z")).toBe("2026-11-01 01:30:00 EST");
    expect(at("2026-03-08T07:30:00.000Z")).toBe("2026-03-08 03:30:00 EDT");
  });
});
