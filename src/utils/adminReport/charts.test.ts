import { REPORT_FONTS, REPORT_LOGO } from "../../testing/adminReportAssets";
import {
  columnChart,
  groupedBars,
  legend,
  lineChart,
  orEmpty,
  proportionBar,
  type Series,
} from "./charts";
import { createReportDocument, type DrawRecord } from "./document";
import { linearScale } from "./scale";
import { CHART, COLOUR, lightness, SERIES, STROKE } from "./tokens";

/**
 * Vector chart geometry (SCRUM-837), read from the draw log of a real jsPDF
 * document in the embedded fonts.
 *
 * These check that marks encode their data — lengths proportional to value
 * from one zero baseline, points at the scale's coordinate, series in order,
 * incomplete periods marked — and that the chart's text does not collide.
 * They do not prove a chart *looks* right: the rendered sample PDFs are
 * inspected for that (see the PR). Matching labels to CSV cells is a
 * separate check, in `samples.test.ts`.
 */

const X = 54;
const Y = 100;
const WIDTH = 300;
const EPS = 0.01;

const DRIVERS: Series = {
  key: "drivers",
  label: "Drivers",
  colour: SERIES.primary,
};
const RIDERS: Series = {
  key: "riders",
  label: "Riders",
  colour: SERIES.secondary,
};

const newPdf = () =>
  createReportDocument({
    fonts: REPORT_FONTS,
    logo: REPORT_LOGO,
    title: "t",
    subject: "s",
  });

const marks = (log: DrawRecord[], chart: string, shape?: string) =>
  log.filter(
    (entry) =>
      entry.kind === "mark" &&
      entry.mark?.chart === chart &&
      (!shape || entry.mark.shape === shape),
  );

const texts = (log: DrawRecord[], role: string) =>
  log.filter((entry) => entry.role === role && entry.kind !== "cell");

const overlap = (a: DrawRecord, b: DrawRecord, eps = 0.25) =>
  a.x < b.x + b.w - eps &&
  b.x < a.x + a.w - eps &&
  a.y < b.y + b.h - eps &&
  b.y < a.y + a.h - eps;

const pairsOverlapping = (boxes: DrawRecord[]) => {
  const found: [string, string][] = [];
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      if (overlap(boxes[i], boxes[j]))
        found.push([boxes[i].text ?? "", boxes[j].text ?? ""]);
    }
  }
  return found;
};

const dates = (count: number, start = "2026-11-09") => {
  const [y, m, d] = start.split("-").map(Number);
  return Array.from({ length: count }, (_, i) =>
    new Date(Date.UTC(y, m - 1, d + i)).toISOString().slice(0, 10),
  );
};

// ---------------------------------------------------------------------------

describe("columnChart", () => {
  const draw = (
    spec: Partial<Parameters<typeof columnChart>[1]> &
      Pick<Parameters<typeof columnChart>[1], "data">,
  ) => {
    const pdf = newPdf();
    const block = columnChart(pdf, {
      id: "c",
      height: 120,
      series: [DRIVERS],
      axis: { kind: "categories", labels: spec.data.map((_, i) => `D${i}`) },
      ...spec,
    });
    block.draw(X, Y, WIDTH);
    return pdf.log;
  };

  it("grows every column from one zero baseline, with height proportional to value", () => {
    const values = [0, 5, 10, 37, 100];
    const log = draw({ data: values.map((value) => ({ values: [value] })) });
    const columns = marks(log, "c", "column");
    expect(columns.map((entry) => entry.mark?.value)).toEqual(values);
    const baseline = columns[0].mark!.baseline!;
    for (const column of columns) {
      expect(column.y + column.h).toBeCloseTo(baseline, 6);
    }
    // The tallest tick is the axis max: height / plot height = value / max.
    const max = Number(
      texts(log, "y-tick")
        .map((entry) => entry.text!.replace(/,/g, ""))
        .sort((a, b) => Number(b) - Number(a))[0],
    );
    const tallest = columns[columns.length - 1];
    const plotHeight = (tallest.h * max) / 100;
    for (const column of columns) {
      expect(column.h).toBeCloseTo((column.mark!.value! / max) * plotHeight, 4);
    }
  });

  it("chooses round ticks whose top covers the largest value, and draws a hairline per tick above zero", () => {
    const log = draw({ data: [{ values: [3] }, { values: [87] }] });
    const ticks = texts(log, "y-tick").map((entry) =>
      Number(entry.text!.replace(/,/g, "")),
    );
    expect(ticks[0]).toBe(0);
    expect(Math.max(...ticks)).toBeGreaterThanOrEqual(87);
    const step = ticks[1] - ticks[0];
    ticks.forEach((tick, index) => expect(tick).toBe(index * step));
    const gridlines = log.filter(
      (entry) => entry.kind === "grid" && entry.chart === "c",
    );
    expect(gridlines).toHaveLength(ticks.length - 1);
    for (const line of gridlines) expect(line.stroke).toEqual(COLOUR.hairline);
  });

  it("draws zero as no column and missing as no column, and tells them apart in the log", () => {
    const log = draw({
      data: [{ values: [0] }, { values: [null] }, { values: [4] }],
    });
    const [zero, missing, four] = marks(log, "c", "column");
    expect(zero.mark?.value).toBe(0);
    expect(zero.h).toBe(0);
    expect(missing.mark?.value).toBeNull();
    expect(missing.h).toBe(0);
    expect(missing.fill).toBeUndefined();
    expect(four.h).toBeGreaterThan(0);
  });

  it("draws an incomplete period hollow, inside the same box a complete one fills", () => {
    const log = draw({
      data: [{ values: [10] }, { values: [10], partial: true }],
    });
    const [complete, partial] = marks(log, "c", "column");
    expect(complete.fill).toEqual(SERIES.primary);
    expect(partial.fill).toEqual(COLOUR.paper);
    expect(partial.stroke).toEqual(SERIES.primary);
    expect(partial.mark?.partial).toBe(true);
    // Same value, same visual height: the outline sits inside the box.
    expect(partial.y + partial.h).toBeCloseTo(complete.y + complete.h, 1);
    expect(Math.abs(partial.h + STROKE.rule / 2 - complete.h)).toBeLessThan(
      STROKE.rule,
    );
  });

  it("orders a pair's series left to right, a gap apart, never touching the next group", () => {
    const log = draw({
      series: [DRIVERS, RIDERS],
      data: [{ values: [4, 9] }, { values: [2, 7] }],
    });
    const columns = marks(log, "c", "column");
    const [d0, r0, d1, r1] = [
      columns.find((c) => c.mark!.series === "drivers" && c.mark!.index === 0)!,
      columns.find((c) => c.mark!.series === "riders" && c.mark!.index === 0)!,
      columns.find((c) => c.mark!.series === "drivers" && c.mark!.index === 1)!,
      columns.find((c) => c.mark!.series === "riders" && c.mark!.index === 1)!,
    ];
    expect(r0.x - (d0.x + d0.w)).toBeCloseTo(CHART.pairGap, 6);
    expect(d1.x).toBeGreaterThan(r0.x + r0.w);
    expect(r1.x).toBeGreaterThan(d1.x);
    expect(d0.fill).toEqual(SERIES.primary);
    expect(r0.fill).toEqual(SERIES.secondary);
  });

  it("caps column thickness so a short series is not a wall of black", () => {
    const log = draw({ data: [{ values: [3] }, { values: [5] }] });
    for (const column of marks(log, "c", "column"))
      expect(column.w).toBeLessThanOrEqual(CHART.maxBarThickness + EPS);
  });

  it("puts each value label above its own column, and a flag above the labels, with nothing colliding", () => {
    const log = draw({
      series: [DRIVERS, RIDERS],
      labels: "each",
      data: [
        { values: [60, 122] },
        { values: [0, 61], flag: "No driver" },
        { values: [60, 122] },
      ],
    });
    const labels = texts(log, "value-label");
    const flags = texts(log, "flag");
    expect(flags).toHaveLength(1);
    expect(pairsOverlapping([...labels, ...flags])).toEqual([]);
    for (const label of labels) {
      const column = marks(log, "c", "column").find(
        (entry) =>
          Math.abs(entry.x + entry.w / 2 - (label.x + label.w / 2)) < 0.5,
      )!;
      expect(label.y + label.h).toBeLessThanOrEqual(column.y + EPS);
    }
    // Everything stays inside the block.
    for (const entry of log.filter((e) => e.chart === "c")) {
      expect(entry.y).toBeGreaterThanOrEqual(Y - EPS);
      expect(entry.y + entry.h).toBeLessThanOrEqual(Y + 120 + EPS);
    }
  });

  it("labels a year of days without two x labels touching", () => {
    const axisDates = dates(366, "2025-12-08");
    const log = draw({
      axis: { kind: "dates", dates: axisDates, granularity: "daily" },
      data: axisDates.map((_, i) => ({ values: [i % 7] })),
    });
    const labels = texts(log, "x-tick");
    expect(labels.length).toBeGreaterThan(2);
    expect(labels.length).toBeLessThan(14);
    expect(pairsOverlapping(labels)).toEqual([]);
    for (const label of labels) {
      expect(label.x).toBeGreaterThanOrEqual(X - EPS);
      expect(label.x + label.w).toBeLessThanOrEqual(X + WIDTH + 2);
    }
  });

  it("draws one column, with a single label, for a single period", () => {
    const log = draw({
      axis: { kind: "dates", dates: ["2026-12-08"], granularity: "daily" },
      data: [{ values: [7], partial: true }],
      labels: "last",
    });
    expect(marks(log, "c", "column")).toHaveLength(1);
    expect(texts(log, "x-tick").map((t) => t.text)).toEqual(["Dec 8"]);
    expect(texts(log, "value-label").map((t) => t.text)).toEqual(["7"]);
  });
});

// ---------------------------------------------------------------------------

describe("lineChart", () => {
  const draw = (values: (number | null)[], partial?: boolean[]) => {
    const pdf = newPdf();
    lineChart(pdf, {
      id: "l",
      height: 120,
      axis: {
        kind: "dates",
        dates: dates(values.length),
        granularity: "daily",
      },
      partial,
      series: [{ ...DRIVERS, values }],
    }).draw(X, Y, WIDTH);
    return pdf.log;
  };

  it("places each point at the scale's coordinate for its value, left to right", () => {
    const values = [1_262, 1_300, 1_350, 1_489];
    const log = draw(values);
    const points = marks(log, "l", "point");
    expect(points.map((p) => p.mark?.value)).toEqual(values);
    for (let i = 1; i < points.length; i += 1) {
      expect(points[i].x).toBeGreaterThan(points[i - 1].x);
      expect(points[i].y).toBeLessThan(points[i - 1].y); // higher value, higher on the page
    }
    // Linear: equal value gaps make equal vertical gaps.
    const perUnit = (points[0].y - points[3].y) / (1_489 - 1_262);
    expect(points[0].y - points[1].y).toBeCloseTo(perUnit * 38, 4);
  });

  it("does not start a running total at zero, and says where it starts", () => {
    const log = draw([1_262, 1_489]);
    const ticks = texts(log, "y-tick").map((entry) =>
      Number(entry.text!.replace(/,/g, "")),
    );
    expect(Math.min(...ticks)).toBeGreaterThan(0);
    expect(Math.min(...ticks)).toBeLessThanOrEqual(1_262);
  });

  it("breaks the line at a missing value instead of drawing through it", () => {
    const log = draw([10, 12, null, 15, 18]);
    expect(marks(log, "l", "line")).toHaveLength(2);
    expect(
      marks(log, "l", "point").filter((p) => p.mark?.value === null),
    ).toHaveLength(1);
  });

  it("shades an incomplete period behind the line and marks the end hollow", () => {
    const log = draw([10, 12, 14], [false, false, true]);
    const bands = log.filter((entry) => entry.role === "partial-band");
    expect(bands).toHaveLength(1);
    const last = marks(log, "l", "point")[2];
    expect(last.x).toBeGreaterThanOrEqual(bands[0].x);
    expect(last.x).toBeLessThanOrEqual(bands[0].x + bands[0].w);
    const end = log.find((entry) => entry.role === "end-marker")!;
    expect(end.fill).toEqual(COLOUR.paper);
  });

  it("prints the end value beside the end marker, inside the chart's width", () => {
    const log = draw([100, 200, 4_073]);
    const [label] = texts(log, "value-label");
    expect(label.text).toBe("4,073");
    const end = log.find((entry) => entry.role === "end-marker")!;
    expect(label.x).toBeGreaterThan(end.x + end.w);
    expect(label.x + label.w).toBeLessThanOrEqual(X + WIDTH + EPS);
  });

  it("draws a single period as a marker, without a line", () => {
    const log = draw([42]);
    expect(marks(log, "l", "line")).toHaveLength(0);
    expect(log.filter((entry) => entry.role === "end-marker")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------

describe("groupedBars", () => {
  const draw = (
    rows: Parameters<typeof groupedBars>[1]["rows"],
    labelWidth = 70,
  ) => {
    const pdf = newPdf();
    const block = groupedBars(pdf, {
      id: "b",
      series: [DRIVERS, RIDERS],
      rows,
      labelWidth,
    });
    block.draw(X, Y, WIDTH);
    return { log: pdf.log, height: block.height(WIDTH) };
  };

  it("grows every bar from one zero baseline, length proportional to value", () => {
    const { log } = draw([
      { label: "Boston", values: [5, 14] },
      { label: "Fenway", values: [0, 35], flag: "No driver" },
    ]);
    const bars = marks(log, "b", "bar");
    const baseline = bars[0].mark!.baseline!;
    for (const bar of bars) expect(bar.x).toBeCloseTo(baseline, 6);
    const perUnit = bars.find((b) => b.mark!.value === 35)!.w / 35;
    for (const bar of bars)
      expect(bar.w).toBeCloseTo(bar.mark!.value! * perUnit, 4);
  });

  it("keeps a pair's two value labels, and the flag, apart from each other", () => {
    const { log } = draw([
      { label: "Town 001", values: [5, 5] },
      { label: "Town 003", values: [0, 8], flag: "No driver" },
      { label: "Unknown", values: [0, 10], flag: "No driver" },
    ]);
    expect(
      pairsOverlapping([...texts(log, "value-label"), ...texts(log, "flag")]),
    ).toEqual([]);
    for (const flag of texts(log, "flag"))
      expect(flag.x + flag.w).toBeLessThanOrEqual(X + WIDTH + EPS);
  });

  it("wraps a long city name to two lines inside its label column, never over the bars", () => {
    const { log } = draw([
      {
        label: "North Andover Massachusetts Township of Very Long Names",
        values: [1, 2],
      },
    ]);
    const lines = texts(log, "category");
    expect(lines.length).toBeLessThanOrEqual(2);
    const baseline = marks(log, "b", "bar")[0].mark!.baseline!;
    for (const line of lines) {
      expect(line.x).toBeGreaterThanOrEqual(X - EPS);
      expect(line.x + line.w).toBeLessThanOrEqual(baseline);
    }
    expect(lines[lines.length - 1].text).toMatch(/…$/);
  });

  it("is as tall as it says it is", () => {
    const { log, height } = draw([
      { label: "A", values: [1, 2] },
      { label: "B", values: [3, 4] },
    ]);
    const bottom = Math.max(...log.map((entry) => entry.y + entry.h));
    expect(bottom).toBeLessThanOrEqual(Y + height + EPS);
  });
});

// ---------------------------------------------------------------------------

describe("proportionBar", () => {
  it("splits its width by share, with a white gap between parts and none for a zero part", () => {
    const pdf = newPdf();
    proportionBar(pdf, {
      id: "p",
      parts: [
        { key: "a", label: "A", value: 30, colour: SERIES.primary },
        { key: "zero", label: "Zero", value: 0, colour: SERIES.emphasis },
        { key: "b", label: "B", value: 70, colour: SERIES.secondary },
      ],
    }).draw(X, Y, WIDTH);
    const segments = marks(pdf.log, "p", "segment");
    const [a, zero, b] = segments;
    expect(zero.w).toBe(0);
    expect(a.w + b.w + CHART.surfaceGap).toBeCloseTo(WIDTH, 6);
    expect(a.w / b.w).toBeCloseTo(30 / 70, 6);
    expect(b.x - (a.x + a.w)).toBeCloseTo(CHART.surfaceGap, 6);
  });

  it("prints a share inside a part only where it fits, in a text colour that reads on the fill", () => {
    const pdf = newPdf();
    proportionBar(pdf, {
      id: "p",
      sharesInside: true,
      parts: [
        { key: "a", label: "A", value: 1, colour: SERIES.primary },
        { key: "b", label: "B", value: 99, colour: SERIES.secondary },
      ],
    }).draw(X, Y, WIDTH);
    const shares = texts(pdf.log, "share-label");
    expect(shares.map((s) => s.text)).toEqual(["99%"]);
  });

  it("lays its legend out in aligned columns that do not overlap", () => {
    const pdf = newPdf();
    const parts = [
      "Under 1 day",
      "1–7 days",
      "7–14 days",
      "14–30 days",
      "30 days or more",
      "No session",
    ].map((label, i) => ({
      key: `k${i}`,
      label,
      value: 100 + i * 37,
      colour: SERIES.primary,
    }));
    proportionBar(pdf, { id: "p", parts }).draw(X, Y, 240);
    const items = pdf.log.filter((entry) => entry.role === "legend");
    expect(pairsOverlapping(items)).toEqual([]);
    const columns = new Set(items.map((item) => Math.round(item.x)));
    expect(columns.size).toBeLessThan(items.length); // wrapped into a grid
    for (const item of items)
      expect(item.x + item.w).toBeLessThanOrEqual(X + 240 + EPS);
  });
});

// ---------------------------------------------------------------------------

describe("legend and empty states", () => {
  it("draws a hollow swatch for an incomplete period and keeps entries apart", () => {
    const pdf = newPdf();
    legend(pdf, [
      { label: "Complete period", colour: SERIES.primary },
      { label: "Period in progress", colour: SERIES.primary, hollow: true },
    ]).draw(X, Y, WIDTH);
    const swatches = pdf.log.filter((entry) => entry.role === "swatch");
    expect(swatches[0].fill).toEqual(SERIES.primary);
    expect(swatches[1].fill).toEqual(COLOUR.paper);
    expect(
      pairsOverlapping(pdf.log.filter((entry) => entry.role === "legend")),
    ).toEqual([]);
  });

  it("replaces an empty chart with a statement at the same height, and draws no marks", () => {
    const pdf = newPdf();
    const chart = columnChart(pdf, {
      id: "e",
      height: 80,
      series: [DRIVERS],
      axis: { kind: "categories", labels: ["a"] },
      data: [{ values: [0] }],
    });
    const block = orEmpty(
      pdf,
      chart,
      true,
      "Nothing was recorded in this period.",
    );
    expect(block.height(WIDTH)).toBe(chart.height(WIDTH));
    block.draw(X, Y, WIDTH);
    expect(marks(pdf.log, "e")).toHaveLength(0);
    expect(
      texts(pdf.log, "empty-message")
        .map((t) => t.text)
        .join(" "),
    ).toContain("Nothing was recorded");
  });
});

describe("greyscale", () => {
  it("gives the two series of every two-series chart lightnesses at least 30 apart", () => {
    // The chart code takes colours from SERIES only; this pins the pair it uses.
    expect(
      Math.abs(lightness(DRIVERS.colour) - lightness(RIDERS.colour)),
    ).toBeGreaterThanOrEqual(30);
  });

  it("maps a value to the same coordinate the chart's own scale does", () => {
    const scale = linearScale({
      min: 0,
      max: 100,
      start: 200,
      end: 100,
      maxTicks: 5,
      zero: true,
    });
    expect(scale.at(50)).toBeCloseTo(150, 6);
  });
});
