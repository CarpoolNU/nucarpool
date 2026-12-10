import { REPORT_FONTS, REPORT_LOGO } from "../../testing/adminReportAssets";
import { csvColumn, parseCsv } from "../../testing/reportCsvTrace";
import {
  FIXTURE_NOW,
  reportDatasetFixture,
} from "../../testing/reportDatasetFixture";
import {
  blankOrOrphanedPages,
  chartsSplitAcrossPages,
  chromeOffPage,
  csvMismatches,
  describeBox,
  labelsOverMarks,
  outsidePrintableArea,
  pageNumbers,
  scaledCounts,
  textCollisions,
  tracedRecords,
  untracedDigits,
} from "../../testing/reportLayoutChecks";
import { buildCsvExportFiles, exportStamp } from "../adminExportFiles";
import { METRIC_DEFINITIONS } from "../analyticsMetricDefinitions";
import type { AdminReportDataset } from "../types";
import {
  APPENDIX_TITLE,
  AS_ABOVE,
  buildDetailedReport,
  DETAILED_METHODOLOGY_TITLE,
  DETAILED_REPORT_TITLE,
  DICTIONARY_COLUMNS,
  REPEATABLE,
} from "./detailed";
import type { DrawRecord } from "./document";
import { DAILY_MAX_DAYS, granularityFor } from "./series";

/**
 * The Detailed analytics report (SCRUM-840) as whole documents, across the
 * reporting ranges it must handle: an empty database, one day, a week, the
 * last daily range and the first weekly one, 90 days, a year, and a large
 * synthetic dataset (366 days, 200 cities).
 *
 * What is checked, all from the draw log:
 *
 * - layout: printable area, no text over text or over a mark, no chart split
 *   across pages, no blank page or orphaned heading, accurate page numbers,
 *   every table's header on every page it runs onto, and the landscape
 *   appendix last;
 * - **every number SCRUM-832's report printed is still printed, from its CSV
 *   cell**: every traced value equals its cell, every measured column of
 *   every file that report drew from is printed, and every row of it; and
 *   no other printed digit depends on the data;
 * - the data dictionary equals metric_definitions.csv row for row, reading
 *   "As above." as the row before;
 * - populations: one staff scope per row of headline figures, and the
 *   definition-set names only from the methodology on.
 *
 * A passing run is necessary, not sufficient: every page of every case was
 * also rendered and inspected (see the PR).
 */

const CASES = {
  empty: () => reportDatasetFixture({ days: 1, empty: true }),
  "1d": () => reportDatasetFixture({ days: 1 }),
  "7d": () => reportDatasetFixture({ days: 7 }),
  "30d": () => reportDatasetFixture({ days: DAILY_MAX_DAYS }),
  "31d": () => reportDatasetFixture({ days: DAILY_MAX_DAYS + 1, cities: 40 }),
  "90d": () => reportDatasetFixture({ days: 90 }),
  "365d": () => reportDatasetFixture({ days: 365 }),
  large: () => reportDatasetFixture({ days: 366, cities: 200 }),
} as const;

type Case = keyof typeof CASES;
const NAMES = Object.keys(CASES) as Case[];

const build = (dataset: AdminReportDataset) => ({
  ...buildDetailedReport(dataset, { fonts: REPORT_FONTS, logo: REPORT_LOGO }),
  dataset,
  files: buildCsvExportFiles(dataset, exportStamp(FIXTURE_NOW)),
});

const cache = new Map<Case, ReturnType<typeof build>>();
const get = (name: Case) => {
  if (!cache.has(name)) cache.set(name, build(CASES[name]()));
  return cache.get(name)!;
};

const textOf = (records: readonly DrawRecord[]) =>
  records.map((entry) => entry.text ?? "").join("\n");

const indexOfSection = (log: readonly DrawRecord[], title: string) =>
  log.findIndex(
    (entry) => entry.role === "section-title" && entry.text === title,
  );

/** The tables that may run across pages, and so must repeat their header. */
const SPLITTING_TABLES = [
  "growth-table",
  "city-table",
  "kinds",
  "limitations",
  "dictionary",
];

describe.each(NAMES)("the Detailed report for %s", (name) => {
  it("keeps every box inside the printable area, and the header and footer on the page", () => {
    const { log, pdf } = get(name);
    expect(outsidePrintableArea(log, pdf)).toEqual([]);
    expect(chromeOffPage(log, pdf)).toEqual([]);
  });

  it("never sets text over text, or a label over a mark", () => {
    const { log } = get(name);
    expect(textCollisions(log)).toEqual([]);
    expect(labelsOverMarks(log)).toEqual([]);
  });

  it("draws every chart whole on one page, and leaves no page blank or ending in a heading", () => {
    const { log, pageCount } = get(name);
    expect(chartsSplitAcrossPages(log)).toEqual([]);
    expect(blankOrOrphanedPages(log, pageCount)).toEqual([]);
  });

  it("numbers every page as 'Page n of N'", () => {
    const { log, pageCount } = get(name);
    expect(pageNumbers(log)).toEqual(
      Array.from({ length: pageCount }, (_, i) => ({
        page: i + 1,
        text: `Page ${i + 1} of ${pageCount}`,
      })),
    );
  });

  it("is portrait up to the appendix, and landscape from it to the last page", () => {
    const { log, pageCount, pdf } = get(name);
    const appendix = log[indexOfSection(log, APPENDIX_TITLE)];
    expect(appendix).toBeDefined();
    for (let page = 1; page <= pageCount; page += 1)
      expect(pdf.orientationOf(page)).toBe(
        page < appendix.page ? "portrait" : "landscape",
      );
    // Nothing on the appendix's pages but its heading and the dictionary.
    const stray = log
      .filter((e) => e.page >= appendix.page && e.kind !== "chrome")
      .filter(
        (e) =>
          e.chart !== "dictionary" &&
          !["section-title", "section-rule", "lede"].includes(e.role ?? ""),
      );
    expect(stray.map(describeBox)).toEqual([]);
  });

  it("starts every page a table runs onto with its header, and marks it continued", () => {
    const { log } = get(name);
    for (const id of SPLITTING_TABLES) {
      const cells = log.filter((e) => e.table?.id === id);
      const pages = [...new Set(cells.map((e) => e.page))];
      pages.forEach((page, index) => {
        const head = cells.filter(
          (e) => e.page === page && e.table!.section === "head",
        );
        const body = cells.filter(
          (e) => e.page === page && e.table!.section === "body",
        );
        expect({ id, page, head: head.length > 0 }).toEqual({
          id,
          page,
          head: true,
        });
        expect(Math.max(...head.map((e) => e.y))).toBeLessThan(
          Math.min(...body.map((e) => e.y)),
        );
        if (index > 0)
          expect(
            log.some(
              (e) =>
                e.page === page &&
                e.chart === id &&
                e.role === "table-title-continued",
            ),
          ).toBe(true);
      });
    }
  });

  it("prints every traced number exactly as its CSV cell holds it", () => {
    const { log, files } = get(name);
    // An empty database still prints every snapshot cell, as zeros.
    expect(tracedRecords(log).length).toBeGreaterThan(
      name === "empty" ? 80 : 120,
    );
    expect(csvMismatches(log, files)).toEqual([]);
  });

  it("keeps the definition-set names out of everything before the methodology", () => {
    const { log } = get(name);
    const start = indexOfSection(log, DETAILED_METHODOLOGY_TITLE);
    expect(start).toBeGreaterThan(-1);
    const before = textOf(
      log.slice(0, start).filter((e) => e.kind !== "chrome"),
    );
    expect(before).not.toMatch(/\blegacy\b/i);
    expect(before).not.toMatch(/\bshared\b/i);
  });

  it("names one staff scope for every row of headline figures", () => {
    const { log } = get(name);
    const details = log
      .filter((e) => e.role === "kicker-detail")
      .map((e) => e.text!);
    expect(details.length).toBeGreaterThanOrEqual(4);
    for (const detail of details)
      expect(
        detail.includes("Staff excluded") !== detail.includes("Staff included"),
      ).toBe(true);
  });
});

describe("every number SCRUM-832's report printed", () => {
  /**
   * The CSV data the PDF deliberately does not print, exactly as SCRUM-832's
   * report left it out. Adding to these lists is a decision; a column
   * silently missing from the report is a failure.
   */
  const notPrinted = (dataset: AdminReportDataset) => ({
    files: new Set([
      granularityFor(dataset) === "daily"
        ? "campaign_weekly_series"
        : "campaign_daily_series",
      "line_chart",
    ]),
    // Metadata the first page shows as dates rather than as numbers.
    columns: new Set([
      "campaign_current_state.captured_at_utc",
      "campaign_current_state.collection_date_et",
    ]),
  });

  const printedCells = (log: readonly DrawRecord[]) =>
    tracedRecords(log).map((e) => e.trace!);

  it.each(["30d", "31d", "large"] as const)(
    "prints every measured column of every file it draws from, for %s",
    (name) => {
      const { log, dataset } = get(name);
      const skip = notPrinted(dataset);
      const traced = new Set(
        printedCells(log).map((trace) => `${trace.stem}.${trace.column}`),
      );
      const missing = METRIC_DEFINITIONS.filter(
        (row) =>
          !skip.files.has(row.file) &&
          row.kind !== "label" &&
          !skip.columns.has(`${row.file}.${row.column}`) &&
          !(row.kind === "metadata" && row.file !== "campaign_current_state") &&
          !traced.has(`${row.file}.${row.column}`),
      ).map((row) => `${row.file}.${row.column}`);
      // The period totals sum the daily file even when the growth detail is
      // weekly, so the daily per-day columns are still traced then.
      expect(missing).toEqual([]);
    },
  );

  it.each(["30d", "31d", "large"] as const)(
    "prints every row of every column it prints, for %s",
    (name) => {
      const { log, files } = get(name);
      const rowsByColumn = new Map<string, Set<number>>();
      for (const trace of printedCells(log)) {
        if (trace.row === "sum") continue;
        const key = `${trace.stem}\u0000${trace.column}`;
        rowsByColumn.set(
          key,
          (rowsByColumn.get(key) ?? new Set()).add(trace.row),
        );
      }
      const short: string[] = [];
      for (const [key, rows] of rowsByColumn) {
        const [stem, column] = key.split("\u0000");
        const expected = csvColumn(files, stem, column).length;
        // "No Driver" on the weekday file's Unspecified row is blank by
        // definition, and printed blank.
        const blankLast =
          stem === "days_by_weekday" && column === "No Driver" ? 1 : 0;
        if (rows.size !== expected - blankLast)
          short.push(`${stem}.${column}: ${rows.size} of ${expected}`);
      }
      expect(short).toEqual([]);
      expect(rowsByColumn.size).toBeGreaterThan(40);
    },
  );

  it("prints both of the dashboard's weekday tables, which agree day by day", () => {
    const { log, files } = get("30d");
    const stems = new Set(printedCells(log).map((trace) => trace.stem));
    expect(stems).toContain("days_by_weekday");
    expect(stems).toContain("days_frequency");
    expect(csvColumn(files, "days_frequency", "DriverCount")).toEqual(
      csvColumn(files, "days_by_weekday", "Drivers").slice(0, 7),
    );
  });

  it("prints the request stages with their shares, and says 'conversion' only to deny it", () => {
    const { log } = get("30d");
    const columns = printedCells(log)
      .filter((trace) => trace.stem === "request_funnel")
      .map((trace) => `${trace.column}:${trace.row}`);
    expect(columns.sort()).toEqual(
      [0, 1, 2]
        .flatMap((row) => [
          `Count (current state):${row}`,
          `PercentOfPreviousStage:${row}`,
        ])
        .sort(),
    );
    const sentences = textOf(log)
      .split(/(?<=\.)\s/)
      .filter((sentence) => /conversion/i.test(sentence));
    expect(sentences.length).toBeGreaterThan(0);
    for (const sentence of sentences) expect(sentence).toMatch(/\bnot\b/);
  });
});

describe("untraced numbers", () => {
  it.each(["30d", "31d", "365d", "large"] as const)(
    "are the same whatever the counts, for %s",
    (name) => {
      const original = get(name);
      const changed = build(scaledCounts(original.dataset));
      expect(untracedDigits(changed.log)).toEqual(untracedDigits(original.log));
      expect(textOf(tracedRecords(changed.log))).not.toBe(
        textOf(tracedRecords(original.log)),
      );
    },
  );
});

describe("the data dictionary", () => {
  /** The dictionary's body rows on the page, in order, as printed text. */
  const dictionaryRows = (log: readonly DrawRecord[]) => {
    const rows = new Map<number, Map<number, string>>();
    for (const entry of log) {
      if (entry.table?.id !== "dictionary" || entry.table.section !== "body")
        continue;
      const row = rows.get(entry.table.row) ?? new Map<number, string>();
      row.set(entry.table.column, entry.text ?? "");
      rows.set(entry.table.row, row);
    }
    return [...rows.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, cells]) =>
        [...cells.entries()].sort(([a], [b]) => a - b).map(([, text]) => text),
      );
  };

  it("holds metric_definitions.csv row for row, reading 'As above.' as the row before", () => {
    const { log, files } = get("30d");
    const csv = files.find((file) => file.stem === "metric_definitions")!;
    const [header, ...csvRows] = parseCsv(csv.contents);
    const at = (row: string[], name: string) => row[header.indexOf(name)];

    const printed = dictionaryRows(log);
    const definitions: string[][] = [];
    let file = "";
    let previous: string[] | undefined;
    for (const row of printed) {
      if (row.length === 1) {
        file = row[0].split(".csv")[0];
        previous = undefined;
        continue;
      }
      const resolved = row.map((text, column) =>
        text === AS_ABOVE ? previous![column] : text,
      );
      definitions.push([file, ...resolved]);
      previous = resolved;
    }

    expect(definitions).toHaveLength(csvRows.length);
    const KIND_LABELS: Record<string, string> = {
      historical_series: "Historical series",
      surviving_record_count: "Surviving-record count",
      current_state_snapshot: "Current-state snapshot",
      estimated: "Estimated",
      label: "Label",
      metadata: "Metadata",
    };
    definitions.forEach(
      (
        [stem, column, kind, range, definition, source, population, limits],
        index,
      ) => {
        const expected = csvRows[index];
        expect({ stem, column, kind, range }).toEqual({
          stem: at(expected, "file"),
          column: at(expected, "column"),
          kind: KIND_LABELS[at(expected, "kind")],
          range:
            at(expected, "affected_by_date_range") === "yes" ? "Yes" : "No",
        });
        expect([definition, source, population, limits]).toEqual([
          at(expected, "definition"),
          at(expected, "source"),
          at(expected, "population"),
          at(expected, "limitations"),
        ]);
      },
    );
  });

  it("names each file's definition set once, in the file's heading row", () => {
    const { log } = get("30d");
    const headings = dictionaryRows(log).filter((row) => row.length === 1);
    const files = [...new Set(METRIC_DEFINITIONS.map((entry) => entry.file))];
    expect(headings.map(([text]) => text)).toEqual(
      files.map((file) => {
        const set = METRIC_DEFINITIONS.find(
          (e) => e.file === file,
        )!.definitions;
        return `${file}.csv · ${set} definitions`;
      }),
    );
  });

  it("says 'As above.' only in the repeatable columns, and never on a file's first row", () => {
    const { log } = get("30d");
    const repeatable = DICTIONARY_COLUMNS.flatMap(([, key], index) =>
      REPEATABLE.has(key) ? [index] : [],
    );
    let first = false;
    let saved = 0;
    for (const row of dictionaryRows(log)) {
      if (row.length === 1) {
        first = true;
        continue;
      }
      row.forEach((text, column) => {
        if (text !== AS_ABOVE) return;
        saved += 1;
        expect(first).toBe(false);
        expect(repeatable).toContain(column);
      });
      first = false;
    }
    expect(saved).toBeGreaterThan(20);
  });
});

describe("ranges and edge cases", () => {
  const headOf = (name: Case) =>
    get(name)
      .log.filter(
        (e) => e.table?.id === "growth-table" && e.table.section === "head",
      )
      .map((e) => e.text);

  it(`is per day at exactly ${DAILY_MAX_DAYS} days, and per week beyond`, () => {
    expect(headOf("30d")).toContain("Day");
    expect(headOf("30d")).not.toContain("Days");
    expect(headOf("31d")).toContain("Week of");
    expect(headOf("31d")).toContain("Days");
  });

  it("prints a growth row for every period, and marks only incomplete ones", () => {
    const { log, dataset } = get("31d");
    const firstCells = log.filter(
      (e) =>
        e.table?.id === "growth-table" &&
        e.table.section === "body" &&
        e.table.column === 0,
    );
    const weeks = dataset.campaign.series.weekly;
    expect(firstCells).toHaveLength(weeks.length);
    firstCells.forEach((cell, index) =>
      expect(cell.text!.endsWith(" †")).toBe(!weeks[index].complete),
    );
  });

  it("charts no trend for a single day, and still prints its row", () => {
    const { log } = get("1d");
    expect(log.some((e) => e.chart?.startsWith("growth-") && e.mark)).toBe(
      false,
    );
    expect(
      log.filter(
        (e) =>
          e.table?.id === "growth-table" &&
          e.table.section === "body" &&
          e.table.column === 0,
      ),
    ).toHaveLength(1);
  });

  it("runs the 200-city table onto further pages with every city in it", () => {
    const { log, dataset } = get("large");
    const cities = log.filter(
      (e) =>
        e.table?.id === "city-table" &&
        e.table.section === "body" &&
        e.table.column === 0,
    );
    expect(cities.map((e) => e.text)).toEqual(
      dataset.legacyStats.supplyByCity.map((city) => city.city),
    );
    expect(new Set(cities.map((e) => e.page)).size).toBeGreaterThan(1);
    const chartCities = log.filter(
      (e) => e.chart === "city" && e.role === "category",
    );
    expect(chartCities.length).toBeLessThanOrEqual(12 + 2);
  });

  it("says there is nothing to chart for an empty database, without bare axes or legends", () => {
    const { log } = get("empty");
    expect(
      log.filter((e) => e.kind === "mark" && e.mark && e.h > 0 && e.w > 0),
    ).toEqual([]);
    expect(log.filter((e) => e.role === "legend")).toEqual([]);
    expect(
      log.filter((e) => e.role === "empty-message").length,
    ).toBeGreaterThanOrEqual(3);
  });

  it("opens on the report's own title, and stays a reasonable length", () => {
    for (const name of NAMES) {
      const { log, pageCount } = get(name);
      expect(log.find((e) => e.role === "report-title")?.text).toBe(
        DETAILED_REPORT_TITLE,
      );
      expect(pageCount).toBeLessThanOrEqual(24);
    }
  });

  it("orders the sections as the report promises", () => {
    const { log } = get("90d");
    const titles = log
      .filter((e) => e.role === "section-title")
      .map((e) => e.text);
    expect(titles).toEqual([
      "Growth over the selected period",
      "Accounts and engagement",
      "Marketplace: supply and demand",
      "Carpools and communication",
      DETAILED_METHODOLOGY_TITLE,
      APPENDIX_TITLE,
    ]);
  });
});
