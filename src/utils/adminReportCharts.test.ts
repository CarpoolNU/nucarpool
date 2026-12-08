import type { ChartConfiguration } from "chart.js";
import { PRINT_DPI, printConfig } from "./adminReportCharts";
import { buildReportModel } from "./adminReportModel";
import { reportDatasetFixture } from "../testing/reportDatasetFixture";

/**
 * The PDF draws the dashboard's own charts (SCRUM-832). `printConfig` may
 * change how a chart is drawn (size, resolution, fonts, animation) and never
 * what it shows: its `data` must deep-equal the builder's, with one
 * exception, the `hidden` flag, which a PDF reader has no legend to toggle.
 */

const charts = () =>
  buildReportModel(reportDatasetFixture({ days: 45 }))
    .sections.flatMap((section) => section.blocks)
    .flatMap((block) => (block.type === "chart" ? [block.chart] : []));

const withoutHidden = (config: ChartConfiguration) => ({
  ...config.data,
  datasets: config.data.datasets.map((dataset) => {
    const { hidden: _hidden, ...rest } = dataset as typeof dataset & {
      hidden?: boolean;
    };
    return rest;
  }),
});

describe("print overrides", () => {
  it("covers all five dashboard charts", () => {
    expect(charts().map((chart) => chart.id)).toHaveLength(5);
  });

  it.each(charts().map((chart) => [chart.id, chart] as const))(
    "leave %s's data exactly as the dashboard builds it, apart from hidden",
    (_id, chart) => {
      const printed = printConfig(chart.config, "ReportMontserrat");
      expect(printed.data).toEqual(withoutHidden(chart.config));
      expect(printed.type).toBe(chart.config.type);
    },
  );

  it("reveal the series the dashboard hides until its legend is clicked", () => {
    const growth = charts().find((chart) => chart.id === "growth-chart")!;
    const hiddenOnScreen = growth.config.data.datasets.filter(
      (dataset) => (dataset as { hidden?: boolean }).hidden,
    );
    expect(hiddenOnScreen.map((dataset) => dataset.label)).toEqual([
      "Messages sent",
    ]);
    const printed = printConfig(growth.config, "ReportMontserrat");
    expect(
      printed.data.datasets.some(
        (dataset) => (dataset as { hidden?: boolean }).hidden,
      ),
    ).toBe(false);
  });

  it("do not modify the builder's config", () => {
    const growth = charts().find((chart) => chart.id === "growth-chart")!;
    const before = JSON.stringify(growth.config);
    printConfig(growth.config, "ReportMontserrat");
    expect(JSON.stringify(growth.config)).toBe(before);
  });

  it("draw still, at print resolution, in the embedded font, with no tooltip", () => {
    const growth = charts().find((chart) => chart.id === "growth-chart")!;
    const options = printConfig(growth.config, "ReportMontserrat")
      .options as Record<string, any>;
    expect(options.animation).toBe(false);
    expect(options.responsive).toBe(false);
    expect(options.devicePixelRatio).toBeCloseTo(PRINT_DPI / 72);
    expect(options.plugins.tooltip.enabled).toBe(false);
    expect(options.plugins.title.font.family).toBe("ReportMontserrat");
    expect(options.plugins.title.font.size).toBeLessThan(18);
    expect(options.scales.x.ticks.font.family).toBe("ReportMontserrat");
    // Colours, axes and titles untouched.
    expect(options.scales.y.title.text).toBe(
      (growth.config.options as Record<string, any>).scales.y.title.text,
    );
  });

  it("give a chart with no fonts of its own the embedded font too", () => {
    const frequency = charts().find(
      (chart) => chart.id === "days-frequency-chart",
    )!;
    const options = printConfig(frequency.config, "ReportMontserrat")
      .options as Record<string, any>;
    expect(options.plugins.legend.labels.font.family).toBe("ReportMontserrat");
    expect(options.scales.y.ticks.font.family).toBe("ReportMontserrat");
  });
});
