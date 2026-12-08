import {
  BarController,
  BarElement,
  CategoryScale,
  Chart,
  type ChartConfiguration,
  Legend,
  LinearScale,
  LineController,
  LineElement,
  type Plugin,
  PointElement,
  Title,
} from "chart.js";
import type { ChartSpec } from "./adminReportModel";

/**
 * The dashboard's charts, drawn for print (SCRUM-832).
 *
 * The PDF does not reimplement a chart. It takes the config the dashboard
 * component's own builder returns and applies **print overrides** only:
 * no animation, a fixed size, 300 dpi, and the embedded brand fonts at print
 * sizes. Data, colours, labels, stacking and axes are never touched, with
 * one exception: a dataset's `hidden` flag is cleared, because a reader of a
 * PDF cannot click the legend to reveal it. `adminReportCharts.test.ts` pins
 * that the overridden `data` deep-equals the builder's apart from `hidden`.
 *
 * The incomplete-period band is a draw-only plugin: it shades the periods
 * the model marks incomplete and changes no data, label or colour.
 */

/** The print resolution: canvas pixels per printed inch. */
export const PRINT_DPI = 300;

/** Dashboard font sizes are screen pixels on a ~1100px chart; this maps them to print points. */
export const PRINT_FONT_SCALE = 0.6;

const MIN_PRINT_FONT = 6;

type FontLike = { family?: string; size?: number; [key: string]: unknown };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;

/** A deep copy that keeps functions (tooltip callbacks) by reference. */
const clone = <T>(value: T): T => {
  if (Array.isArray(value)) return value.map(clone) as T;
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, clone(inner)]),
    ) as T;
  }
  return value;
};

const printFont = (font: FontLike, family: string): FontLike => ({
  ...font,
  family,
  size: Math.max(
    MIN_PRINT_FONT,
    Math.round((font.size ?? 12) * PRINT_FONT_SCALE * 10) / 10,
  ),
});

/** Every `font` object in the options, rewritten for print. */
const rewriteFonts = (node: unknown, family: string): void => {
  if (!isPlainObject(node)) return;
  for (const [key, value] of Object.entries(node)) {
    if (key === "font" && isPlainObject(value)) {
      node[key] = printFont(value as FontLike, family);
    } else {
      rewriteFonts(value, family);
    }
  }
};

const child = (
  parent: Record<string, unknown>,
  key: string,
): Record<string, unknown> => {
  if (!isPlainObject(parent[key])) parent[key] = {};
  return parent[key] as Record<string, unknown>;
};

/** Gives every text the chart draws a font object, so the rewrite reaches it. */
const ensureFonts = (options: Record<string, unknown>) => {
  const plugins = child(options, "plugins");
  child(child(child(plugins, "legend"), "labels"), "font");
  child(child(plugins, "title"), "font");
  const scales = isPlainObject(options.scales) ? options.scales : {};
  for (const scale of Object.values(scales)) {
    if (!isPlainObject(scale)) continue;
    child(child(scale, "ticks"), "font");
    if (isPlainObject(scale.title)) child(scale.title, "font");
  }
};

export type PrintSize = { widthPt: number; heightPt: number };

/**
 * The builder's config with the print overrides applied. Pure: the input is
 * not modified, and nothing here draws.
 */
export const printConfig = (
  config: ChartConfiguration,
  fontFamily: string,
): ChartConfiguration => {
  const data = clone(config.data);
  for (const dataset of data.datasets) {
    // The one data field print may change: a PDF has no legend to click.
    delete (dataset as { hidden?: boolean }).hidden;
  }
  const options = clone((config.options ?? {}) as Record<string, unknown>);
  ensureFonts(options);
  rewriteFonts(options, fontFamily);
  // Tooltips need a pointer; a printed page has none.
  const plugins = child(options, "plugins");
  plugins.tooltip = { ...child(plugins, "tooltip"), enabled: false };

  return {
    ...config,
    data,
    options: {
      ...options,
      animation: false,
      responsive: false,
      maintainAspectRatio: false,
      // One CSS pixel is drawn as one point, so this gives PRINT_DPI pixels per inch.
      devicePixelRatio: PRINT_DPI / 72,
    },
  } as ChartConfiguration;
};

/** Light shading behind the periods the model marks incomplete. Draws only. */
export const incompleteBandPlugin = (
  incomplete: readonly boolean[],
): Plugin => ({
  id: "reportIncompleteBands",
  beforeDatasetsDraw: (chart) => {
    const x = chart.scales.x;
    if (!x || incomplete.length === 0) return;
    const { top, bottom, left, right } = chart.chartArea;
    const step =
      incomplete.length > 1
        ? Math.abs(x.getPixelForValue(1) - x.getPixelForValue(0))
        : right - left;
    const ctx = chart.ctx;
    ctx.save();
    ctx.fillStyle = "rgba(128, 128, 128, 0.15)";
    incomplete.forEach((flag, index) => {
      if (!flag) return;
      const centre = x.getPixelForValue(index);
      const start = Math.max(left, centre - step / 2);
      const end = Math.min(right, centre + step / 2);
      ctx.fillRect(start, top, end - start, bottom - top);
    });
    ctx.restore();
  },
});

export type ChartImage = { dataUrl: string; widthPx: number; heightPx: number };

let registered = false;

/**
 * Draws a chart on an off-screen canvas and returns it as a PNG. Browser
 * only: jsdom and Node have no canvas, so the PDF tests stub this.
 */
export const renderChartImage = async (
  chart: ChartSpec,
  size: PrintSize,
  fontFamily: string,
): Promise<ChartImage> => {
  if (!registered) {
    Chart.register(
      LineController,
      BarController,
      CategoryScale,
      LinearScale,
      PointElement,
      LineElement,
      BarElement,
      Title,
      Legend,
    );
    registered = true;
  }
  const canvas = document.createElement("canvas");
  canvas.style.width = `${size.widthPt}px`;
  canvas.style.height = `${size.heightPt}px`;
  canvas.width = size.widthPt;
  canvas.height = size.heightPt;

  const config = printConfig(chart.config, fontFamily);
  const instance = new Chart(canvas, {
    ...config,
    plugins: [
      ...(config.plugins ?? []),
      ...(chart.incomplete ? [incompleteBandPlugin(chart.incomplete)] : []),
    ],
  });
  try {
    return {
      dataUrl: instance.toBase64Image("image/png", 1),
      widthPx: canvas.width,
      heightPx: canvas.height,
    };
  } finally {
    instance.destroy();
  }
};
