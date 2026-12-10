import React from "react";
import { Line } from "react-chartjs-2";
import {
  Chart as ChartJS,
  LinearScale,
  PointElement,
  LineElement,
  Title,
  Tooltip,
  Legend,
  CategoryScale,
  ChartData,
  ChartOptions,
} from "chart.js";
import { format } from "date-fns";
import { IMPORTED_SIGNUP_DATE_NOTE } from "../../utils/adminDashboardLabels";
import {
  SERIES_COLUMNS,
  SERIES_METRIC_ORDER,
} from "../../utils/analyticsMetricDefinitions";
import type { SeriesMetric } from "../../server/analytics/aggregates";
import type { AdminCampaignSeries } from "../../utils/types";

ChartJS.register(
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  Title,
  Tooltip,
  Legend,
);

/**
 * The growth chart, on the shared campaign definitions (SCRUM-829).
 *
 * Each line is a **cumulative total since the beginning** to the end of each
 * Monday-start America/New_York week, so a week reads the same whichever
 * range is selected, and staff and self-requests are not in it. The legend
 * labels come from the same table as the export's column names, so the chart
 * and `campaign_weekly_series.csv` cannot call a series different things.
 *
 * The x-axis is a category axis of Boston Mondays, not a time axis. A time
 * axis would place each label at an instant and draw it in the viewer's own
 * zone, so an admin outside Eastern time would see Sunday dates.
 */

const COLOURS: Record<SeriesMetric, string> = {
  signups: "#000000",
  profilesCreated: "#6B7DB3",
  requestsCreated: "#FFA9A9",
  mixedRoleGroupsCreated: "#3F9E4D",
  messagesSent: "#C8102E",
};

/**
 * Messages outnumber everything else by an order of magnitude, so they start
 * hidden rather than flattening the other four lines against the axis. The
 * legend toggles them on.
 */
const HIDDEN_BY_DEFAULT: ReadonlySet<SeriesMetric> = new Set(["messagesSent"]);

/** "2026-12-07" as "Dec 07", read as a plain date so no zone can shift it. */
const mondayLabel = (calendarDate: string): string => {
  const [year, month, day] = calendarDate.split("-").map(Number);
  return format(new Date(year, month - 1, day), "MMM dd");
};

const FONT = { family: "Montserrat", style: "normal" } as const;

/** One point of a growth chart: a day or a week, with its running totals. */
type GrowthPoint = {
  label: string;
  tooltipTitle: string;
  cumulative: Record<SeriesMetric, number>;
};

type GrowthAxes = { x: string; y: string };

/**
 * The growth chart's Chart.js configuration, for any granularity. The
 * dashboard draws weeks; the PDF report (SCRUM-832) draws days for a range of
 * 30 days or fewer, with the same lines, colours, labels and title.
 */
const growthChartConfig = (
  points: readonly GrowthPoint[],
  axes: GrowthAxes,
) => {
  const data: ChartData<"line"> = {
    labels: points.map((point) => point.label),
    datasets: SERIES_METRIC_ORDER.map((metric) => ({
      label: SERIES_COLUMNS[metric].chartLabel,
      data: points.map((point) => point.cumulative[metric]),
      fill: false,
      backgroundColor: COLOURS[metric],
      borderColor: COLOURS[metric],
      tension: 0.1,
      pointRadius: 3,
      pointHoverRadius: 6,
      hidden: HIDDEN_BY_DEFAULT.has(metric),
    })),
  };

  const options: ChartOptions<"line"> = {
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      // @ts-ignore
      totalLabelPlugin: false,
      legend: {
        position: "top",
        labels: { font: { ...FONT, size: 16, weight: "bold" } },
      },
      title: {
        display: true,
        text: "Growth over time: cumulative totals, staff excluded",
        font: { ...FONT, size: 18, weight: "bold" },
        color: "#000000",
      },
      tooltip: {
        enabled: true,
        titleFont: { ...FONT, size: 16, weight: "normal" },
        bodyFont: { ...FONT, size: 16, weight: "normal" },
        callbacks: {
          title: (items) =>
            points[items[0]?.dataIndex ?? 0]?.tooltipTitle ?? "",
        },
      },
    },
    scales: {
      x: {
        type: "category",
        title: {
          display: true,
          text: axes.x,
          font: { ...FONT, size: 16, weight: "bold" },
        },
        ticks: { font: { ...FONT, size: 12, weight: "normal" } },
      },
      y: {
        beginAtZero: true,
        title: {
          display: true,
          text: axes.y,
          font: { ...FONT, size: 16, weight: "bold" },
        },
        ticks: {
          font: { ...FONT, size: 12, weight: "normal" },
          color: "#000000",
        },
      },
    },
  };

  return { type: "line" as const, data, options };
};

/** The dashboard's weekly growth chart, exactly as `LineChartCount` draws it. */
export const buildLineChartCountConfig = ({ weekly }: LineChartCountProps) =>
  growthChartConfig(
    weekly.map((week) => ({
      label: mondayLabel(week.weekStart),
      tooltipTitle: `Week of ${mondayLabel(week.weekStart)}${
        week.complete ? "" : " (in progress or cut by the range)"
      }`,
      cumulative: week.cumulative,
    })),
    {
      x: "Week starting Monday (America/New_York)",
      y: "Total since the beginning, to the end of the week",
    },
  );

/** The same chart per Boston day, for the PDF report's short ranges. */
export const buildDailyGrowthChartConfig = ({
  daily,
}: {
  daily: AdminCampaignSeries["daily"];
}) =>
  growthChartConfig(
    daily.map((day) => ({
      label: mondayLabel(day.date),
      tooltipTitle: `${mondayLabel(day.date)}${day.complete ? "" : " (in progress)"}`,
      cumulative: day.cumulative,
    })),
    {
      x: "Day (America/New_York)",
      y: "Total since the beginning, to the end of the day",
    },
  );

/** What the dashboard says, and the PDF report repeats, for an empty range. */
export const GROWTH_CHART_EMPTY =
  "No data available for the selected date range.";

interface LineChartCountProps {
  weekly: AdminCampaignSeries["weekly"];
}

function LineChartCount({ weekly }: LineChartCountProps) {
  const { data: lineData, options: lineOptions } = buildLineChartCountConfig({
    weekly,
  });

  const last = weekly[weekly.length - 1];

  return (
    <div className="w-full">
      {weekly.length > 0 ? (
        <>
          <div className="relative min-h-[600px] w-full">
            <Line data={lineData} options={lineOptions} />
          </div>
          <p className="text-sm">
            Requests, carpools and messages count surviving records only: a
            declined request, a dissolved carpool or a deleted conversation no
            longer counts, so an earlier week can read lower later. Profiles
            created before November 2025 carry the date they were migrated. See
            metric_definitions.csv in the export.
          </p>
          {last && !last.complete ? (
            <p className="text-sm">
              The last week shown is not over yet, so its total is as of now.
            </p>
          ) : null}
          <p className="text-sm">{IMPORTED_SIGNUP_DATE_NOTE}</p>
        </>
      ) : (
        <div>{GROWTH_CHART_EMPTY}</div>
      )}
    </div>
  );
}

export default LineChartCount;
