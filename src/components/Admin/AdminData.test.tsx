/**
 * `AdminData`: which of the three dashboard queries failed, and what the
 * three export buttons download once they have all settled.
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
import { buildCsvExportFiles, exportStamp } from "../../utils/adminExportFiles";
import {
  defaultSelection,
  rangeForSelection,
  weekAxis,
} from "../../utils/campaignWeekRange";
import type {
  AdminCampaignExport,
  AdminCampaignSeries,
  AdminReportDataset,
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
/** Fetched only by the export buttons: everything one download holds (SCRUM-832). */
const REPORT_PATH = "user.admin.getReportDataset";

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
    "user.admin.getReportDataset": {
      query: (input: unknown) => behaviour.reportDataset(input),
    },
  }),
);

// The PDF builders need the fonts; their own suites render them. Here they
// are the lazily imported module the two PDF buttons and the complete data
// package reach.
const PDF_BLOB = "pdf-blob-content";
const EXECUTIVE_BLOB = "executive-pdf-blob-content";
const mockBuildReportPdf = jest.fn();
const mockBuildExecutiveReportPdf = jest.fn();
jest.mock("../../utils/adminReportBuild", () => ({
  __esModule: true,
  buildDetailedReportPdf: (...args: unknown[]) => mockBuildReportPdf(...args),
  buildExecutiveReportPdf: (...args: unknown[]) =>
    mockBuildExecutiveReportPdf(...args),
}));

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

/** What `getReportDataset` returns: one read of everything an export holds. */
const REPORT_DATASET = {
  collectedAt: CAMPAIGN_EXPORT.metadata.capturedAt,
  campaign: CAMPAIGN_EXPORT,
  legacyStats: STATS,
  legacySeries: LEGACY_SERIES,
} as unknown as AdminReportDataset;

const resolving = () => ({
  dateRange: async () => ({ minDate: MIN_DATE, maxDate: MAX_DATE }),
  stats: async () => STATS,
  series: async () => CAMPAIGN_SERIES,
  reportDataset: async () => REPORT_DATASET,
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
  mockBuildReportPdf.mockReset();
  mockBuildReportPdf.mockResolvedValue(PDF_BLOB);
  mockBuildExecutiveReportPdf.mockReset();
  mockBuildExecutiveReportPdf.mockResolvedValue(EXECUTIVE_BLOB);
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
      expect(screen.getByText("CSV data")).toBeInTheDocument(),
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
      expect(screen.getByText("CSV data")).toBeInTheDocument(),
    );
    expect(spinner()).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(callCount(SERIES_PATH)).toBe(0);
  });
});

/**
 * The four downloads (SCRUM-832, SCRUM-839, SCRUM-840). Each fetches one
 * fresh dataset from `getReportDataset` and builds from it: "Executive
 * report" the summary PDF alone, "Detailed analytics report" (the PDF once
 * labelled "PDF report") alone, "CSV data" the twelve CSVs the export has
 * always held, "Complete data package" (once "Download all") the CSVs and
 * both PDFs in one zip.
 * This renders the real component against mocked queries and checks the
 * wiring: what was fetched, which files went into which zip, and what was
 * saved. The CSVs' contents are `buildCsvExportFiles`'s, pinned in
 * `adminExportFiles.test.ts`; the PDF builders are stubbed here and tested
 * in `executive.test.ts` and `detailed.test.ts`.
 */
const EXPORT_BUTTON_NAMES = [
  "Executive report",
  "Detailed analytics report",
  "CSV data",
  "Complete data package",
];

describe("AdminData's four downloads", () => {
  const click = async (name: string) => {
    renderDashboard();
    const button = await screen.findByRole("button", { name });
    await act(async () => {
      button.click();
    });
  };

  const zipped = () => mockZipFile.mock.calls.map(([name]) => name as string);

  const fileNamed = (pattern: RegExp): string => {
    const call = mockZipFile.mock.calls.find(([name]) => pattern.test(name));
    if (!call) throw new Error(`no zip file matching ${pattern}`);
    return call[1];
  };

  it("shows the four buttons, and fetches nothing for an export before a click", async () => {
    renderDashboard();
    for (const name of EXPORT_BUTTON_NAMES) {
      expect(await screen.findByRole("button", { name })).toBeEnabled();
    }
    // The old labels are gone, not kept beside the new ones.
    for (const name of ["PDF report", "Download all"])
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    expect(callCount(REPORT_PATH)).toBe(0);
    expect(mockBuildReportPdf).not.toHaveBeenCalled();
    expect(mockBuildExecutiveReportPdf).not.toHaveBeenCalled();
  });

  it("Executive report: saves the Executive PDF built from the fetched dataset, and nothing else", async () => {
    await click("Executive report");
    await waitFor(() => expect(mockSaveAs).toHaveBeenCalledTimes(1));

    expect(mockBuildExecutiveReportPdf).toHaveBeenCalledWith(REPORT_DATASET);
    expect(mockBuildReportPdf).not.toHaveBeenCalled();
    expect(mockSaveAs).toHaveBeenCalledWith(
      EXECUTIVE_BLOB,
      expect.stringMatching(
        /^nucarpool_executive_report_\d{4}-\d{2}-\d{2}_\d{6}\.pdf$/,
      ),
    );
    expect(mockZipFile).not.toHaveBeenCalled();
    expect(callCount(REPORT_PATH)).toBe(1);
  });

  it("keeps CSV data available when the Executive report cannot be built", async () => {
    mockBuildExecutiveReportPdf.mockRejectedValueOnce(
      new Error("font fetch failed"),
    );

    await click("Executive report");

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't build the PDF. The CSV data is still available.",
    );
    expect(mockSaveAs).not.toHaveBeenCalled();
    await act(async () => {
      screen.getByRole("button", { name: "Try again" }).click();
    });
    await waitFor(() =>
      expect(mockSaveAs).toHaveBeenCalledWith(
        EXECUTIVE_BLOB,
        expect.any(String),
      ),
    );
    expect(mockBuildReportPdf).not.toHaveBeenCalled();
  });

  it("CSV data: zips the twelve CSVs built from one fresh dataset, under today's zip name", async () => {
    await click("CSV data");
    await waitFor(() => expect(mockSaveAs).toHaveBeenCalledTimes(1));

    expect(trpcSpies(REPORT_PATH).queryFn).toHaveBeenCalledWith(
      { range: expectedInitialRange(), legacySeries: true },
      expect.anything(),
    );
    const expected = buildCsvExportFiles(
      REPORT_DATASET,
      exportStamp(new Date()),
    );
    expect(zipped()).toEqual(expected.map((file) => file.name));
    for (const file of expected) {
      expect(fileNamed(new RegExp(`^${file.name}$`))).toBe(file.contents);
    }
    // The legacy names are still `<stem>_<date>.csv`, unchanged.
    expect(
      zipped().filter((name) => /^[a-z_]+_\d+_\d+_\d+\.csv$/.test(name)),
    ).toHaveLength(7);
    expect(mockSaveAs).toHaveBeenCalledWith(
      "zip-blob-content",
      expect.stringMatching(/^all_data_\d+_\d+_\d+_\d{6}\.zip$/),
    );
    // No PDF code is loaded for a CSV download.
    expect(mockBuildReportPdf).not.toHaveBeenCalled();
  });

  it("records one collection time for every file in the manifest", async () => {
    await click("CSV data");
    await waitFor(() => expect(mockSaveAs).toHaveBeenCalledTimes(1));

    const rows = fileNamed(/^export_manifest\.csv$/)
      .split("\n")
      .slice(1)
      .map((row) => row.split(","));
    expect(rows).toHaveLength(11);
    expect(new Set(rows.map((row) => row[4]))).toEqual(
      new Set([REPORT_DATASET.collectedAt]),
    );
  });

  it("Detailed analytics report: saves the PDF built from the fetched dataset under its unchanged name, and nothing else", async () => {
    await click("Detailed analytics report");
    await waitFor(() => expect(mockSaveAs).toHaveBeenCalledTimes(1));

    expect(mockBuildReportPdf).toHaveBeenCalledWith(REPORT_DATASET);
    expect(mockBuildExecutiveReportPdf).not.toHaveBeenCalled();
    expect(mockSaveAs).toHaveBeenCalledWith(
      PDF_BLOB,
      expect.stringMatching(
        /^nucarpool_analytics_report_\d{4}-\d{2}-\d{2}_\d{6}\.pdf$/,
      ),
    );
    expect(mockZipFile).not.toHaveBeenCalled();
    expect(callCount(REPORT_PATH)).toBe(1);
  });

  it("Complete data package: one fetch, the CSVs and both PDFs from it in one zip, and a manifest row for each PDF", async () => {
    await click("Complete data package");
    await waitFor(() => expect(mockSaveAs).toHaveBeenCalledTimes(1));

    // One read, and both PDFs built from that very object.
    expect(callCount(REPORT_PATH)).toBe(1);
    expect(mockBuildReportPdf).toHaveBeenCalledTimes(1);
    expect(mockBuildExecutiveReportPdf).toHaveBeenCalledTimes(1);
    expect(mockBuildReportPdf.mock.calls[0][0]).toBe(
      mockBuildExecutiveReportPdf.mock.calls[0][0],
    );
    expect(mockBuildReportPdf).toHaveBeenCalledWith(REPORT_DATASET);

    const pdfs = zipped().filter((name) => name.endsWith(".pdf"));
    expect(pdfs).toHaveLength(2);
    const detailed = pdfs.find((name) =>
      /^nucarpool_analytics_report_\d{4}-\d{2}-\d{2}_\d{6}\.pdf$/.test(name),
    )!;
    const executive = pdfs.find((name) =>
      /^nucarpool_executive_report_\d{4}-\d{2}-\d{2}_\d{6}\.pdf$/.test(name),
    )!;
    expect(mockZipFile).toHaveBeenCalledWith(detailed, PDF_BLOB);
    expect(mockZipFile).toHaveBeenCalledWith(executive, EXECUTIVE_BLOB);
    // Twelve CSVs and two PDFs; the CSVs are exactly "CSV data"'s names.
    expect(zipped()).toHaveLength(14);
    expect(zipped().filter((name) => name.endsWith(".csv"))).toEqual(
      buildCsvExportFiles(REPORT_DATASET, exportStamp(new Date())).map(
        (file) => file.name,
      ),
    );
    const manifest = fileNamed(/^export_manifest\.csv$/);
    expect(manifest).toContain(detailed);
    expect(manifest).toContain(executive);
    expect(mockSaveAs).toHaveBeenCalledWith(
      "zip-blob-content",
      expect.stringMatching(
        /^nucarpool_analytics_\d{4}-\d{2}-\d{2}_\d{6}\.zip$/,
      ),
    );
  });

  it("reads fresh at every click rather than from the cache", async () => {
    await click("CSV data");
    await waitFor(() => expect(mockSaveAs).toHaveBeenCalledTimes(1));
    await act(async () => {
      screen.getByRole("button", { name: "CSV data" }).click();
    });
    await waitFor(() => expect(mockSaveAs).toHaveBeenCalledTimes(2));
    expect(callCount(REPORT_PATH)).toBe(2);
  });

  it("asks for no legacy series on an empty database, over today alone", async () => {
    behaviour.dateRange = async () => ({ minDate: null, maxDate: null });
    await click("CSV data");
    await waitFor(() => expect(mockSaveAs).toHaveBeenCalledTimes(1));

    const [input] = trpcSpies(REPORT_PATH).queryFn.mock.calls[0];
    expect(input).toMatchObject({ legacySeries: false });
    const { range } = input as {
      range: { startDate: string; endDate: string };
    };
    expect(range.startDate).toBe(range.endDate);
  });

  it("says so and saves nothing when the dataset cannot be read", async () => {
    behaviour.reportDataset = async () => {
      throw new Error("UNAUTHORIZED");
    };

    await click("Complete data package");

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The export could not be prepared.",
    );
    expect(mockSaveAs).not.toHaveBeenCalled();
    expect(mockBuildReportPdf).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "CSV data" })).toBeEnabled();
  });

  it("keeps CSV data available when the PDF cannot be built, and retries the PDF", async () => {
    mockBuildReportPdf.mockRejectedValueOnce(new Error("font fetch failed"));

    await click("Detailed analytics report");

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't build the PDF. The CSV data is still available.",
    );
    expect(mockSaveAs).not.toHaveBeenCalled();

    await act(async () => {
      screen.getByRole("button", { name: "Try again" }).click();
    });
    await waitFor(() =>
      expect(mockSaveAs).toHaveBeenCalledWith(PDF_BLOB, expect.any(String)),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await act(async () => {
      screen.getByRole("button", { name: "CSV data" }).click();
    });
    await waitFor(() => expect(mockSaveAs).toHaveBeenCalledTimes(2));
  });

  it("disables all four while an export runs, and says what it is doing", async () => {
    let release: (value: unknown) => void = () => {};
    behaviour.reportDataset = () =>
      new Promise((resolve) => {
        release = () => resolve(REPORT_DATASET);
      });

    await click("Detailed analytics report");

    expect(await screen.findByText("Collecting data…")).toBeInTheDocument();
    for (const name of EXPORT_BUTTON_NAMES) {
      expect(screen.getByRole("button", { name })).toBeDisabled();
    }
    await act(async () => {
      release(undefined);
    });
    await waitFor(() => expect(mockSaveAs).toHaveBeenCalledTimes(1));
    expect(
      screen.getByRole("button", { name: "Detailed analytics report" }),
    ).toBeEnabled();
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
      name: "CSV data",
    });
    expect(mouseDownPrevented(button)).toBe(false);
  });
});
