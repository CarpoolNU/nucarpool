import type { Trace } from "../adminReportModel";
import type { ReportDocument } from "./document";
import type { Block } from "./flow";
import { bandScale, dateTicks, linearScale, tickLabel } from "./scale";
import {
  CHART,
  COLOUR,
  lightness,
  type Rgb,
  SERIES,
  SPACE,
  STROKE,
  TYPE,
} from "./tokens";

/**
 * Native vector charts for the admin analytics PDF (SCRUM-837).
 *
 * Each chart is a {@link Block}: it knows its height at a width, and draws
 * itself with jsPDF paths in the design tokens' style — hairline gridlines,
 * thin marks grown from a zero baseline, sparse direct labels, text in the
 * text inks and never the series colour.
 *
 * Every mark is logged with what it encodes (chart, series, index, value),
 * and so are its baseline and the axis ticks, so the tests check geometry
 * against data: a column's height is its value over the axis maximum times
 * the plot height, every column starts at the same baseline, ticks are round
 * and inside the plot, and labels do not collide.
 *
 * Conventions every chart shares:
 *
 * - **Missing is not zero.** A `null` value draws nothing and is logged as
 *   missing; a zero draws nothing and is logged as zero. A chart whose values
 *   are all zero still draws its axis, with a 0–1 domain.
 * - **Incomplete periods are hollow** (columns) or **shaded** (lines), with a
 *   legend entry saying so, because a period still in progress is not
 *   comparable with a complete one.
 * - **One axis per chart.** Series of different magnitudes go in separate
 *   charts (see {@link grid} for small multiples), never on a second axis.
 */

export type Series = { key: string; label: string; colour: Rgb };

/** The value printed beside a mark: a count, in full. */
const valueText = (value: number) =>
  value.toLocaleString("en-US", { maximumFractionDigits: 1 });

/** White or ink text inside a fill, by the fill's lightness. */
const textOn = (fill: Rgb): Rgb =>
  lightness(fill) < 55 ? COLOUR.paper : COLOUR.ink;

type DateAxis = {
  kind: "dates";
  /** Each period's first day, "YYYY-MM-DD". */
  dates: readonly string[];
  granularity: "daily" | "weekly";
};

type CategoryAxis = { kind: "categories"; labels: readonly string[] };

const categoryCount = (axis: DateAxis | CategoryAxis) =>
  axis.kind === "dates" ? axis.dates.length : axis.labels.length;

// ---------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------

/** Horizontal gridlines and their tick labels for a y scale. */
const drawYAxis = (
  pdf: ReportDocument,
  id: string,
  scale: ReturnType<typeof linearScale>,
  plot: { left: number; right: number },
  labelLeft: number,
) => {
  for (const tick of scale.ticks) {
    const y = scale.at(tick);
    if (tick !== 0) {
      pdf.line(plot.left, y, plot.right, y, COLOUR.hairline, STROKE.hairline, {
        kind: "grid",
        chart: id,
        role: "gridline",
      });
    }
    const label = tickLabel(tick, scale.max);
    const height = pdf.lineHeight(TYPE.axis);
    pdf.text(label, plot.left - 4, y - height / 2, TYPE.axis, {
      align: "right",
      kind: "text",
      role: "y-tick",
      chart: id,
      width: plot.left - labelLeft - 4,
    });
  }
};

/**
 * X-axis labels under a plot. A label is centred on its period but slid
 * inward at either end so it never hangs past the plot, and it sits below
 * the half of the zero tick label that hangs under the baseline.
 */
const drawXLabels = (
  pdf: ReportDocument,
  id: string,
  axis: DateAxis | CategoryAxis,
  centre: (index: number) => number,
  step: number,
  plot: { left: number; right: number; bottom: number },
) => {
  const top = plot.bottom + pdf.lineHeight(TYPE.axis) / 2 + 0.5;
  const place = (label: string, index: number, width?: number) => {
    const w = Math.min(pdf.lineWidth(label, TYPE.axis), width ?? Infinity);
    const left = Math.min(
      plot.right - w,
      Math.max(plot.left, centre(index) - w / 2),
    );
    pdf.text(label, left, top, TYPE.axis, {
      role: "x-tick",
      chart: id,
      width,
      maxLines: width ? 1 : undefined,
    });
  };
  if (axis.kind === "dates") {
    for (const tick of dateTicks({
      dates: axis.dates,
      granularity: axis.granularity,
      width: plot.right - plot.left,
      minSpacing: CHART.minXLabelSpacing,
    })) {
      place(tick.label, tick.index);
    }
    return;
  }
  axis.labels.forEach((label, index) =>
    place(label, index, Math.max(8, step - 2)),
  );
};

// ---------------------------------------------------------------------------
// Columns: one or two series over periods or categories
// ---------------------------------------------------------------------------

export type ColumnDatum = {
  /** One value per series, in series order; `null` for missing. */
  values: readonly (number | null)[];
  /** An incomplete period: drawn hollow. */
  partial?: boolean;
  /** The CSV cell each value came from, per series. */
  traces?: readonly (Trace | undefined)[];
  /** Draw this datum's first series in the emphasis colour. */
  emphasis?: boolean;
  /** A short note above the group, in the accent: "No driver". */
  flag?: string;
};

export type ColumnChartSpec = {
  id: string;
  /** Total height including the x labels. */
  height: number;
  series: readonly Series[];
  data: readonly ColumnDatum[];
  axis: DateAxis | CategoryAxis;
  /**
   * Which values get a printed label: the last period's (a time series'
   * "where it ended"), the largest, or each one (categories only, where
   * there are few).
   */
  labels?: "none" | "last" | "max" | "each";
};

/** Room above the plot for a value label on the tallest column. */
const VALUE_HEADROOM = 9;

export const columnChart = (
  pdf: ReportDocument,
  spec: ColumnChartSpec,
): Block => ({
  height: () => spec.height,
  draw: (x, top, width) => {
    const id = spec.id;
    const headroom =
      VALUE_HEADROOM +
      (spec.data.some((datum) => datum.flag)
        ? pdf.lineHeight(TYPE.dataLabel)
        : 0);
    const plot = {
      left: x + CHART.yAxisWidth,
      right: x + width,
      top: top + headroom,
      bottom: top + spec.height - CHART.xAxisHeight,
    };
    const values = spec.data.flatMap((datum) =>
      datum.values.filter((value): value is number => value !== null),
    );
    const scale = linearScale({
      min: Math.min(0, ...values),
      max: Math.max(0, ...values),
      start: plot.bottom,
      end: plot.top,
      maxTicks: CHART.maxYTicks,
      zero: true,
    });
    drawYAxis(pdf, id, scale, plot, x);

    const count = categoryCount(spec.axis);
    const band = bandScale({
      count,
      start: plot.left,
      end: plot.right,
      fill: CHART.bandFill,
      maxThickness: Infinity,
    });
    const seriesCount = Math.max(1, spec.series.length);
    const thickness = Math.max(
      0.5,
      Math.min(
        CHART.maxBarThickness,
        (band.step * CHART.bandFill - CHART.pairGap * (seriesCount - 1)) /
          seriesCount,
      ),
    );
    const groupWidth =
      thickness * seriesCount + CHART.pairGap * (seriesCount - 1);
    const baseline = scale.at(0);

    // Which values to label.
    const labelled = new Set<string>();
    if (spec.labels && spec.labels !== "none") {
      spec.series.forEach((_, s) => {
        const indexed = spec.data
          .map((datum, index) => ({ value: datum.values[s], index }))
          .filter(
            (entry): entry is { value: number; index: number } =>
              entry.value !== null,
          );
        if (indexed.length === 0) return;
        if (spec.labels === "each")
          indexed.forEach((entry) => labelled.add(`${s}:${entry.index}`));
        if (spec.labels === "last")
          labelled.add(`${s}:${indexed[indexed.length - 1].index}`);
        if (spec.labels === "max") {
          const max = indexed.reduce((best, entry) =>
            entry.value > best.value ? entry : best,
          );
          labelled.add(`${s}:${max.index}`);
        }
      });
    }

    spec.data.forEach((datum, index) => {
      const groupLeft = band.centre(index) - groupWidth / 2;
      if (datum.flag) {
        // Above the group's value labels, so the two never overlap.
        const tallest = Math.min(
          baseline,
          ...datum.values.map((value) =>
            value === null ? baseline : scale.at(value),
          ),
        );
        const labelledHere = spec.series.some((_, s) =>
          labelled.has(`${s}:${index}`),
        );
        const lift =
          pdf.lineHeight(TYPE.dataLabel) * (labelledHere ? 2 : 1) + 0.5;
        pdf.text(
          datum.flag,
          band.centre(index),
          tallest - lift,
          { ...TYPE.dataLabel, colour: COLOUR.accent, style: "bold" },
          {
            align: "center",
            role: "flag",
            chart: id,
          },
        );
      }
      spec.series.forEach((series, s) => {
        const value = datum.values[s];
        const left = groupLeft + s * (thickness + CHART.pairGap);
        const mark = {
          chart: id,
          series: series.key,
          index,
          value,
          shape: "column" as const,
          partial: datum.partial,
          baseline,
        };
        if (value === null) {
          pdf.record({
            kind: "mark",
            x: left,
            y: baseline,
            w: thickness,
            h: 0,
            mark,
            chart: id,
            trace: datum.traces?.[s],
          });
          return;
        }
        const end = scale.at(value);
        const y = Math.min(end, baseline);
        const h = Math.abs(baseline - end);
        const colour =
          datum.emphasis && s === 0 ? SERIES.emphasis : series.colour;
        if (datum.partial && h > 0) {
          // Hollow: the outline sits inside the column's box.
          const inset = STROKE.rule / 2;
          pdf.rect(
            left + inset,
            y + inset,
            Math.max(0, thickness - 2 * inset),
            Math.max(0, h - inset),
            { fill: COLOUR.paper, stroke: colour, weight: STROKE.rule },
            { mark, chart: id },
          );
        } else {
          pdf.rect(
            left,
            y,
            thickness,
            h,
            { fill: colour },
            { mark, chart: id },
          );
        }
        if (labelled.has(`${s}:${index}`)) {
          pdf.text(
            valueText(value),
            left + thickness / 2,
            y - pdf.lineHeight(TYPE.dataLabel) - 0.5,
            TYPE.dataLabel,
            {
              align: "center",
              role: "value-label",
              chart: id,
              trace: datum.traces?.[s],
            },
          );
        }
      });
    });

    pdf.line(
      plot.left,
      baseline,
      plot.right,
      baseline,
      COLOUR.inkTertiary,
      STROKE.rule,
      {
        kind: "axis",
        chart: id,
        role: "baseline",
      },
    );
    drawXLabels(pdf, id, spec.axis, band.centre, band.step, plot);
  },
});

// ---------------------------------------------------------------------------
// Lines: running totals over periods
// ---------------------------------------------------------------------------

export type LineSeries = Series & {
  values: readonly (number | null)[];
  traces?: readonly (Trace | undefined)[];
};

export type LineChartSpec = {
  id: string;
  height: number;
  series: readonly LineSeries[];
  axis: DateAxis;
  /** Per period, whether it is incomplete: shaded behind the line. */
  partial?: readonly boolean[];
  /**
   * Start the y axis at zero. Off by default for running totals, whose story
   * is the change, not the distance from zero; the axis labels say where it
   * starts.
   */
  zero?: boolean;
};

/** Room right of the plot for the end-of-line value. */
const END_LABEL_ROOM = 30;

export const lineChart = (pdf: ReportDocument, spec: LineChartSpec): Block => ({
  height: () => spec.height,
  draw: (x, top, width) => {
    const id = spec.id;
    const plot = {
      left: x + CHART.yAxisWidth,
      right: x + width - END_LABEL_ROOM,
      top: top + 4,
      bottom: top + spec.height - CHART.xAxisHeight,
    };
    const values = spec.series.flatMap((series) =>
      series.values.filter((value): value is number => value !== null),
    );
    const scale = linearScale({
      min: values.length ? Math.min(...values) : 0,
      max: values.length ? Math.max(...values) : 0,
      start: plot.bottom,
      end: plot.top,
      maxTicks: CHART.maxYTicks,
      zero: spec.zero ?? false,
    });
    const count = spec.axis.dates.length;
    // Points sit at period centres, the same x as a column chart's columns.
    const band = bandScale({
      count,
      start: plot.left,
      end: plot.right,
      fill: 1,
      maxThickness: Infinity,
    });

    // A single period needs no band: its hollow end marker already says it
    // is incomplete, and a band would fill the whole plot.
    (count > 1 ? (spec.partial ?? []) : []).forEach((partial, index) => {
      if (!partial) return;
      const left = Math.max(plot.left, band.centre(index) - band.step / 2);
      const right = Math.min(plot.right, band.centre(index) + band.step / 2);
      pdf.rect(
        left,
        plot.top,
        right - left,
        plot.bottom - plot.top,
        { fill: SERIES.track },
        {
          kind: "mark",
          chart: id,
          role: "partial-band",
          mark: {
            chart: id,
            series: "partial",
            index,
            value: null,
            shape: "band",
            partial: true,
          },
        },
      );
    });

    drawYAxis(pdf, id, scale, plot, x);

    for (const series of spec.series) {
      // A run of consecutive non-null points is one stroke; a null breaks it.
      let run: { x: number; y: number }[] = [];
      const flush = () => {
        if (run.length >= 2) {
          pdf.polyline(run, series.colour, STROKE.line, {
            chart: id,
            mark: {
              chart: id,
              series: series.key,
              index: -1,
              value: null,
              shape: "line",
            },
          });
        }
        run = [];
      };
      series.values.forEach((value, index) => {
        const px = band.centre(index);
        if (value === null) {
          pdf.record({
            kind: "mark",
            x: px,
            y: plot.bottom,
            w: 0,
            h: 0,
            chart: id,
            mark: {
              chart: id,
              series: series.key,
              index,
              value: null,
              shape: "point",
            },
          });
          flush();
          return;
        }
        const py = scale.at(value);
        run.push({ x: px, y: py });
        pdf.record({
          kind: "mark",
          x: px,
          y: py,
          w: 0,
          h: 0,
          chart: id,
          trace: series.traces?.[index],
          mark: {
            chart: id,
            series: series.key,
            index,
            value,
            shape: "point",
            partial: spec.partial?.[index],
          },
        });
      });
      flush();

      // The end marker and its value: where the total stood.
      const lastIndex = series.values.reduce<number>(
        (last, value, index) => (value === null ? last : index),
        -1,
      );
      if (lastIndex >= 0) {
        const value = series.values[lastIndex] as number;
        const px = band.centre(lastIndex);
        const py = scale.at(value);
        const partial = spec.partial?.[lastIndex];
        pdf.circle(
          px,
          py,
          CHART.markerRadius,
          partial
            ? { fill: COLOUR.paper, stroke: series.colour, weight: STROKE.rule }
            : { fill: series.colour },
          { chart: id, role: "end-marker" },
        );
        pdf.text(
          valueText(value),
          px + CHART.markerRadius + 3,
          py - pdf.lineHeight(TYPE.dataLabel) / 2,
          TYPE.dataLabel,
          {
            role: "value-label",
            chart: id,
            trace: series.traces?.[lastIndex],
          },
        );
      }
    }

    pdf.line(
      plot.left,
      plot.bottom,
      plot.right,
      plot.bottom,
      COLOUR.inkTertiary,
      STROKE.rule,
      { kind: "axis", chart: id, role: "baseline" },
    );
    drawXLabels(pdf, id, spec.axis, band.centre, band.step, plot);
  },
});

// ---------------------------------------------------------------------------
// Grouped horizontal bars: categories with long names (cities, populations)
// ---------------------------------------------------------------------------

export type BarRow = {
  label: string;
  values: readonly (number | null)[];
  traces?: readonly (Trace | undefined)[];
  /** A short note printed after the bars, in the accent: "No live driver". */
  flag?: string;
};

export type GroupedBarSpec = {
  id: string;
  series: readonly Series[];
  rows: readonly BarRow[];
  /** Width of the category label column; long labels wrap to two lines. */
  labelWidth?: number;
  /** Thickness of one bar. */
  barThickness?: number;
};

const BAR_ROW_PADDING = 5;
/** A bar thick enough that two value labels at adjacent bar ends do not overlap. */
const DEFAULT_BAR = 6.5;
const BAR_LABEL_ROOM = 64;

const barRowHeight = (spec: GroupedBarSpec) => {
  const thickness = spec.barThickness ?? DEFAULT_BAR;
  const n = Math.max(1, spec.series.length);
  return Math.max(
    n * thickness + (n - 1) * CHART.pairGap + BAR_ROW_PADDING,
    2 * TYPE.axis.size * TYPE.axis.leading + 2,
  );
};

export const groupedBars = (
  pdf: ReportDocument,
  spec: GroupedBarSpec,
): Block => ({
  height: () => spec.rows.length * barRowHeight(spec) + CHART.xAxisHeight + 2,
  draw: (x, top, width) => {
    const id = spec.id;
    const labelWidth = spec.labelWidth ?? 92;
    const rowHeight = barRowHeight(spec);
    const plot = {
      left: x + labelWidth + SPACE.sm,
      right: x + width - BAR_LABEL_ROOM,
      top,
      bottom: top + spec.rows.length * rowHeight,
    };
    const values = spec.rows.flatMap((row) =>
      row.values.filter((value): value is number => value !== null),
    );
    const scale = linearScale({
      min: 0,
      max: Math.max(0, ...values),
      start: plot.left,
      end: plot.right,
      maxTicks: CHART.maxYTicks,
      zero: true,
    });
    for (const tick of scale.ticks) {
      const px = scale.at(tick);
      if (tick !== 0) {
        pdf.line(
          px,
          plot.top,
          px,
          plot.bottom,
          COLOUR.hairline,
          STROKE.hairline,
          { kind: "grid", chart: id, role: "gridline" },
        );
      }
      pdf.text(tickLabel(tick, scale.max), px, plot.bottom + 2.5, TYPE.axis, {
        align: "center",
        role: "x-tick",
        chart: id,
      });
    }

    const thickness = spec.barThickness ?? DEFAULT_BAR;
    const n = Math.max(1, spec.series.length);
    const groupHeight = n * thickness + (n - 1) * CHART.pairGap;
    const baseline = scale.at(0);

    spec.rows.forEach((row, index) => {
      const rowTop = plot.top + index * rowHeight;
      const groupTop = rowTop + (rowHeight - groupHeight) / 2;
      const labelHeight = pdf.measure(row.label, TYPE.axis, labelWidth, 2);
      pdf.text(
        row.label,
        x + labelWidth,
        rowTop + (rowHeight - labelHeight) / 2,
        TYPE.axis,
        {
          align: "right",
          width: labelWidth,
          maxLines: 2,
          role: "category",
          chart: id,
        },
      );
      let tipRight = baseline;
      spec.series.forEach((series, s) => {
        const value = row.values[s];
        const y = groupTop + s * (thickness + CHART.pairGap);
        const mark = {
          chart: id,
          series: series.key,
          index,
          value,
          shape: "bar" as const,
          baseline,
        };
        if (value === null) {
          pdf.record({
            kind: "mark",
            x: baseline,
            y,
            w: 0,
            h: thickness,
            mark,
            chart: id,
            trace: row.traces?.[s],
          });
          return;
        }
        const end = scale.at(value);
        pdf.rect(
          baseline,
          y,
          end - baseline,
          thickness,
          { fill: series.colour },
          { mark, chart: id },
        );
        const labelLeft = end + 2;
        pdf.text(
          valueText(value),
          labelLeft,
          y + thickness / 2 - pdf.lineHeight(TYPE.dataLabel) / 2,
          TYPE.dataLabel,
          {
            role: "value-label",
            chart: id,
            trace: row.traces?.[s],
          },
        );
        tipRight = Math.max(
          tipRight,
          labelLeft + pdf.lineWidth(valueText(value), TYPE.dataLabel),
        );
      });
      if (row.flag) {
        pdf.text(
          row.flag,
          Math.max(tipRight + SPACE.xs, plot.left + SPACE.xs),
          rowTop + (rowHeight - pdf.lineHeight(TYPE.dataLabel)) / 2,
          { ...TYPE.dataLabel, colour: COLOUR.accent, style: "bold" },
          {
            role: "flag",
            chart: id,
          },
        );
      }
    });
    pdf.line(
      baseline,
      plot.top,
      baseline,
      plot.bottom,
      COLOUR.inkTertiary,
      STROKE.rule,
      { kind: "axis", chart: id, role: "baseline" },
    );
  },
});

// ---------------------------------------------------------------------------
// A proportion: one whole split into parts
// ---------------------------------------------------------------------------

export type ProportionPart = {
  key: string;
  label: string;
  value: number;
  colour: Rgb;
  trace?: Trace;
};

export type ProportionSpec = {
  id: string;
  parts: readonly ProportionPart[];
  /** Print each part's share inside its segment where it fits. */
  sharesInside?: boolean;
};

const shareText = (value: number, total: number) => {
  const share = (value / total) * 100;
  return share > 0 && share < 1 ? "<1%" : `${Math.round(share)}%`;
};

export const proportionBar = (
  pdf: ReportDocument,
  spec: ProportionSpec,
): Block => {
  const total = spec.parts.reduce((sum, part) => sum + part.value, 0);
  const legendItems = () =>
    spec.parts.map(
      (part) =>
        `${part.label}  ${valueText(part.value)}${total > 0 ? ` (${shareText(part.value, total)})` : ""}`,
    );
  const legendLayout = (width: number) => {
    // A grid of equal columns, so the items line up row to row; returns
    // rows of [index, x offset].
    const items = legendItems();
    const columnWidth = Math.max(
      0,
      ...items.map((item) => 8 + pdf.lineWidth(item, TYPE.axis) + SPACE.md),
    );
    const columns = Math.max(
      1,
      Math.min(
        items.length,
        Math.floor((width + SPACE.md) / Math.max(1, columnWidth)),
      ),
    );
    const rows: { index: number; offset: number }[][] = [];
    items.forEach((_, index) => {
      if (index % columns === 0) rows.push([]);
      rows[rows.length - 1].push({
        index,
        offset: (index % columns) * columnWidth,
      });
    });
    return rows.length ? rows : [[]];
  };
  const legendRowHeight = pdf.lineHeight(TYPE.axis) + 1;
  return {
    height: (width) =>
      CHART.proportionHeight +
      SPACE.xs +
      legendLayout(width).length * legendRowHeight,
    draw: (x, top, width) => {
      const id = spec.id;
      pdf.rect(
        x,
        top,
        width,
        CHART.proportionHeight,
        { fill: SERIES.track },
        { kind: "mark", chart: id, role: "track" },
      );
      if (total > 0) {
        const visible = spec.parts.filter((part) => part.value > 0);
        const gaps = CHART.surfaceGap * Math.max(0, visible.length - 1);
        const usable = width - gaps;
        let left = x;
        spec.parts.forEach((part, index) => {
          const w = part.value > 0 ? (part.value / total) * usable : 0;
          pdf.rect(
            left,
            top,
            w,
            CHART.proportionHeight,
            { fill: part.colour },
            {
              chart: id,
              mark: {
                chart: id,
                series: part.key,
                index,
                value: part.value,
                shape: "segment",
              },
            },
          );
          if (spec.sharesInside && w > 0) {
            const label = shareText(part.value, total);
            if (pdf.lineWidth(label, TYPE.axis) + 4 <= w) {
              pdf.text(
                label,
                left + 2,
                top + (CHART.proportionHeight - pdf.lineHeight(TYPE.axis)) / 2,
                { ...TYPE.axis, colour: textOn(part.colour) },
                { role: "share-label", chart: id },
              );
            }
          }
          if (w > 0) left += w + CHART.surfaceGap;
        });
      }
      const items = legendItems();
      legendLayout(width).forEach((rowItems, rowIndex) => {
        const y =
          top + CHART.proportionHeight + SPACE.xs + rowIndex * legendRowHeight;
        for (const { index, offset } of rowItems) {
          const part = spec.parts[index];
          pdf.rect(
            x + offset,
            y + 1.5,
            5,
            5,
            { fill: part.colour },
            { kind: "legend", chart: id, role: "swatch" },
          );
          pdf.text(items[index], x + offset + 8, y, TYPE.axis, {
            role: "legend",
            chart: id,
            trace: part.trace,
            kind: "legend",
          });
        }
      });
    },
  };
};

// ---------------------------------------------------------------------------
// Legend, and a grid of small multiples
// ---------------------------------------------------------------------------

export type LegendEntry = {
  label: string;
  colour: Rgb;
  hollow?: boolean;
  band?: boolean;
};

/** One line of swatches, right-aligned or left-aligned. */
export const legend = (
  pdf: ReportDocument,
  entries: readonly LegendEntry[],
  { align = "left", chart }: { align?: "left" | "right"; chart?: string } = {},
): Block => {
  const itemWidth = (entry: LegendEntry) =>
    8 + pdf.lineWidth(entry.label, TYPE.axis) + SPACE.md;
  const total = () =>
    entries.reduce((sum, entry) => sum + itemWidth(entry), 0) -
    (entries.length ? SPACE.md : 0);
  return {
    height: () => (entries.length ? pdf.lineHeight(TYPE.axis) : 0),
    draw: (x, top, width) => {
      let left = align === "right" ? x + width - total() : x;
      for (const entry of entries) {
        const swatch = entry.hollow
          ? { fill: COLOUR.paper, stroke: entry.colour, weight: STROKE.rule }
          : { fill: entry.colour };
        pdf.rect(
          left + (entry.hollow ? STROKE.rule / 2 : 0),
          top + 1.5 + (entry.hollow ? STROKE.rule / 2 : 0),
          entry.hollow ? 5 - STROKE.rule : 5,
          entry.hollow ? 5 - STROKE.rule : 5,
          swatch,
          { kind: "legend", role: "swatch", chart },
        );
        pdf.text(entry.label, left + 8, top, TYPE.axis, {
          kind: "legend",
          role: "legend",
          chart,
        });
        left += itemWidth(entry);
      }
    },
  };
};

/** Blocks laid out `columns` across, row by row: small multiples. */
export const grid = (
  blocks: readonly Block[],
  columns: number,
  {
    gutter = SPACE.gutter,
    rowGap = SPACE.md,
  }: { gutter?: number; rowGap?: number } = {},
): Block => {
  const cellWidth = (width: number) =>
    (width - gutter * (columns - 1)) / columns;
  const rows = () => {
    const out: Block[][] = [];
    for (let start = 0; start < blocks.length; start += columns)
      out.push(blocks.slice(start, start + columns));
    return out;
  };
  const rowHeight = (row: Block[], width: number) =>
    Math.max(0, ...row.map((block) => block.height(cellWidth(width))));
  return {
    height: (width) => {
      const all = rows();
      return (
        all.reduce((sum, row) => sum + rowHeight(row, width), 0) +
        rowGap * Math.max(0, all.length - 1)
      );
    },
    draw: (x, top, width) => {
      let y = top;
      rows().forEach((row, rowIndex) => {
        if (rowIndex > 0) y += rowGap;
        row.forEach((block, column) =>
          block.draw(
            x + column * (cellWidth(width) + gutter),
            y,
            cellWidth(width),
          ),
        );
        y += rowHeight(row, width);
      });
    },
  };
};

/**
 * A chart, or in its place a short statement that there is nothing to
 * plot, at the same height so the page does not reflow. An all-zero chart
 * would draw bare axes that read as broken; this says what is true instead.
 */
export const orEmpty = (
  pdf: ReportDocument,
  chart: Block,
  empty: boolean,
  message: string,
): Block =>
  empty
    ? {
        height: (width) => chart.height(width),
        draw: (x, y, width) => {
          const height = chart.height(width);
          pdf.line(
            x,
            y + height,
            x + width,
            y + height,
            COLOUR.hairline,
            STROKE.hairline,
            { kind: "axis", role: "empty-baseline" },
          );
          const textHeight = pdf.measure(
            message,
            TYPE.note,
            width - 2 * SPACE.md,
          );
          pdf.text(
            message,
            x + width / 2,
            y + (height - textHeight) / 2,
            TYPE.note,
            {
              align: "center",
              width: width - 2 * SPACE.md,
              role: "empty-message",
            },
          );
        },
      }
    : chart;
