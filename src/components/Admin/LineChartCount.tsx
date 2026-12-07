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

interface LineChartCountProps {
  weekly: AdminCampaignSeries["weekly"];
}

function LineChartCount({ weekly }: LineChartCountProps) {
  const lineData: ChartData<"line"> = {
    labels: weekly.map((week) => mondayLabel(week.weekStart)),
    datasets: SERIES_METRIC_ORDER.map((metric) => ({
      label: SERIES_COLUMNS[metric].chartLabel,
      data: weekly.map((week) => week.cumulative[metric]),
      fill: false,
      backgroundColor: COLOURS[metric],
      borderColor: COLOURS[metric],
      tension: 0.1,
      pointRadius: 3,
      pointHoverRadius: 6,
      hidden: HIDDEN_BY_DEFAULT.has(metric),
    })),
  };

  const lineOptions: ChartOptions<"line"> = {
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
          title: (items) => {
            const week = weekly[items[0]?.dataIndex ?? 0];
            if (!week) return "";
            return `Week of ${mondayLabel(week.weekStart)}${
              week.complete ? "" : " (in progress or cut by the range)"
            }`;
          },
        },
      },
    },
    scales: {
      x: {
        type: "category",
        title: {
          display: true,
          text: "Week starting Monday (America/New_York)",
          font: { ...FONT, size: 16, weight: "bold" },
        },
        ticks: { font: { ...FONT, size: 12, weight: "normal" } },
      },
      y: {
        beginAtZero: true,
        title: {
          display: true,
          text: "Total since the beginning, to the end of the week",
          font: { ...FONT, size: 16, weight: "bold" },
        },
        ticks: {
          font: { ...FONT, size: 12, weight: "normal" },
          color: "#000000",
        },
      },
    },
  };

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
        <div>No data available for the selected date range.</div>
      )}
    </div>
  );
}

export default LineChartCount;
