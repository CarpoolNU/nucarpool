import fs from "fs";
import path from "path";
import {
  CONTENT_BOTTOM_GAP,
  CONTENT_TOP,
  type DrawRecord,
  MARGIN,
  renderReportPdf,
  type RenderedReport,
} from "./adminReportPdf";
import {
  buildReportModel,
  printedValues,
  type ReportModel,
} from "./adminReportModel";
import {
  buildCsvExportFiles,
  exportStamp,
  type CsvFile,
} from "./adminExportFiles";
import {
  FIXTURE_NOW,
  reportDatasetFixture,
} from "../testing/reportDatasetFixture";
import { printedMatchesCsv } from "../testing/reportCsvTrace";

/**
 * The admin PDF report, generated for real in jest (SCRUM-832).
 *
 * jsPDF needs no canvas for text, vectors and tables, so this builds the
 * actual document with the actual embedded fonts; only the chart images are
 * stubbed, because Chart.js needs a canvas jsdom and Node do not have. The
 * renderer's draw log records every box and string it wrote, which is what
 * "printed" means below: the layout rules are checked against it, and so is
 * the promise that every number in the PDF equals its CSV cell.
 */

const FONT_DIR = path.join(__dirname, "../../public/fonts/report");
const font = (file: string) =>
  fs.readFileSync(path.join(FONT_DIR, file)).toString("base64");
const FONTS = {
  montserratRegular: font("Montserrat-Regular.ttf"),
  montserratBold: font("Montserrat-Bold.ttf"),
  latoRegular: font("Lato-Regular.ttf"),
  latoBold: font("Lato-Bold.ttf"),
};
const LOGO = {
  dataUrl: `data:image/png;base64,${fs
    .readFileSync(path.join(__dirname, "../../public/logo.png"))
    .toString("base64")}`,
};
/** A 1x1 PNG: the stand-in for every chart image. */
const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

type Rendered = RenderedReport & {
  model: ReportModel;
  files: CsvFile[];
  charts: string[];
};

const render = async (options: {
  days: number;
  cities?: number;
  empty?: boolean;
}): Promise<Rendered> => {
  const dataset = reportDatasetFixture(options);
  const model = buildReportModel(dataset);
  const charts: string[] = [];
  const rendered = await renderReportPdf(model, {
    fonts: FONTS,
    logo: LOGO,
    renderChart: async (chart, size) => {
      charts.push(chart.id);
      return { dataUrl: PIXEL, widthPx: size.widthPt, heightPx: size.heightPt };
    },
  });
  return {
    ...rendered,
    model,
    charts,
    files: buildCsvExportFiles(dataset, exportStamp(FIXTURE_NOW)),
  };
};

const CASES = [
  ["the maximum range (366 days, 200 cities)", { days: 366, cities: 200 }],
  ["a 30-day range", { days: 30 }],
  ["an empty database", { days: 1, empty: true }],
] as const;

const cache = new Map<string, Promise<Rendered>>();
const rendered = (label: string, options: (typeof CASES)[number][1]) => {
  if (!cache.has(label)) cache.set(label, render(options));
  return cache.get(label)!;
};

const pageSize = (doc: RenderedReport["doc"], page: number) => {
  doc.setPage(page);
  return {
    width: doc.internal.pageSize.getWidth(),
    height: doc.internal.pageSize.getHeight(),
  };
};

const EPSILON = 0.5;

const overlaps = (a: DrawRecord, b: DrawRecord) =>
  a.page === b.page &&
  a.x < b.x + b.w - EPSILON &&
  b.x < a.x + a.w - EPSILON &&
  a.y < b.y + b.h - EPSILON &&
  b.y < a.y + a.h - EPSILON;

describe.each(CASES)("the PDF for %s", (label, options) => {
  const get = () => rendered(label, options);

  it("is a real PDF with more than the cover", async () => {
    const { doc, pageCount } = await get();
    const bytes = Buffer.from(doc.output("arraybuffer"));
    expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pageCount).toBeGreaterThanOrEqual(5);
  });

  it("keeps every box inside the content area, and the header and footer inside the page", async () => {
    const { doc, log } = await get();
    const outside = log.filter((entry) => {
      const { width, height } = pageSize(doc, entry.page);
      const [top, bottom] =
        entry.kind === "chrome"
          ? [0, height]
          : [CONTENT_TOP - EPSILON, height - CONTENT_BOTTOM_GAP + EPSILON];
      return (
        entry.x < MARGIN - EPSILON ||
        entry.x + entry.w > width - MARGIN + EPSILON ||
        entry.y < top ||
        entry.y + entry.h > bottom
      );
    });
    expect(outside).toEqual([]);
  });

  it("never draws two text, chart or table boxes over each other", async () => {
    const { log } = await get();
    const solid = log.filter((entry) =>
      ["text", "value", "chart", "cell", "badge", "logo"].includes(entry.kind),
    );
    const collisions: [DrawRecord, DrawRecord][] = [];
    for (let i = 0; i < solid.length; i += 1) {
      for (let j = i + 1; j < solid.length; j += 1) {
        if (overlaps(solid[i], solid[j])) collisions.push([solid[i], solid[j]]);
      }
    }
    expect(collisions.slice(0, 5)).toEqual([]);
  });

  it("leaves no page without content", async () => {
    const { log, pageCount } = await get();
    for (let page = 1; page <= pageCount; page += 1) {
      expect(
        log.some((entry) => entry.page === page && entry.kind !== "chrome"),
      ).toBe(true);
    }
  });

  it("starts every page of every table with its header", async () => {
    const { log } = await get();
    const cells = log.filter((entry) => entry.table);
    const byTablePage = new Map<string, DrawRecord[]>();
    for (const cell of cells) {
      const key = `${cell.table!.id}@${cell.page}`;
      byTablePage.set(key, [...(byTablePage.get(key) ?? []), cell]);
    }
    expect(byTablePage.size).toBeGreaterThan(0);
    for (const [key, onPage] of byTablePage) {
      const top = Math.min(...onPage.map((cell) => cell.y));
      const first = onPage.filter((cell) => cell.y === top);
      expect({ key, section: first[0].table!.section }).toEqual({
        key,
        section: "head",
      });
    }
  });

  it('numbers every page "Page X of Y" with the right Y', async () => {
    const { log, pageCount } = await get();
    for (let page = 1; page <= pageCount; page += 1) {
      const footers = log.filter(
        (entry) =>
          entry.page === page && /^Page \d+ of \d+$/.test(entry.text ?? ""),
      );
      expect(footers.map((entry) => entry.text)).toEqual([
        `Page ${page} of ${pageCount}`,
      ]);
    }
  });

  it("prints every traced number exactly as its CSV cell holds it", async () => {
    const { log, files, model } = await get();
    const traced = log.filter((entry) => entry.trace);
    const mismatches = traced
      .map((entry) => ({
        text: entry.text!,
        trace: entry.trace!,
        ...printedMatchesCsv(entry.text!, entry.trace!, files),
      }))
      .filter((result) => !result.ok);
    expect(mismatches).toEqual([]);

    // And everything the model says to print with a trace was drawn.
    const drawn = new Set(
      traced.map((entry) => `${JSON.stringify(entry.trace)}=${entry.text}`),
    );
    const notDrawn = printedValues(model)
      .filter(({ cell }) => cell.trace)
      .map(({ cell }) => `${JSON.stringify(cell.trace)}=${cell.text}`)
      .filter((key) => !drawn.has(key));
    expect(notDrawn).toEqual([]);
  });

  it("draws no value without a trace", async () => {
    const { log } = await get();
    expect(
      log.filter((entry) => entry.kind === "value" && !entry.trace),
    ).toEqual([]);
  });
});

describe("the PDF's sections and charts", () => {
  it("draws every chart the model holds, once", async () => {
    const { charts, model } = await rendered(...CASES[1]);
    const inModel = model.sections.flatMap((section) =>
      section.blocks.flatMap((block) =>
        block.type === "chart" ? [block.chart.id] : [],
      ),
    );
    expect(charts).toEqual(inModel);
    expect(charts).toEqual([
      "growth-chart",
      "user-counts-chart",
      "days-frequency-chart",
      "weekday-chart",
      "city-chart",
    ]);
  });

  it("prints the cover's range and generation time, and every section title", async () => {
    const { log } = await rendered(...CASES[1]);
    const text = log.map((entry) => entry.text ?? "");
    expect(text).toContain("NUCarpool Analytics Report");
    expect(text).toContain("Nov 9, 2026 – Dec 8, 2026");
    expect(text.join("\n")).toContain("(2026-12-08 17:00:00 UTC)");
    for (const title of [
      "Summary",
      "Growth over the selected range",
      "Current state at export time",
      "Definitions and limitations",
    ]) {
      expect(text).toContain(title);
    }
  });

  it("puts the definitions on landscape pages and everything else portrait", async () => {
    const { doc, log, pageCount } = await rendered(...CASES[1]);
    const definitionsStart = log.find(
      (entry) => entry.text === "Definitions and limitations",
    )!.page;
    for (let page = 1; page <= pageCount; page += 1) {
      const { width, height } = pageSize(doc, page);
      expect({ page, landscape: width > height }).toEqual({
        page,
        landscape: page >= definitionsStart,
      });
    }
  });

  it("runs the 200-city table onto further pages rather than off the page", async () => {
    const { log } = await rendered(...CASES[0]);
    const pages = new Set(
      log
        .filter((entry) => entry.table?.id === "city-table")
        .map((entry) => entry.page),
    );
    expect(pages.size).toBeGreaterThan(1);
  });
});
