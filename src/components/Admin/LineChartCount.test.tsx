import { render, screen } from "@testing-library/react";
import type { ChartData, ChartOptions } from "chart.js";
import LineChartCount from "./LineChartCount";
import { buildCampaignWeeklyCSV } from "../../utils/campaignExportCsv";
import { IMPORTED_SIGNUP_DATE_NOTE } from "../../utils/adminDashboardLabels";
import { SERIES_COLUMNS } from "../../utils/analyticsMetricDefinitions";
import type { AdminCampaignSeries } from "../../utils/types";

/**
 * The growth chart and the weekly campaign CSV must name and fill their
 * series from the same source (SCRUM-829; the pairing check began with the
 * legacy chart). This pins each legend label to the CSV column of the same
 * metric and checks the numbers behind them agree, so a label fed the wrong
 * series, or a label written inline again, fails here.
 *
 * Canvas is unreachable from jsdom, so `Line` is replaced with a stub that
 * records what it was given.
 */

let rendered: ChartData<"line"> | undefined;
let renderedOptions: ChartOptions<"line"> | undefined;

jest.mock("react-chartjs-2", () => ({
  Line: ({
    data,
    options,
  }: {
    data: ChartData<"line">;
    options: ChartOptions<"line">;
  }) => {
    rendered = data;
    renderedOptions = options;
    return null;
  },
}));

const counts = (base: number) => ({
  signups: base,
  profilesCreated: base + 10,
  requestsCreated: base + 20,
  mixedRoleGroupsCreated: base + 30,
  messagesSent: base + 40,
});

const WEEKLY: AdminCampaignSeries["weekly"] = [
  {
    weekStart: "2026-11-23",
    weekEnd: "2026-11-29",
    daysInRange: 7,
    complete: true,
    counts: counts(1),
    cumulative: counts(100),
  },
  {
    weekStart: "2026-11-30",
    weekEnd: "2026-12-06",
    daysInRange: 7,
    complete: true,
    counts: counts(2),
    cumulative: counts(102),
  },
];

beforeEach(() => {
  rendered = undefined;
  renderedOptions = undefined;
});

describe("LineChartCount", () => {
  it("labels each line for its metric and feeds it that metric's cumulative totals", () => {
    render(<LineChartCount weekly={WEEKLY} />);

    const [header, ...rows] = buildCampaignWeeklyCSV({
      daily: [],
      weekly: WEEKLY,
    }).split("\n");
    const columns = header.split(",");
    const datasets = rendered?.datasets ?? [];

    expect(datasets).toHaveLength(Object.keys(SERIES_COLUMNS).length);
    for (const meaning of Object.values(SERIES_COLUMNS)) {
      const dataset = datasets.find((d) => d.label === meaning.chartLabel);
      expect(dataset).toBeDefined();
      const column = columns.indexOf(`${meaning.column}_cumulative`);
      expect(column).toBeGreaterThan(-1);
      expect(dataset!.data.map(String)).toEqual(
        rows.map((row) => row.split(",")[column]),
      );
    }
  });

  it("labels each week by its Boston Monday, not by an instant", () => {
    render(<LineChartCount weekly={WEEKLY} />);

    expect(rendered?.labels).toEqual(["Nov 23", "Nov 30"]);
    expect(renderedOptions?.scales?.x?.type).toBe("category");
  });

  it("says the totals exclude staff and count from the beginning", () => {
    render(<LineChartCount weekly={WEEKLY} />);

    const title = renderedOptions?.plugins?.title?.text;
    expect(title).toMatch(/cumulative/i);
    expect(title).toMatch(/staff excluded/i);
    expect(renderedOptions?.scales?.y?.title).toMatchObject({
      text: expect.stringMatching(/since the beginning/),
    });
  });

  it("starts messages hidden so the other lines stay readable", () => {
    render(<LineChartCount weekly={WEEKLY} />);

    const hidden = (rendered?.datasets ?? [])
      .filter((d) => d.hidden)
      .map((d) => d.label);
    expect(hidden).toEqual([SERIES_COLUMNS.messagesSent.chartLabel]);
  });

  it("says when the last week is still in progress", () => {
    const { rerender } = render(<LineChartCount weekly={WEEKLY} />);
    expect(screen.queryByText(/not over yet/)).not.toBeInTheDocument();

    rerender(
      <LineChartCount
        weekly={[...WEEKLY.slice(0, 1), { ...WEEKLY[1], complete: false }]}
      />,
    );
    expect(screen.getByText(/not over yet/)).toBeInTheDocument();
  });

  it("says that surviving-record lines can fall and that early signup dates are not real", () => {
    render(<LineChartCount weekly={WEEKLY} />);

    expect(screen.getByText(/surviving records only/)).toBeInTheDocument();
    expect(screen.getByText(IMPORTED_SIGNUP_DATE_NOTE)).toBeInTheDocument();
  });

  it("says so when the range holds no weeks", () => {
    render(<LineChartCount weekly={[]} />);

    expect(
      screen.getByText("No data available for the selected date range."),
    ).toBeInTheDocument();
    expect(rendered).toBeUndefined();
  });
});
