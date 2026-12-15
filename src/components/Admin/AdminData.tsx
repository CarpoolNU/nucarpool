import React, { useEffect, useMemo, useState } from "react";
import Spinner from "../Spinner";
import { QueryError } from "../QueryError";
import {
  HELD_QUERY_STATE,
  combineQueryStates,
  toQueryState,
} from "../../utils/queryState";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTRPC } from "../../utils/trpc";
import BarChartUserCounts from "./BarChartUserCounts";
import LineChartCount from "./LineChartCount";
import BarChartDaysFrequency from "./BarChartDaysFrequency";
import BarChartDaysByWeekday from "./BarChartDaysByWeekday";
import DaysByWeekdayTable from "./DaysByWeekdayTable";
import BarChartSupplyByCity from "./BarChartSupplyByCity";
import SupplyByCityTable from "./SupplyByCityTable";
import QuickStats from "./QuickStats";
import RequestFunnelChart from "./RequestFunnelChart";
import { format } from "date-fns";
import { ConfigProvider, Slider } from "antd";
import JSZip from "jszip";
import { saveAs } from "file-saver";
import useIsHydrated from "../../utils/useIsHydrated";
import { averagePerGroup, percentOf } from "../../utils/adminQuickStats";
import {
  allZipName,
  buildCsvExportFiles,
  type CsvFile,
  csvZipName,
  executiveReportPdfManifestEntry,
  executiveReportPdfName,
  exportStamp,
  reportPdfManifestEntry,
  reportPdfName,
} from "../../utils/adminExportFiles";
import type { AdminReportDataset } from "../../utils/types";
import {
  clampSelection,
  defaultSelection,
  MAX_CHART_WEEKS,
  mondayAt,
  rangeForSelection,
  weekAxis,
  type WeekSelection,
} from "../../utils/campaignWeekRange";
import { easternDateOf } from "../../server/analytics/easternCalendar";

/**
 * Which of the Data-tab downloads was asked for (SCRUM-832). The Executive
 * report is SCRUM-839; "Detailed analytics report" is the PDF that was
 * labelled "PDF report", under the same file name. "Complete data package"
 * was "Download all" until SCRUM-840 put both PDFs in it.
 */
type ExportKind = "executive" | "pdf" | "csv" | "all";

const EXPORT_BUTTONS: { kind: ExportKind; label: string }[] = [
  { kind: "executive", label: "Executive report" },
  { kind: "pdf", label: "Detailed analytics report" },
  { kind: "csv", label: "CSV data" },
  { kind: "all", label: "Complete data package" },
];

/**
 * Where an export is. A failure says which stage failed: collecting is the
 * network or the server, building is the PDF (fonts, charts, layout), and a
 * PDF that cannot be built leaves the CSV download working.
 */
type ExportState =
  | { status: "idle" }
  | { status: "collecting" | "building"; kind: ExportKind }
  | {
      status: "failed";
      stage: "collect" | "build";
      kind: ExportKind;
      message?: string;
    };

/**
 * The server's own words when it refuses the range, which tell the admin
 * what to change; anything else gets the generic message.
 */
const rangeErrorMessage = (error: unknown): string | undefined => {
  const data = (error as { data?: { code?: string } } | null)?.data;
  return data?.code === "BAD_REQUEST" && error instanceof Error
    ? error.message
    : undefined;
};

/** Zips the files (and the PDFs, for the complete data package) and saves the zip. */
const saveZip = async (
  files: readonly CsvFile[],
  name: string,
  pdfs: readonly { name: string; contents: Blob }[] = [],
) => {
  const zip = new JSZip();
  for (const file of files) zip.file(file.name, file.contents);
  for (const pdf of pdfs) zip.file(pdf.name, pdf.contents);
  saveAs(await zip.generateAsync({ type: "blob" }), name);
};

/** "2026-12-07" as "Dec 07, 2026", read as a plain date so no zone shifts it. */
const calendarLabel = (calendarDate: string): string => {
  const [year, month, day] = calendarDate.split("-").map(Number);
  return format(new Date(year, month - 1, day), "MMM dd, yyyy");
};

/**
 * The admin dashboard.
 *
 * Every number here is aggregated by `user.admin` on the server, so moving
 * the slider narrows the query rather than re-filtering an already-transferred
 * dataset.
 *
 * **Two kinds of number, kept visibly apart** (SCRUM-829). The growth chart
 * is history: its own panel holds the date range, and the range changes
 * nothing else. Everything below it is a snapshot of now, under a heading that
 * says when it was read and that the range does not affect it. The chart uses
 * the shared campaign definitions (staff excluded, Monday-start Boston weeks);
 * the snapshots keep the dashboard's legacy definitions, and say so.
 */
function AdminData() {
  // Week indices on `axis`, not timestamps: see `campaignWeekRange.ts`.
  // What the slider currently shows, updated continuously while dragging.
  const [sliderRange, setSliderRange] = useState<WeekSelection | null>(null);
  // What the series query asks for, updated only when a drag finishes, so one
  // drag costs one request instead of one per pixel.
  const [queryRange, setQueryRange] = useState<WeekSelection | null>(null);
  // The clock the axis is built against, fixed for the life of the page so
  // the axis does not shift under the slider mid-drag. The server checks
  // every range against its own clock.
  const [mountedAt] = useState(() => new Date());
  const [exportState, setExportState] = useState<ExportState>({
    status: "idle",
  });
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  /*
   * The same deferral `UserManagement` carries, and here it is precaution
   * rather than a fix.
   *
   * On a phone, `/admin`'s hydration pass renders the desktop dashboard once
   * before `AdminMobileNotice` replaces it, and React Query subscribes in a
   * passive effect that runs before React's corrective re-render - so any
   * query mounted on that pass really goes out and is then discarded. Today
   * this component is not on it: `admin.tsx` defaults `option` to
   * `"management"`, so the pass mounts `UserManagement` and reaching this one
   * takes a sidebar click, by which point hydration is long done and
   * `isHydrated` is already `true`. These three gates are therefore no-ops as
   * the page stands.
   *
   * They are here because the thing keeping them no-ops is a default value.
   * Changing `option`'s default would move three more queries - one of them
   * the dashboard series - onto the discarded pass, silently, with nothing
   * failing. See `UserManagement.tsx` for why the condition carries no
   * viewport term.
   */
  const isHydrated = useIsHydrated();

  const dateRangeQuery = useQuery(
    trpc.user.admin.getDateRange.queryOptions(undefined, {
      enabled: isHydrated,
    }),
  );
  const { data: dateRange } = dateRangeQuery;
  const statsQuery = useQuery(
    trpc.user.admin.getDashboardStats.queryOptions(undefined, {
      enabled: isHydrated,
    }),
  );
  const { data: stats } = statsQuery;
  const hasData = !!dateRange?.minDate && !!dateRange?.maxDate;
  const minDate = dateRange?.minDate ?? null;
  const axis = useMemo(
    () => (minDate ? weekAxis(minDate, mountedAt) : null),
    // The time, not the object: a refetch hands back a new `Date` for the
    // same instant, and must not reset the admin's selection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [minDate?.getTime(), mountedAt],
  );
  const campaignRange =
    axis && queryRange ? rangeForSelection(axis, queryRange, mountedAt) : null;

  const seriesQuery = useQuery(
    trpc.user.admin.getCampaignSeries.queryOptions(
      campaignRange ?? { startDate: "", endDate: "" },
      { enabled: isHydrated && campaignRange !== null },
    ),
  );
  const { data: series } = seriesQuery;

  useEffect(() => {
    if (!axis) {
      return;
    }
    const initial = defaultSelection(axis);
    setSliderRange(initial);
    setQueryRange(initial);
  }, [axis]);

  /*
   * "One of these three failed" and "one of these three has not arrived" used
   * to be the same spinner, so any failure here was a dashboard that never
   * appeared - and for an ADMIN or MANAGER whose session had lapsed, that was
   * the whole page.
   *
   * `combineQueryStates` gives failure priority over loading across all three
   * and retries all three, because from the reader's side this is one
   * dashboard that did not appear rather than three requests.
   *
   * The series query is counted only when there is data to chart. With an
   * empty database `dateRange` resolves with null bounds, the effect above
   * never sets `queryRange`, and the query therefore stays gated for good -
   * counting it would be a permanent load. `HELD_QUERY_STATE` covers the gated
   * spells that *are* temporary, since React Query reads a disabled query as
   * `ready`: the hydration pass for all three, and the wait for the slider
   * bounds for the series.
   */
  const dashboardState = combineQueryStates(
    isHydrated ? toQueryState(dateRangeQuery) : HELD_QUERY_STATE,
    isHydrated ? toQueryState(statsQuery) : HELD_QUERY_STATE,
    ...(hasData
      ? [
          isHydrated && campaignRange !== null
            ? toQueryState(seriesQuery)
            : HELD_QUERY_STATE,
        ]
      : []),
  );

  if (dashboardState.status === "error") {
    return (
      <QueryError
        variant="page"
        subject="the dashboard"
        onRetry={dashboardState.retry}
      />
    );
  }

  /*
   * The data checks stay alongside the status, and not only for narrowing:
   * `sliderRange` is local state set by the effect above, so it is one tick
   * behind `dateRange` arriving and is nothing a query state can report.
   */
  if (
    dashboardState.status === "loading" ||
    !dateRange ||
    !stats ||
    (hasData && (!sliderRange || !axis))
  ) {
    return <Spinner />;
  }

  const [rangeStart, rangeEnd] = sliderRange ?? [0, 0];
  const shownRange =
    axis && sliderRange
      ? rangeForSelection(axis, sliderRange, mountedAt)
      : null;

  const { riderDayCount, driverDayCount } = stats.daysFrequency;
  const { totalConversationCount, totalWithMsgCount, avgConvWithMsg, avgMsg } =
    stats.conversations;
  const {
    groupCount,
    driversInGroup,
    ridersInGroup,
    totalDrivers,
    totalRiders,
  } = stats.groups;
  const {
    totalAO,
    totalANO,
    totalIO,
    totalINO,
    driverAO,
    driverANO,
    driverIO,
    driverINO,
    riderAO,
    riderANO,
    riderIO,
    riderINO,
    viewerAO,
    viewerANO,
    viewerIO,
    viewerINO,
  } = stats.userCounts;

  const percentDriversInGroup = percentOf(driversInGroup, totalDrivers);
  const percentRidersInGroup = percentOf(ridersInGroup, totalRiders);
  const averageRidersPerGroup = averagePerGroup(ridersInGroup, groupCount);

  const formatter = (value?: number) =>
    axis && value !== undefined
      ? `Week of ${calendarLabel(mondayAt(axis, value))}`
      : "";

  /*
   * Four downloads, one read (SCRUM-832, SCRUM-839, SCRUM-840). Whichever
   * button is pressed, the dataset is fetched once, fresh, from
   * `getReportDataset`, which reads the campaign series and current state and
   * the dashboard's legacy snapshot and series in one server transaction.
   * Every CSV and each PDF are then built from that one object, so a number
   * in either PDF cannot differ from its CSV cell, and `export_manifest.csv`
   * records one collection time. The complete data package builds both PDFs
   * from it, with no second read.
   *
   * The fetch skips the cache: an export must say when its numbers were
   * read, and a cached answer would carry an older time than the click. So
   * the files can differ from the charts on screen if the data changed since
   * the page loaded; the manifest's time is the files' time.
   *
   * The PDF code, jsPDF and the fonts load only here, through `import()`,
   * so a plain visit to `/admin` downloads none of them. A PDF that fails
   * to build says so and leaves "CSV data" usable.
   */
  const runExport = async (kind: ExportKind) => {
    setExportState({ status: "collecting", kind });
    const today = easternDateOf(new Date());
    // With no data there is no slider, so no range; the export still
    // carries today's snapshot, over a one-day series, and the legacy
    // `line_chart` file is then its header row alone, as it always was.
    const range = campaignRange ?? { startDate: today, endDate: today };

    let dataset: AdminReportDataset;
    try {
      dataset = await queryClient.fetchQuery(
        trpc.user.admin.getReportDataset.queryOptions(
          { range, legacySeries: campaignRange !== null },
          { staleTime: 0 },
        ),
      );
    } catch (error) {
      setExportState({
        status: "failed",
        stage: "collect",
        kind,
        message: rangeErrorMessage(error),
      });
      return;
    }

    const stamp = exportStamp(new Date());
    try {
      if (kind === "csv") {
        await saveZip(buildCsvExportFiles(dataset, stamp), csvZipName(stamp));
        setExportState({ status: "idle" });
        return;
      }

      setExportState({ status: "building", kind });
      const { buildDetailedReportPdf, buildExecutiveReportPdf } =
        await import("../../utils/adminReportBuild");

      if (kind === "executive") {
        saveAs(
          await buildExecutiveReportPdf(dataset),
          executiveReportPdfName(stamp),
        );
      } else if (kind === "pdf") {
        saveAs(await buildDetailedReportPdf(dataset), reportPdfName(stamp));
      } else {
        const executive = await buildExecutiveReportPdf(dataset);
        const detailed = await buildDetailedReportPdf(dataset);
        await saveZip(
          buildCsvExportFiles(dataset, stamp, [
            executiveReportPdfManifestEntry(dataset, stamp),
            reportPdfManifestEntry(dataset, stamp),
          ]),
          allZipName(stamp),
          [
            { name: executiveReportPdfName(stamp), contents: executive },
            { name: reportPdfName(stamp), contents: detailed },
          ],
        );
      }
      setExportState({ status: "idle" });
    } catch {
      setExportState({
        status: "failed",
        stage: kind === "csv" ? "collect" : "build",
        kind,
      });
    }
  };

  const busy =
    exportState.status === "collecting" || exportState.status === "building";

  return (
    /*
     * Padding and not a margin, because this box is `h-full` inside a parent
     * that is `overflow-hidden`. It cannot be both: `h-full` makes the scroll
     * port exactly as tall as the content row, and a top margin then pushes it
     * down, so the port's last 16px lands outside the row's clip and is
     * unreachable at *any* scroll position rather than merely below the fold.
     * Measured in Chromium at 16px at 1440x900 and at 667x582 alike, so this
     * is not a small-screen concern.
     *
     * Padding keeps the same 16px of visual gap - nothing here paints a
     * background, so the two are indistinguishable on screen - and
     * `box-sizing: border-box` charges it to the port's own height instead of
     * to the row's. `ADMIN_DATA_VERTICAL_SPACE_PX` is the 32px it takes out of
     * the row, and the console's height gate is derived from that figure.
     */
    <div className="h-full w-full overflow-y-auto py-4">
      <div className="flex h-full w-full flex-col space-y-4 px-8">
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-4">
            {EXPORT_BUTTONS.map(({ kind, label }) => (
              <button
                key={kind}
                onClick={() => runExport(kind)}
                disabled={busy}
                className="bg-northeastern-red self-start rounded px-4 py-2 font-bold text-white hover:bg-red-700"
              >
                {label}
              </button>
            ))}
            {exportState.status === "collecting" ? (
              <span className="font-montserrat text-sm">Collecting data…</span>
            ) : null}
            {exportState.status === "building" ? (
              <span className="font-montserrat text-sm">Building PDF…</span>
            ) : null}
          </div>
          {exportState.status === "failed" ? (
            <div className="flex items-center gap-4">
              <span role="alert" className="font-montserrat text-sm">
                {exportState.stage === "build"
                  ? "Couldn't build the PDF. The CSV data is still available."
                  : (exportState.message ??
                    "The export could not be prepared. Nothing was downloaded; try again.")}
              </span>
              <button
                onClick={() => runExport(exportState.kind)}
                className="font-montserrat text-sm font-bold underline"
              >
                Try again
              </button>
            </div>
          ) : null}
        </div>

        <section
          aria-labelledby="admin-historical-heading"
          className="flex w-full flex-col space-y-2 rounded border border-gray-300 p-4"
        >
          <h2
            id="admin-historical-heading"
            className="font-montserrat text-xl font-bold"
          >
            Historical: growth over time
          </h2>
          <p className="font-montserrat text-sm">
            Staff excluded, in Monday-start weeks (America/New_York). The date
            range applies only to this chart and to the campaign series in the
            export, and spans at most {MAX_CHART_WEEKS} weeks. Totals count from
            the beginning, so a week shows the same total in any range.
          </p>
          {/*
           * The one place on `/admin` that suppresses text selection, so the rest
           * of the console stays copyable (SCRUM-813; it used to be the page root).
           *
           * A drag on a handle or on the track never reaches the slider's own
           * mousedown `preventDefault`, because both stop propagation first. In
           * WebKit (Safari), a drag that then strays off the track highlights the
           * dates below and the text after them. Chromium happens not to.
           * Cancelling the default here, in the capture phase, stops that
           * selection before it starts in both engines. A non-selectable class
           * on this wrapper is not enough: in WebKit a selection begun inside it
           * still extends to the text after it.
           *
           * It costs the handle no focus. The slider focuses the moved handle
           * itself when the drag ends, and after a drag or a click the arrow keys
           * still move it. All of this was measured in Chromium and WebKit
           * against the real slider; see SCRUM-813. jsdom can show only the
           * cancelled default, which `AdminData.test.tsx` pins.
           */}
          <div
            className="w-full"
            onMouseDownCapture={(event) => event.preventDefault()}
          >
            <ConfigProvider
              theme={{
                token: {
                  fontFamily: "Montserrat",
                  fontSize: 16,
                  colorPrimary: "#C8102E",
                },
              }}
            >
              <Slider
                range={{ draggableTrack: true }}
                min={0}
                max={Math.max(0, (axis?.weekCount ?? 1) - 1)}
                value={[rangeStart, rangeEnd]}
                tooltip={{ formatter }}
                onChange={(next: number[]) =>
                  setSliderRange((previous) =>
                    clampSelection(next, previous ?? [rangeStart, rangeEnd]),
                  )
                }
                onChangeComplete={(next: number[]) =>
                  setQueryRange(
                    clampSelection(next, sliderRange ?? [rangeStart, rangeEnd]),
                  )
                }
                step={1}
              />
            </ConfigProvider>
            <div className="font-montserrat flex justify-between">
              <span>
                {shownRange ? calendarLabel(shownRange.startDate) : ""}
              </span>
              <span>{shownRange ? calendarLabel(shownRange.endDate) : ""}</span>
            </div>
          </div>
          <LineChartCount weekly={series?.weekly ?? []} />
        </section>

        <section
          aria-labelledby="admin-current-heading"
          className="flex w-full flex-col space-y-4"
        >
          <h2
            id="admin-current-heading"
            className="font-montserrat text-xl font-bold"
          >
            Current snapshot
          </h2>
          <p className="font-montserrat text-sm">
            As of{" "}
            {format(new Date(statsQuery.dataUpdatedAt), "MMM dd, yyyy h:mm a")}.
            These numbers describe the platform now and are not affected by the
            date range above. They use the dashboard&apos;s legacy definitions:
            every user with an email, staff included.
          </p>
          <QuickStats
            totalConversationCount={totalConversationCount}
            totalWithMsgCount={totalWithMsgCount}
            avgConvWithMsg={avgConvWithMsg}
            avgMsg={avgMsg}
            groupCount={groupCount}
            percentDriversInGroup={percentDriversInGroup}
            averageRidersPerGroup={averageRidersPerGroup}
            percentRidersInGroup={percentRidersInGroup}
          />
          <RequestFunnelChart funnel={stats.requestFunnel} />
          <BarChartUserCounts
            totalAO={totalAO}
            totalANO={totalANO}
            totalIO={totalIO}
            totalINO={totalINO}
            driverAO={driverAO}
            driverANO={driverANO}
            driverIO={driverIO}
            driverINO={driverINO}
            riderAO={riderAO}
            riderANO={riderANO}
            riderIO={riderIO}
            riderINO={riderINO}
            viewerAO={viewerAO}
            viewerANO={viewerANO}
            viewerIO={viewerIO}
            viewerINO={viewerINO}
          />
          <BarChartDaysFrequency
            riderDayCount={riderDayCount}
            driverDayCount={driverDayCount}
          />
          <BarChartDaysByWeekday daysByWeekday={stats.daysByWeekday} />
          <DaysByWeekdayTable daysByWeekday={stats.daysByWeekday} />
          <BarChartSupplyByCity supplyByCity={stats.supplyByCity} />
          <SupplyByCityTable supplyByCity={stats.supplyByCity} />
        </section>
      </div>
    </div>
  );
}

export default AdminData;
