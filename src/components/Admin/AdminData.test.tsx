/**
 * `AdminData`: which of the three dashboard queries failed, and what the
 * Download Data button zips once they have all settled.
 *
 * Two tickets, one per `describe` block, which were two sibling files until the
 * setup they shared outgrew the reason for the split - identical `trpcHarness`
 * spec, identical chart stubs, identical client and identical `renderDashboard`.
 * Neither of the mandatory split reasons in `CLAUDE.md` applied.
 *
 * **One fixture pair serves both blocks, and it is the download test's.** That
 * one varies field to field, which the CSV assertions need: against an all-ones
 * `STATS` a builder that transposed two columns would still match. The error
 * assertions only ask which of spinner, alert and dashboard is on screen, so
 * they are indifferent to the values - which is why the richer pair is the one
 * that survives rather than the other way round.
 *
 * ---
 *
 * Covers that the admin dashboard distinguishes "one of these three
 * failed" from "one of these three has not arrived".
 *
 * `AdminData` fans out to `getDateRange`, `getDashboardStats` and
 * `getDashboardSeries`, destructured for `data` alone, behind a single
 * `return <Spinner />`. Reading only `data` and not `isError` on any of the
 * three would make a failure on any one of them a dashboard that never
 * appears - and since `adminRouter` throws `UNAUTHORIZED` for
 * `permission === "USER"`, a MANAGER demoting someone out from under their
 * own session would get exactly that.
 *
 * The three cases below - a failure, a load still in flight, and the settled
 * dashboard - are asserted individually. Covering all three in one file is
 * what keeps the distinction between them from collapsing back to a single
 * on/off dashboard state.
 *
 * **Real React Query with rejecting `queryFn`s**, per
 * `UserManagement.queryError.test.tsx` - the point is that a rejected fetch
 * reaches the component as the flags it reads, and that retrying a failed query
 * recovers, neither of which a hand-written `isError: true` can show.
 *
 * **The charts are stubbed to markers.** They render through `react-chartjs-2`
 * onto a `<canvas>`, and jsdom implements no 2D context at all - so the
 * settled case would throw on a dependency that has nothing to do with which
 * branch was taken. `AdminPage.test.tsx` stubs the same tree for the same
 * reason.
 */

import { render, screen, waitFor, act, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import AdminData from "./AdminData";
import { trpcSpies, resetTrpcSpies } from "../../testing/trpcHarness";
import {
  buildDaysByWeekdayCSV,
  buildDaysFrequencyCSV,
  buildLineChartCSV,
  buildQuickStatsCSV,
  buildRequestFunnelCSV,
  buildSupplyByCityCSV,
  buildUserCountsCSV,
} from "../../utils/adminDashboardCsv";
import { averagePerGroup, percentOf } from "../../utils/adminQuickStats";
import {
  buildCampaignCurrentStateCSV,
  buildCampaignDailyCSV,
  buildCampaignWeeklyCSV,
  buildMetricDefinitionsCSV,
} from "../../utils/campaignExportCsv";
import {
  defaultSelection,
  rangeForSelection,
  weekAxis,
} from "../../utils/campaignWeekRange";
import { zoneMidnight } from "../../server/analytics/easternCalendar";
import type {
  AdminCampaignExport,
  AdminCampaignSeries,
  AdminSupplyRow,
} from "../../utils/types";

/** Set per test, one entry per procedure. */
let behaviour: Record<string, (input?: unknown) => Promise<unknown>>;

/**
 * The three procedure paths, named once so a count assertion and the mock spec
 * cannot drift apart.
 */
const DATE_RANGE_PATH = "user.admin.getDateRange";
const STATS_PATH = "user.admin.getDashboardStats";
/** The growth chart's query (SCRUM-829). */
const SERIES_PATH = "user.admin.getCampaignSeries";
/** Fetched only by Download Data, for the legacy `line_chart` CSV. */
const LEGACY_SERIES_PATH = "user.admin.getDashboardSeries";
/** Fetched only by Download Data, for the campaign files. */
const EXPORT_PATH = "user.admin.getCampaignExport";

/** Fetches the client actually ran, counted from inside it. */
const callCount = (path: string) => trpcSpies(path).queryFn.mock.calls.length;

/**
 * The harness spreads each caller's `options` into the real client, which is
 * what carries the `enabled` gate through - so the series query's hold on
 * `queryRange`, asserted below, is measured rather than assumed.
 */
const mockZipFile = jest.fn();
const mockGenerateAsync = jest.fn().mockResolvedValue("zip-blob-content");
jest.mock("jszip", () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    file: mockZipFile,
    generateAsync: mockGenerateAsync,
  })),
}));

const mockSaveAs = jest.fn();
jest.mock("file-saver", () => ({
  __esModule: true,
  saveAs: (...args: unknown[]) => mockSaveAs(...args),
}));

jest.mock("../../utils/trpc", () =>
  require("../../testing/trpcHarness").buildTrpcMock({
    "user.admin.getDateRange": { query: () => behaviour.dateRange() },
    "user.admin.getDashboardStats": { query: () => behaviour.stats() },
    "user.admin.getCampaignSeries": {
      query: (input: unknown) => behaviour.series(input),
    },
    "user.admin.getDashboardSeries": {
      query: (input: unknown) => behaviour.legacySeries(input),
    },
    "user.admin.getCampaignExport": {
      query: (input: unknown) => behaviour.campaignExport(input),
    },
  }),
);

// Inline factories rather than a shared helper: `jest.mock` is hoisted above
// every `const` in the file, so a helper referenced here is not yet defined.
jest.mock("./BarChartUserCounts", () => ({
  __esModule: true,
  default: () => <div>user counts chart</div>,
}));
jest.mock("./LineChartCount", () => ({
  __esModule: true,
  default: () => <div>line chart</div>,
}));
jest.mock("./BarChartDaysFrequency", () => ({
  __esModule: true,
  default: () => <div>days chart</div>,
}));
// The weekday chart's stub says which days are stranded and how many riders are
// unspecified, so the wiring from `stats.daysByWeekday` is measured.
jest.mock("./BarChartDaysByWeekday", () => ({
  __esModule: true,
  default: ({
    daysByWeekday,
  }: {
    daysByWeekday: {
      days: { day: string; stranded: boolean }[];
      unspecified: { drivers: number; riders: number };
    };
  }) => (
    <div>
      weekday chart with {daysByWeekday.days.length} days,{" "}
      {daysByWeekday.days.filter((row) => row.stranded).length} stranded,{" "}
      {daysByWeekday.unspecified.riders} unspecified riders
    </div>
  ),
}));
jest.mock("./DaysByWeekdayTable", () => ({
  __esModule: true,
  default: ({ daysByWeekday }: { daysByWeekday: { days: unknown[] } }) => (
    <div>weekday table with {daysByWeekday.days.length} days</div>
  ),
}));
// The supply chart's stub says how many rows it was handed, so the wiring from
// `stats.supplyByCity` is measured and not only that a chart exists.
jest.mock("./BarChartSupplyByCity", () => ({
  __esModule: true,
  default: ({ supplyByCity }: { supplyByCity: unknown[] }) => (
    <div>supply chart with {supplyByCity.length} rows</div>
  ),
}));
jest.mock("./SupplyByCityTable", () => ({
  __esModule: true,
  default: ({ supplyByCity }: { supplyByCity: unknown[] }) => (
    <div>supply table with {supplyByCity.length} rows</div>
  ),
}));

const MIN_DATE = new Date("2026-01-05T00:00:00Z");
const MAX_DATE = new Date("2026-02-02T00:00:00Z");

/** Every field the settled render destructures, and nothing more. */
const STATS = {
  daysFrequency: {
    riderDayCount: [1, 2, 0, 1, 0, 2, 0],
    driverDayCount: [0, 1, 1, 1, 1, 1, 0],
  },
  // Every column distinct, and one stranded day, so an export that transposed
  // two columns or the two series would differ.
  daysByWeekday: {
    days: [
      { day: "Sunday", drivers: 0, riders: 1, stranded: true },
      { day: "Monday", drivers: 4, riders: 9, stranded: false },
      { day: "Tuesday", drivers: 5, riders: 8, stranded: false },
      { day: "Wednesday", drivers: 3, riders: 0, stranded: false },
      { day: "Thursday", drivers: 2, riders: 6, stranded: false },
      { day: "Friday", drivers: 1, riders: 7, stranded: false },
      { day: "Saturday", drivers: 0, riders: 0, stranded: false },
    ],
    unspecified: { drivers: 2, riders: 5 },
  },
  // Every column distinct, and one stranded city with no ratio, so an export
  // that transposed two columns or wrote the missing ratio as text would differ.
  supplyByCity: [
    {
      city: "Boston",
      kind: "city",
      drivers: 3,
      riders: 7,
      openSeats: 5,
      ridersPerDriver: 2.3,
      stranded: false,
    },
    {
      city: "Worcester",
      kind: "city",
      drivers: 0,
      riders: 2,
      openSeats: 0,
      ridersPerDriver: null,
      stranded: true,
    },
  ] satisfies AdminSupplyRow[],
  conversations: {
    totalConversationCount: 4,
    totalWithMsgCount: 2,
    avgConvWithMsg: 1.5,
    avgMsg: 3,
  },
  groups: {
    groupCount: 2,
    driversInGroup: 2,
    ridersInGroup: 4,
    totalDrivers: 5,
    totalRiders: 9,
  },
  requestFunnel: {
    requestsSent: 10,
    requestsAccepted: 4,
    ridersInGroup: 3,
  },
  userCounts: {
    totalAO: 3,
    totalANO: 1,
    totalIO: 1,
    totalINO: 1,
    driverAO: 2,
    driverANO: 0,
    driverIO: 1,
    driverINO: 0,
    riderAO: 1,
    riderANO: 1,
    riderIO: 0,
    riderINO: 1,
    viewerAO: 0,
    viewerANO: 0,
    viewerIO: 0,
    viewerINO: 0,
  },
};

/** The legacy series, which now feeds only the `line_chart` CSV. */
const LEGACY_SERIES = {
  weekLabels: [MIN_DATE, MAX_DATE],
  signupCount: [1, 3],
  groupCounts: [1, 2],
  requestCount: [1, 1],
  driverRequestCount: [1, null],
  riderRequestCount: [0, 1],
};

const counts = (base: number) => ({
  signups: base,
  profilesCreated: base + 1,
  requestsCreated: base + 2,
  mixedRoleGroupsCreated: base + 3,
  messagesSent: base + 4,
});

const CAMPAIGN_SERIES: AdminCampaignSeries = {
  daily: [
    {
      date: "2026-01-05",
      complete: true,
      counts: counts(1),
      cumulative: counts(11),
    },
  ],
  weekly: [
    {
      weekStart: "2026-01-05",
      weekEnd: "2026-01-11",
      daysInRange: 7,
      complete: true,
      counts: counts(1),
      cumulative: counts(11),
    },
  ],
};

const CAMPAIGN_EXPORT: AdminCampaignExport = {
  metadata: {
    capturedAt: "2026-02-03T15:00:00.000Z",
    collectionDate: "2026-02-03",
    timezone: "America/New_York",
    weekStartsOn: "monday",
    definitionsVersion: 1,
    startDate: "2026-01-05",
    endDate: "2026-02-03",
    staffExcludedCount: 2,
  },
  series: CAMPAIGN_SERIES,
  current: {
    countedUsers: 9,
    onboardedUsers: 7,
    searchOn: { DRIVER: 3, RIDER: 4, VIEWER: 1 },
    liveSearch: { DRIVER: 2, RIDER: 3, VIEWER: 0 },
    inCarpool: { DRIVER: 1, RIDER: 2, VIEWER: 0 },
    conversations: { withMessages: 5, twoWay: 2 },
    lastSeen: {
      under1Day: 1,
      days1To7: 1,
      days7To14: 1,
      days14To30: 1,
      lapsed: 2,
      beyondMaxAge: 0,
      noSession: 3,
    },
  },
};

const resolving = () => ({
  dateRange: async () => ({ minDate: MIN_DATE, maxDate: MAX_DATE }),
  stats: async () => STATS,
  series: async () => CAMPAIGN_SERIES,
  legacySeries: async () => LEGACY_SERIES,
  campaignExport: async () => CAMPAIGN_EXPORT,
});

/** The range the dashboard asks for on load: the latest 52 weeks it can show. */
const expectedInitialRange = () => {
  const now = new Date();
  const axis = weekAxis(MIN_DATE, now);
  return rangeForSelection(axis, defaultSelection(axis), now);
};

const renderDashboard = () =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <AdminData />
    </QueryClientProvider>,
  );

const spinner = () => screen.queryByText("Loading...");

beforeEach(() => {
  behaviour = resolving();
  resetTrpcSpies();
  mockZipFile.mockClear();
  mockGenerateAsync.mockClear();
  mockSaveAs.mockClear();
});

describe("AdminData when a dashboard query fails", () => {
  /**
   * One case per query, because a guard that reads `data` from all three can
   * be hung by any one of them. A check that only looked at the first query
   * would pass the `dateRange` row and fail the other two.
   */
  it.each(["dateRange", "stats", "series"] as const)(
    "renders the error treatment when %s fails, with no spinner left",
    async (failing) => {
      behaviour[failing] = async () => {
        throw new Error("UNAUTHORIZED");
      };

      renderDashboard();

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("We could not load the dashboard.");
      expect(spinner()).not.toBeInTheDocument();
    },
  );

  it("retries all three, since the reader saw one dashboard not appear", async () => {
    behaviour.stats = async () => {
      throw new Error("boom");
    };

    renderDashboard();
    await screen.findByRole("alert");

    const before = {
      dateRange: callCount(DATE_RANGE_PATH),
      stats: callCount(STATS_PATH),
    };
    behaviour = resolving();

    await act(async () => {
      screen.getByRole("button", { name: "Try again" }).click();
    });

    await waitFor(() =>
      expect(screen.getByText("line chart")).toBeInTheDocument(),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // All three, not just the one that failed - `combineQueryStates.retry`.
    expect(callCount(DATE_RANGE_PATH)).toBeGreaterThan(before.dateRange);
    expect(callCount(STATS_PATH)).toBeGreaterThan(before.stats);
  });

  /**
   * The control, and the mutation test for the cases above: a component
   * rendering `QueryError` unconditionally passes every error assertion and
   * fails this one.
   */
  it("control: resolving queries render the dashboard and no error", async () => {
    renderDashboard();

    await waitFor(() =>
      expect(screen.getByText("Download Data")).toBeInTheDocument(),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(spinner()).not.toBeInTheDocument();
  });

  it("hands the supply chart and its table the rows `getDashboardStats` returned", async () => {
    renderDashboard();

    expect(
      await screen.findByText("supply chart with 2 rows"),
    ).toBeInTheDocument();
    expect(screen.getByText("supply table with 2 rows")).toBeInTheDocument();
  });

  it("hands the weekday chart and its table what `getDashboardStats` returned", async () => {
    renderDashboard();

    expect(
      await screen.findByText(
        "weekday chart with 7 days, 1 stranded, 5 unspecified riders",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("weekday table with 7 days")).toBeInTheDocument();
  });

  it("control: shows the spinner while a fetch is still in flight", () => {
    behaviour.stats = () => new Promise(() => undefined);

    renderDashboard();

    expect(spinner()).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  /**
   * The case the `hasData` term exists for, and the one most easily broken by
   * counting the series query unconditionally. With an empty database
   * `dateRange` resolves with null bounds, the effect never sets `queryRange`,
   * and the series query stays gated for good - so counting it would be a
   * permanent spinner rather than an empty dashboard.
   */
  it("settles on an empty database, where the series query never runs", async () => {
    behaviour.dateRange = async () => ({ minDate: null, maxDate: null });

    renderDashboard();

    await waitFor(() =>
      expect(screen.getByText("Download Data")).toBeInTheDocument(),
    );
    expect(spinner()).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(callCount(SERIES_PATH)).toBe(0);
  });
});

/**
 * The "Download Data" button zips the seven legacy CSVs - `buildLineChartCSV`,
 * `buildUserCountsCSV`, `buildDaysFrequencyCSV`, `buildQuickStatsCSV`,
 * `buildSupplyByCityCSV`, `buildRequestFunnelCSV` and `buildDaysByWeekdayCSV`,
 * under their old names, from the builders `adminDashboardCsv.test.ts` pins -
 * and, since SCRUM-829, five files beside them: the campaign weekly, daily
 * and current-state files, `metric_definitions.csv` and `export_manifest.csv`.
 * This renders the real component against mocked queries, clicks the button,
 * and checks each `zip.file(...)` call against the same builder called
 * directly on the fixture: the wiring, not the formatting.
 */
describe("AdminData's Download Data button", () => {
  const download = async () => {
    renderDashboard();
    const button = await screen.findByRole("button", {
      name: "Download Data",
    });
    await act(async () => {
      button.click();
    });
  };

  const fileNamed = (pattern: RegExp): string => {
    const call = mockZipFile.mock.calls.find(([name]) => pattern.test(name));
    if (!call) throw new Error(`no zip file matching ${pattern}`);
    return call[1];
  };

  it("zips the seven legacy CSVs exactly as the legacy builders write them", async () => {
    await download();
    await waitFor(() => expect(mockSaveAs).toHaveBeenCalledTimes(1));

    const expectedQuickStatsCSV = buildQuickStatsCSV({
      totalConversationCount: STATS.conversations.totalConversationCount,
      totalWithMsgCount: STATS.conversations.totalWithMsgCount,
      avgConvWithMsg: STATS.conversations.avgConvWithMsg,
      avgMsg: STATS.conversations.avgMsg,
      groupCount: STATS.groups.groupCount,
      percentDriversInGroup: percentOf(
        STATS.groups.driversInGroup,
        STATS.groups.totalDrivers,
      ),
      percentRidersInGroup: percentOf(
        STATS.groups.ridersInGroup,
        STATS.groups.totalRiders,
      ),
      averageRidersPerGroup: averagePerGroup(
        STATS.groups.ridersInGroup,
        STATS.groups.groupCount,
      ),
    });

    expect(mockZipFile).toHaveBeenCalledWith(
      expect.stringMatching(/^line_chart_.*\.csv$/),
      buildLineChartCSV(LEGACY_SERIES),
    );
    expect(mockZipFile).toHaveBeenCalledWith(
      expect.stringMatching(/^user_counts_.*\.csv$/),
      buildUserCountsCSV(STATS.userCounts),
    );
    expect(mockZipFile).toHaveBeenCalledWith(
      expect.stringMatching(/^days_frequency_.*\.csv$/),
      buildDaysFrequencyCSV(STATS.daysFrequency),
    );
    expect(mockZipFile).toHaveBeenCalledWith(
      expect.stringMatching(/^quick_stats_.*\.csv$/),
      expectedQuickStatsCSV,
    );
    expect(mockZipFile).toHaveBeenCalledWith(
      expect.stringMatching(/^request_funnel_.*\.csv$/),
      buildRequestFunnelCSV(STATS.requestFunnel),
    );
    expect(mockZipFile).toHaveBeenCalledWith(
      expect.stringMatching(/^supply_by_city_.*\.csv$/),
      buildSupplyByCityCSV(STATS.supplyByCity),
    );
    expect(mockZipFile).toHaveBeenCalledWith(
      expect.stringMatching(/^days_by_weekday_.*\.csv$/),
      buildDaysByWeekdayCSV(STATS.daysByWeekday),
    );

    // Each legacy name is still `<stem>_<date>.csv`, unchanged.
    const legacyNames = mockZipFile.mock.calls
      .map(([name]) => name as string)
      .filter((name) => !/^(campaign_|metric_|export_)/.test(name));
    expect(legacyNames).toHaveLength(7);
    for (const name of legacyNames) {
      expect(name).toMatch(/^[a-z_]+_\d+_\d+_\d+\.csv$/);
    }

    expect(mockSaveAs).toHaveBeenCalledWith(
      "zip-blob-content",
      expect.stringMatching(/^all_data_.*_\d{6}\.zip$/),
    );
  });

  it("adds the campaign files, the definitions and the manifest beside them", async () => {
    await download();
    await waitFor(() => expect(mockSaveAs).toHaveBeenCalledTimes(1));

    expect(fileNamed(/^campaign_weekly_series\.csv$/)).toBe(
      buildCampaignWeeklyCSV(CAMPAIGN_EXPORT.series),
    );
    expect(fileNamed(/^campaign_daily_series\.csv$/)).toBe(
      buildCampaignDailyCSV(CAMPAIGN_EXPORT.series),
    );
    expect(fileNamed(/^campaign_current_state\.csv$/)).toBe(
      buildCampaignCurrentStateCSV(CAMPAIGN_EXPORT),
    );
    expect(fileNamed(/^metric_definitions\.csv$/)).toBe(
      buildMetricDefinitionsCSV(),
    );
    expect(mockZipFile).toHaveBeenCalledTimes(12);
  });

  it("records every file's definitions and collection time in the manifest", async () => {
    await download();
    await waitFor(() => expect(mockSaveAs).toHaveBeenCalledTimes(1));

    const manifest = fileNamed(/^export_manifest\.csv$/).split("\n");
    const zipped = mockZipFile.mock.calls
      .map(([name]) => name as string)
      .filter((name) => name !== "export_manifest.csv");
    // A row per other file, keyed by its exact name in the zip.
    expect(
      manifest
        .slice(1)
        .map((row) => row.split(",")[0])
        .sort(),
    ).toEqual(zipped.sort());

    const row = (pattern: RegExp) =>
      manifest.find((line) => pattern.test(line.split(",")[0]))!.split(",");
    // The campaign files: shared definitions, the server's capture time, the range.
    expect(row(/^campaign_weekly_series/)).toEqual(
      expect.arrayContaining([
        "shared",
        "1",
        CAMPAIGN_EXPORT.metadata.capturedAt,
        "2026-01-05 to 2026-02-03",
      ]),
    );
    // A legacy snapshot: legacy definitions, read when the dashboard loaded,
    // and no date range, because none applies to it.
    const userCounts = row(/^user_counts_/);
    expect(userCounts[2]).toBe("legacy");
    expect(userCounts[4]).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    expect(userCounts[6]).toBe("not applicable");
  });

  it("reads every file fresh at the click, and nothing for the export before it", async () => {
    renderDashboard();
    await screen.findByRole("button", { name: "Download Data" });

    // Nothing in the export is fetched until the button is pressed.
    expect(callCount(LEGACY_SERIES_PATH)).toBe(0);
    expect(callCount(EXPORT_PATH)).toBe(0);
    const statsReadsOnLoad = callCount(STATS_PATH);

    await act(async () => {
      screen.getByRole("button", { name: "Download Data" }).click();
    });
    await waitFor(() => expect(mockSaveAs).toHaveBeenCalledTimes(1));

    const range = expectedInitialRange();
    expect(trpcSpies(EXPORT_PATH).queryFn).toHaveBeenCalledWith(
      range,
      expect.anything(),
    );
    // The legacy file covers the same weeks, as the instants its own
    // procedure takes.
    expect(trpcSpies(LEGACY_SERIES_PATH).queryFn).toHaveBeenCalledWith(
      {
        start: zoneMidnight(range.startDate),
        end: zoneMidnight(range.endDate),
      },
      expect.anything(),
    );

    // The legacy snapshot files are read again at the click, not taken
    // from the page-load cache.
    expect(callCount(STATS_PATH)).toBe(statsReadsOnLoad + 1);

    // A second export goes back to the server rather than the cache.
    await act(async () => {
      screen.getByRole("button", { name: "Download Data" }).click();
    });
    await waitFor(() => expect(mockSaveAs).toHaveBeenCalledTimes(2));
    expect(callCount(EXPORT_PATH)).toBe(2);
  });

  it("says so and saves nothing when the export cannot be read", async () => {
    behaviour.campaignExport = async () => {
      throw new Error("UNAUTHORIZED");
    };

    await download();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The export could not be prepared.",
    );
    expect(mockSaveAs).not.toHaveBeenCalled();
    // The dashboard itself is still there.
    expect(
      screen.getByRole("button", { name: "Download Data" }),
    ).toBeInTheDocument();
  });
});

/**
 * SCRUM-829: the range must not look as though it filters the snapshots.
 * The slider sits inside the historical panel with the chart, and the
 * snapshots sit under their own heading that says the range does not touch
 * them and when they were read.
 */
describe("AdminData's historical and current-state sections", () => {
  it("asks the chart for the latest 52 weeks on load", async () => {
    renderDashboard();
    await screen.findByText("line chart");

    expect(trpcSpies(SERIES_PATH).queryFn).toHaveBeenCalledWith(
      expectedInitialRange(),
      expect.anything(),
    );
  });

  it("keeps the slider and the chart together, in the historical panel", async () => {
    renderDashboard();
    const historical = await screen.findByRole("region", {
      name: "Historical: growth over time",
    });

    expect(within(historical).getAllByRole("slider")).toHaveLength(2);
    expect(within(historical).getByText("line chart")).toBeInTheDocument();
    expect(historical).toHaveTextContent(
      /date range applies only to this chart/,
    );
  });

  it("puts every snapshot under a heading that says the range does not affect it", async () => {
    renderDashboard();
    const current = await screen.findByRole("region", {
      name: "Current snapshot",
    });

    expect(current).toHaveTextContent(/not affected by the date range/);
    expect(current).toHaveTextContent(/legacy definitions/);
    expect(current).toHaveTextContent(/^Current snapshotAs of /);
    for (const text of [
      "user counts chart",
      "days chart",
      "weekday table with 7 days",
      "supply chart with 2 rows",
    ]) {
      expect(within(current).getByText(text)).toBeInTheDocument();
    }
    expect(within(current).queryAllByRole("slider")).toHaveLength(0);
  });
});

/**
 * SCRUM-813: the date-range slider is the one block on `/admin` that cancels
 * the mousedown default, and with it text selection. Everything else stays
 * copyable.
 *
 * jsdom has no selection model, so this asserts `defaultPrevented`, the
 * browser-facing signal that stops a drag from starting a selection. That the
 * signal does stop one in Safari was measured in Chromium and WebKit against
 * the real slider, and recorded on the ticket. So were the handle's focus and
 * arrow keys afterwards, which jsdom cannot show: the slider's own refocus does
 * not run here even without the handler.
 *
 * The handle and the track are the real antd elements, and that is the point.
 * Each one stops propagation on its own mousedown, so a handler that listened
 * in the bubble phase would never see either.
 */
describe("AdminData's date-range slider and text selection", () => {
  const mouseDownPrevented = (target: Element) => {
    const event = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
    });
    // The slider sets drag state on mousedown.
    act(() => {
      target.dispatchEvent(event);
    });
    return event.defaultPrevented;
  };

  it("cancels the mousedown default on a handle, so dragging it cannot select text", async () => {
    renderDashboard();

    const [start] = await screen.findAllByRole("slider");
    expect(mouseDownPrevented(start!)).toBe(true);
  });

  it("cancels the mousedown default on the draggable track too", async () => {
    const { container } = renderDashboard();

    await screen.findAllByRole("slider");
    const track = container.querySelector(".ant-slider-track");
    expect(track).not.toBeNull();
    expect(mouseDownPrevented(track!)).toBe(true);
  });

  /**
   * The mutation test for the two above: a handler on the page root, or one
   * that cancelled every mousedown, would pass them and fail this.
   */
  it("control: a mousedown elsewhere on the dashboard keeps its default", async () => {
    renderDashboard();

    const button = await screen.findByRole("button", {
      name: "Download Data",
    });
    expect(mouseDownPrevented(button)).toBe(false);
  });
});
