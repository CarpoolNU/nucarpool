import React, { useEffect, useState } from "react";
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
import { format, startOfWeek } from "date-fns";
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

/**
 * The admin dashboard.
 *
 * Every number here is aggregated by `user.admin` on the server, so moving
 * the slider narrows the query rather than re-filtering an already-transferred
 * dataset.
 */
function AdminData() {
  // What the slider currently shows, updated continuously while dragging.
  const [sliderRange, setSliderRange] = useState<number[] | null>(null);
  // What the series query asks for, updated only when a drag finishes, so one
  // drag costs one request instead of one per pixel.
  const [queryRange, setQueryRange] = useState<number[] | null>(null);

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
  const seriesQuery = trpc.user.admin.getDashboardSeries.useQuery(
    {
      start: new Date(queryRange?.[0] ?? 0),
      end: new Date(queryRange?.[1] ?? 0),
    },
    { enabled: isHydrated && queryRange !== null },
  );
  const { data: series } = seriesQuery;

  useEffect(() => {
    if (!dateRange?.minDate || !dateRange?.maxDate) {
      return;
    }
    const bounds = [
      startOfWeek(dateRange.minDate).getTime(),
      startOfWeek(dateRange.maxDate).getTime(),
    ];
    setSliderRange(bounds);
    setQueryRange(bounds);
  }, [dateRange]);

  const hasData = !!dateRange?.minDate && !!dateRange?.maxDate;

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
          isHydrated && queryRange !== null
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
    (hasData && !sliderRange)
  ) {
    return <Spinner />;
  }

  const [rangeStart, rangeEnd] = sliderRange ?? [0, 0];
  const {
    weekLabels = [],
    signupCount = [],
    groupCounts = [],
    requestCount = [],
    driverRequestCount = [],
    riderRequestCount = [],
  } = series ?? {};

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

  const formatter = (value: any) => format(new Date(value), "MMM dd, yyyy");

  const handleDownloadData = async () => {
    const zip = new JSZip();
    const dateRaw = new Date().toLocaleDateString();
    const date = dateRaw.replace(/\//g, "_");
    zip.file(`line_chart_${date}.csv`, buildLineChartCSV(series));
    zip.file(`user_counts_${date}.csv`, buildUserCountsCSV(stats.userCounts));
    zip.file(
      `days_frequency_${date}.csv`,
      buildDaysFrequencyCSV(stats.daysFrequency),
    );
    zip.file(
      `days_by_weekday_${date}.csv`,
      buildDaysByWeekdayCSV(stats.daysByWeekday),
    );
    zip.file(
      `request_funnel_${date}.csv`,
      buildRequestFunnelCSV(stats.requestFunnel),
    );
    zip.file(
      `supply_by_city_${date}.csv`,
      buildSupplyByCityCSV(stats.supplyByCity),
    );
    zip.file(
      `quick_stats_${date}.csv`,
      buildQuickStatsCSV({
        totalConversationCount,
        totalWithMsgCount,
        avgConvWithMsg,
        avgMsg,
        groupCount,
        percentDriversInGroup,
        percentRidersInGroup,
        averageRidersPerGroup,
      }),
    );
    const content = await zip.generateAsync({ type: "blob" });
    saveAs(content, `all_data_${date}.zip`);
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
        <button
          onClick={handleDownloadData}
          className="bg-northeastern-red self-start rounded px-4 py-2 font-bold text-white hover:bg-red-700"
        >
          Download Data
        </button>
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
        <LineChartCount
          signupCount={signupCount}
          groupCounts={groupCounts}
          requestCount={requestCount}
          driverRequestCount={driverRequestCount}
          riderRequestCount={riderRequestCount}
          weekLabels={weekLabels}
        />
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
              min={
                dateRange.minDate ? startOfWeek(dateRange.minDate).getTime() : 0
              }
              max={
                dateRange.maxDate ? startOfWeek(dateRange.maxDate).getTime() : 0
              }
              value={[rangeStart, rangeEnd]}
              tooltip={{ formatter }}
              onChange={setSliderRange}
              onChangeComplete={setQueryRange}
              step={7 * 24 * 60 * 60 * 1000}
            />
          </ConfigProvider>
          <div className="font-montserrat flex justify-between">
            <span>
              {format(startOfWeek(new Date(rangeStart)), "MMM dd, yyyy")}
            </span>
            <span>
              {format(startOfWeek(new Date(rangeEnd)), "MMM dd, yyyy")}
            </span>
          </div>
        </div>
        <BarChartDaysFrequency
          riderDayCount={riderDayCount}
          driverDayCount={driverDayCount}
        />
        <BarChartDaysByWeekday daysByWeekday={stats.daysByWeekday} />
        <DaysByWeekdayTable daysByWeekday={stats.daysByWeekday} />
        <BarChartSupplyByCity supplyByCity={stats.supplyByCity} />
        <SupplyByCityTable supplyByCity={stats.supplyByCity} />
      </div>
    </div>
  );
}

export default AdminData;
