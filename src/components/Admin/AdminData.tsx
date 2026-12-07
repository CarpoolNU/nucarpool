import React, { useEffect, useMemo, useState } from "react";
import Spinner from "../Spinner";
import { QueryError } from "../QueryError";
import {
  HELD_QUERY_STATE,
  combineQueryStates,
  toQueryState,
} from "../../utils/queryState";
import { trpc } from "../../utils/trpc";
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
  buildExportManifestCSV,
  buildMetricDefinitionsCSV,
  CAMPAIGN_FILE_NAMES,
  type ManifestEntry,
} from "../../utils/campaignExportCsv";
import {
  clampSelection,
  defaultSelection,
  MAX_CHART_WEEKS,
  mondayAt,
  rangeForSelection,
  weekAxis,
  type WeekSelection,
} from "../../utils/campaignWeekRange";
import {
  easternDateOf,
  zoneMidnight,
} from "../../server/analytics/easternCalendar";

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
  const [exportState, setExportState] = useState<"idle" | "busy" | "failed">(
    "idle",
  );
  const utils = trpc.useUtils();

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

  const dateRangeQuery = trpc.user.admin.getDateRange.useQuery(undefined, {
    enabled: isHydrated,
  });
  const { data: dateRange } = dateRangeQuery;
  const statsQuery = trpc.user.admin.getDashboardStats.useQuery(undefined, {
    enabled: isHydrated,
  });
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

  const seriesQuery = trpc.user.admin.getCampaignSeries.useQuery(
    campaignRange ?? { startDate: "", endDate: "" },
    { enabled: isHydrated && campaignRange !== null },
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
   * The zip: the seven legacy CSVs, built exactly as before so a spreadsheet
   * built on one keeps working, and five files beside them.
   *
   * Every file is read when the button is pressed, not taken from what the
   * page loaded with: the legacy snapshot is fetched again, beside the
   * legacy growth series for the selected weeks and the campaign export.
   * The campaign files come from one server transaction; the legacy files
   * are two further reads made at the same moment, not inside it.
   * `export_manifest.csv` records which is which and when each was read, and
   * `metric_definitions.csv` what every column means.
   *
   * All three fetches skip the cache: an export must say when its numbers
   * were read, and a cached answer would carry an older time than the click.
   * So the legacy files can differ from the charts on screen if the data
   * changed since the page loaded; the manifest's time is the files' time.
   */
  const handleDownloadData = async () => {
    setExportState("busy");
    try {
      const now = new Date();
      const today = easternDateOf(now);
      // With no data there is no slider, so no range; the export still
      // carries today's snapshot, over a one-day series.
      const range = campaignRange ?? { startDate: today, endDate: today };

      const legacyRequestedAt = new Date();
      const [fresh, legacySeries, campaign] = await Promise.all([
        utils.user.admin.getDashboardStats.fetch(undefined, { staleTime: 0 }),
        // Only once the slider exists, as before: with no data there is no
        // window, and the legacy file is then its header row alone.
        campaignRange
          ? utils.user.admin.getDashboardSeries.fetch(
              {
                start: zoneMidnight(range.startDate),
                end: zoneMidnight(range.endDate),
              },
              { staleTime: 0 },
            )
          : Promise.resolve(undefined),
        utils.user.admin.getCampaignExport.fetch(range, { staleTime: 0 }),
      ]);

      const zip = new JSZip();
      const dateRaw = new Date().toLocaleDateString();
      const date = dateRaw.replace(/\//g, "_");
      const legacy = (stem: string) => `${stem}_${date}.csv`;

      zip.file(legacy("line_chart"), buildLineChartCSV(legacySeries));
      zip.file(legacy("user_counts"), buildUserCountsCSV(fresh.userCounts));
      zip.file(
        legacy("days_frequency"),
        buildDaysFrequencyCSV(fresh.daysFrequency),
      );
      zip.file(
        legacy("days_by_weekday"),
        buildDaysByWeekdayCSV(fresh.daysByWeekday),
      );
      zip.file(
        legacy("request_funnel"),
        buildRequestFunnelCSV(fresh.requestFunnel),
      );
      zip.file(
        legacy("supply_by_city"),
        buildSupplyByCityCSV(fresh.supplyByCity),
      );
      zip.file(
        legacy("quick_stats"),
        buildQuickStatsCSV({
          ...fresh.conversations,
          groupCount: fresh.groups.groupCount,
          percentDriversInGroup: percentOf(
            fresh.groups.driversInGroup,
            fresh.groups.totalDrivers,
          ),
          percentRidersInGroup: percentOf(
            fresh.groups.ridersInGroup,
            fresh.groups.totalRiders,
          ),
          averageRidersPerGroup: averagePerGroup(
            fresh.groups.ridersInGroup,
            fresh.groups.groupCount,
          ),
        }),
      );

      zip.file(
        CAMPAIGN_FILE_NAMES.weekly,
        buildCampaignWeeklyCSV(campaign.series),
      );
      zip.file(
        CAMPAIGN_FILE_NAMES.daily,
        buildCampaignDailyCSV(campaign.series),
      );
      zip.file(
        CAMPAIGN_FILE_NAMES.current,
        buildCampaignCurrentStateCSV(campaign),
      );
      zip.file(CAMPAIGN_FILE_NAMES.definitions, buildMetricDefinitionsCSV());

      const snapshotAt = legacyRequestedAt.toISOString();
      const legacySnapshot = (
        stem: string,
        contents: string,
      ): ManifestEntry => ({
        file: legacy(stem),
        stem,
        definitions: "legacy",
        definitionsVersion: null,
        collectedAt: snapshotAt,
        dateRange: null,
        contents: `Current-state snapshot on legacy definitions (staff included), read when the export ran: ${contents}`,
      });
      const campaignEntry = (
        file: string,
        stem: string,
        dateRange: ManifestEntry["dateRange"],
        contents: string,
      ): ManifestEntry => ({
        file,
        stem,
        definitions: "shared",
        definitionsVersion: campaign.metadata.definitionsVersion,
        collectedAt: campaign.metadata.capturedAt,
        dateRange,
        contents,
      });
      const seriesRange = {
        startDate: campaign.metadata.startDate,
        endDate: campaign.metadata.endDate,
      };

      const manifest: ManifestEntry[] = [
        campaignEntry(
          CAMPAIGN_FILE_NAMES.weekly,
          "campaign_weekly_series",
          seriesRange,
          "Historical and surviving-record series per Monday-start America/New_York week, staff excluded, with totals since the beginning.",
        ),
        campaignEntry(
          CAMPAIGN_FILE_NAMES.daily,
          "campaign_daily_series",
          seriesRange,
          "The same series per America/New_York day.",
        ),
        campaignEntry(
          CAMPAIGN_FILE_NAMES.current,
          "campaign_current_state",
          null,
          "Current-state snapshot and estimated last-seen buckets, staff excluded, read in the same transaction as the two series.",
        ),
        {
          file: legacy("line_chart"),
          stem: "line_chart",
          definitions: "legacy",
          definitionsVersion: null,
          collectedAt: legacyRequestedAt.toISOString(),
          dateRange: legacySeries ? seriesRange : null,
          contents:
            "Legacy growth series (staff included, Sunday-start weeks in the server's timezone, running totals that restart at the start of the window).",
        },
        legacySnapshot("user_counts", "users by role, status and onboarding."),
        legacySnapshot(
          "days_frequency",
          "active drivers and riders per weekday.",
        ),
        legacySnapshot(
          "days_by_weekday",
          "active drivers and riders per weekday, with the unspecified count.",
        ),
        legacySnapshot("request_funnel", "the request funnel."),
        legacySnapshot(
          "supply_by_city",
          "live drivers, riders and open seats per city.",
        ),
        legacySnapshot("quick_stats", "conversation and group statistics."),
        {
          file: CAMPAIGN_FILE_NAMES.definitions,
          stem: "metric_definitions",
          definitions: "none",
          definitionsVersion: null,
          collectedAt: campaign.metadata.capturedAt,
          dateRange: null,
          contents:
            "What every column of every data file means: kind, definition, source, population and limitations.",
        },
      ];
      zip.file(CAMPAIGN_FILE_NAMES.manifest, buildExportManifestCSV(manifest));

      const content = await zip.generateAsync({ type: "blob" });
      // A time as well as a date, so two exports on one day are two files
      // rather than one name a browser has to rename or replace.
      saveAs(content, `all_data_${date}_${format(now, "HHmmss")}.zip`);
      setExportState("idle");
    } catch {
      setExportState("failed");
    }
  };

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
        <div className="flex items-center gap-4">
          <button
            onClick={handleDownloadData}
            disabled={exportState === "busy"}
            className="bg-northeastern-red self-start rounded px-4 py-2 font-bold text-white hover:bg-red-700"
          >
            Download Data
          </button>
          {exportState === "busy" ? (
            <span className="font-montserrat text-sm">Preparing export…</span>
          ) : null}
          {exportState === "failed" ? (
            <span role="alert" className="font-montserrat text-sm">
              The export could not be prepared. Nothing was downloaded; try
              again.
            </span>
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
