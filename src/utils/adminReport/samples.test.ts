import { REPORT_FONTS, REPORT_LOGO } from "../../testing/adminReportAssets";
import { printedMatchesCsv } from "../../testing/reportCsvTrace";
import {
  FIXTURE_NOW,
  reportDatasetFixture,
} from "../../testing/reportDatasetFixture";
import { buildCsvExportFiles, exportStamp } from "../adminExportFiles";
import type { DrawRecord } from "./document";
import { buildSamplePages, tracedRecords } from "./samples";
import { contentBox, PAGE } from "./tokens";

/**
 * The phase 1 design samples as whole documents (SCRUM-837), across the
 * reporting ranges the redesign must handle: an empty database, one day, a
 * week, 30 and 90 days, a year, and a large synthetic dataset (366 days,
 * 200 cities).
 *
 * Layout rules are checked from the draw log: nothing outside the printable
 * area, no text over text, no chart split across pages, no orphaned heading,
 * no blank page, the header repeated on every page a table runs onto, and
 * accurate page numbers. Every printed count is checked against the CSV cell
 * of the same export. A passing run is necessary, not sufficient: the
 * rendered pages are also inspected by eye (see the PR).
 */

const CASES = {
  empty: { days: 1, empty: true },
  "1d": { days: 1 },
  "7d": { days: 7 },
  "30d": { days: 30 },
  "90d": { days: 90 },
  "365d": { days: 365 },
  large: { days: 366, cities: 200 },
} as const;

type Case = keyof typeof CASES;

const cache = new Map<Case, ReturnType<typeof build>>();
const build = (name: Case) => {
  const dataset = reportDatasetFixture(CASES[name]);
  const rendered = buildSamplePages(dataset, {
    fonts: REPORT_FONTS,
    logo: REPORT_LOGO,
  });
  return {
    ...rendered,
    dataset,
    files: buildCsvExportFiles(dataset, exportStamp(FIXTURE_NOW)),
  };
};
const get = (name: Case) => {
  if (!cache.has(name)) cache.set(name, build(name));
  return cache.get(name)!;
};

const EPS = 0.5;

const overlaps = (a: DrawRecord, b: DrawRecord) =>
  a.page === b.page &&
  a.x < b.x + b.w - EPS &&
  b.x < a.x + a.w - EPS &&
  a.y < b.y + b.h - EPS &&
  b.y < a.y + a.h - EPS;

const describeBox = (entry: DrawRecord) =>
  `p${entry.page} ${entry.kind}/${entry.role ?? ""} "${entry.text ?? ""}" @${entry.x.toFixed(1)},${entry.y.toFixed(1)} ${entry.w.toFixed(1)}x${entry.h.toFixed(1)}`;

describe.each(Object.keys(CASES) as Case[])(
  "the design samples for %s",
  (name) => {
    it("keep every box inside the printable area of its page's orientation", () => {
      const { log, pdf } = get(name);
      const outside = log
        .filter((entry) => entry.kind !== "chrome")
        .filter((entry) => {
          const box = contentBox(pdf.orientationOf(entry.page));
          return (
            entry.x < box.left - EPS ||
            entry.x + entry.w > box.right + EPS ||
            entry.y < box.top - EPS ||
            entry.y + entry.h > box.bottom + EPS
          );
        })
        .map(describeBox);
      expect(outside).toEqual([]);
    });

    it("keep the header and footer inside the page", () => {
      const { log, pdf } = get(name);
      for (const entry of log.filter((e) => e.kind === "chrome")) {
        const { width, height } = PAGE[pdf.orientationOf(entry.page)];
        expect(entry.x).toBeGreaterThanOrEqual(0);
        expect(entry.x + entry.w).toBeLessThanOrEqual(width);
        expect(entry.y).toBeGreaterThanOrEqual(0);
        expect(entry.y + entry.h).toBeLessThanOrEqual(height);
      }
    });

    it("never set text over text", () => {
      const { log } = get(name);
      const text = log.filter(
        (entry) =>
          entry.kind === "text" ||
          entry.kind === "legend" ||
          entry.kind === "chrome",
      );
      const textOnly = text.filter((entry) => entry.text !== undefined);
      const collisions: string[] = [];
      for (let i = 0; i < textOnly.length; i += 1) {
        for (let j = i + 1; j < textOnly.length; j += 1) {
          if (overlaps(textOnly[i], textOnly[j]))
            collisions.push(
              `${describeBox(textOnly[i])}  ×  ${describeBox(textOnly[j])}`,
            );
        }
      }
      expect(collisions).toEqual([]);
    });

    it("never set a label over a bar, column or point it does not belong inside", () => {
      const { log } = get(name);
      const labels = log.filter(
        (entry) =>
          entry.kind === "text" &&
          ["value-label", "flag", "x-tick", "y-tick", "category"].includes(
            entry.role ?? "",
          ),
      );
      const solid = log.filter(
        (entry) =>
          entry.kind === "mark" &&
          entry.mark &&
          ["column", "bar", "segment"].includes(entry.mark.shape) &&
          entry.w > 0 &&
          entry.h > 0,
      );
      const hits: string[] = [];
      for (const label of labels) {
        for (const mark of solid) {
          if (overlaps(label, mark))
            hits.push(`${describeBox(label)}  ×  ${describeBox(mark)}`);
        }
      }
      expect(hits).toEqual([]);
    });

    it("draw every chart whole on one page", () => {
      const { log } = get(name);
      const pagesByChart = new Map<string, Set<number>>();
      for (const entry of log) {
        if (!entry.chart || entry.table) continue;
        if (entry.role?.startsWith("table")) continue;
        const pages = pagesByChart.get(entry.chart) ?? new Set<number>();
        pages.add(entry.page);
        pagesByChart.set(entry.chart, pages);
      }
      const split = [...pagesByChart]
        .filter(([, pages]) => pages.size > 1)
        .map(([chart]) => chart);
      expect(split).toEqual([]);
    });

    it("leave no page blank and no heading last on its page", () => {
      const { log, pageCount } = get(name);
      for (let page = 1; page <= pageCount; page += 1) {
        const content = log.filter(
          (entry) => entry.page === page && entry.kind !== "chrome",
        );
        expect(content.length).toBeGreaterThan(0);
        const last = content.reduce((lowest, entry) =>
          entry.y + entry.h > lowest.y + lowest.h ? entry : lowest,
        );
        expect([
          "section-title",
          "lede",
          "section-rule",
          "figure-title",
          "table-title",
          "kicker",
        ]).not.toContain(last.role);
      }
    });

    it("number every page, as 'Page n of N'", () => {
      const { log, pageCount } = get(name);
      const numbers = log.filter(
        (entry) => entry.kind === "chrome" && entry.text?.startsWith("Page "),
      );
      expect(numbers.map((entry) => entry.text)).toEqual(
        Array.from(
          { length: pageCount },
          (_, i) => `Page ${i + 1} of ${pageCount}`,
        ),
      );
      expect(numbers.map((entry) => entry.page)).toEqual(
        Array.from({ length: pageCount }, (_, i) => i + 1),
      );
    });

    it("repeat a table's header, and mark its title continued, on every page it runs onto", () => {
      const { log } = get(name);
      const tables = new Set(
        log.filter((e) => e.table).map((e) => e.table!.id),
      );
      for (const id of tables) {
        const cells = log.filter((e) => e.table?.id === id);
        const bodyPages = new Set(
          cells.filter((c) => c.table!.section === "body").map((c) => c.page),
        );
        const headPages = new Set(
          cells.filter((c) => c.table!.section === "head").map((c) => c.page),
        );
        expect([...bodyPages].filter((page) => !headPages.has(page))).toEqual(
          [],
        );
        const first = Math.min(...bodyPages);
        for (const page of bodyPages) {
          if (page === first) continue;
          const titled = log.some(
            (e) =>
              e.page === page &&
              e.chart === id &&
              e.role === "table-title-continued",
          );
          if (log.some((e) => e.chart === id && e.role === "table-title"))
            expect(titled).toBe(true);
        }
      }
    });

    it("print every traced number exactly as its CSV cell holds it", () => {
      const { log, files } = get(name);
      const traced = tracedRecords(log);
      expect(traced.length).toBeGreaterThan(name === "empty" ? 0 : 50);
      const mismatches = traced
        .map((entry) => ({
          entry,
          check: printedMatchesCsv(entry.text!, entry.trace!, files),
        }))
        .filter(({ check }) => !check.ok)
        .map(
          ({ entry, check }) =>
            `${describeBox(entry)} csv=${check.csv} ${JSON.stringify(entry.trace)}`,
        );
      expect(mismatches).toEqual([]);
    });

    it("put the landscape appendix last, after every portrait page", () => {
      const { pdf, pageCount } = get(name);
      const orientations = Array.from({ length: pageCount }, (_, i) =>
        pdf.orientationOf(i + 1),
      );
      const firstLandscape = orientations.indexOf("landscape");
      expect(firstLandscape).toBeGreaterThan(0);
      expect(
        orientations.slice(firstLandscape).every((o) => o === "landscape"),
      ).toBe(true);
      expect(
        orientations.slice(0, firstLandscape).every((o) => o === "portrait"),
      ).toBe(true);
    });
  },
);

describe("population labels", () => {
  const text = (name: Case, page?: (p: number) => boolean) =>
    get(name)
      .log.filter((entry) => entry.text && (!page || page(entry.page)))
      .map((entry) => entry.text!)
      .join("\n");

  it("say who every figure counts, with reader-facing words", () => {
    const { log } = get("30d");
    const subtitles = log
      .filter((entry) => entry.role === "figure-subtitle")
      .map((entry) => entry.text!)
      .join(" ");
    expect(subtitles).toMatch(/Staff excluded/);
    expect(subtitles).toMatch(/Staff included/);
    expect(subtitles).toMatch(/Search enabled/);
    expect(subtitles).toMatch(/Live search/);
    expect(subtitles).toMatch(/Estimated/);
    expect(subtitles).toMatch(/[Ss]urviving records/);
  });

  it("label the weekday chart search enabled and the city chart live search, never the reverse", () => {
    const { log } = get("30d");
    const subtitleOf = (chart: string) => {
      const marksPage = log.find((e) => e.chart === chart)!.page;
      const titles = log
        .filter((e) => e.page === marksPage && e.role === "figure-subtitle")
        .map((e) => e.text!);
      return titles;
    };
    expect(
      subtitleOf("weekday").some((t) =>
        /^Search enabled · any co-op dates · Staff included/.test(t),
      ),
    ).toBe(true);
    expect(
      subtitleOf("city").some((t) => /^Live search · Staff included/.test(t)),
    ).toBe(true);
  });

  it("keep the engineering names of the definition sets out of everything before the appendix", () => {
    const { pdf, pageCount } = get("30d");
    const firstLandscape =
      Array.from({ length: pageCount }, (_, i) =>
        pdf.orientationOf(i + 1),
      ).indexOf("landscape") + 1;
    const body = text("30d", (page) => page < firstLandscape);
    expect(body).not.toMatch(/\blegacy\b/i);
    expect(body).not.toMatch(/\bshared definitions?\b/i);
    expect(text("30d", (page) => page >= firstLandscape)).toMatch(/legacy/);
  });

  it("separate the selected period from the current snapshot on the first page", () => {
    const kickers = get("30d")
      .log.filter((e) => e.page === 1 && e.role === "kicker")
      .map((e) => e.text);
    // Kickers are set in capitals, and logged as drawn.
    expect(kickers).toEqual(
      expect.arrayContaining(["SELECTED REPORTING PERIOD", "CURRENT SNAPSHOT"]),
    );
  });

  it("show a migration caveat only for a range that reaches back to it", () => {
    // The dictionary appendix quotes every limitation, so look before it.
    const beforeAppendix = (name: Case) => {
      const { pdf, pageCount } = get(name);
      const firstLandscape =
        Array.from({ length: pageCount }, (_, i) =>
          pdf.orientationOf(i + 1),
        ).indexOf("landscape") + 1;
      return text(name, (page) => page < firstLandscape);
    };
    expect(beforeAppendix("30d")).not.toMatch(/2024-10-21/);
    expect(beforeAppendix("large")).not.toMatch(/2024-10-21/);
    expect(beforeAppendix("30d")).not.toMatch(
      /carpool_search table was introduced/,
    );

    // A range reaching back past both dates. The fixture always ends on
    // 2026-12-08 and a range is at most 366 days, so move its start only:
    // the rule reads nothing else.
    const year = reportDatasetFixture({ days: 365 });
    const reaching = {
      ...year,
      campaign: {
        ...year.campaign,
        metadata: { ...year.campaign.metadata, startDate: "2024-10-01" },
      },
    };
    const long = buildSamplePages(reaching, {
      fonts: REPORT_FONTS,
      logo: REPORT_LOGO,
    });
    const firstLandscape =
      Array.from({ length: long.pageCount }, (_, i) =>
        long.pdf.orientationOf(i + 1),
      ).indexOf("landscape") + 1;
    const longText = long.log
      .filter((e) => e.text && e.page < firstLandscape)
      .map((e) => e.text)
      .join("\n");
    expect(longText).toMatch(/2024-10-21/);
    expect(longText).toMatch(/carpool_search/);
  });
});

describe("edge cases", () => {
  it("say there is nothing to show for an empty database instead of drawing bare axes", () => {
    const { log } = get("empty");
    expect(
      log.filter((e) => e.role === "empty-message").length,
    ).toBeGreaterThanOrEqual(5);
    expect(
      log.filter(
        (e) => e.kind === "mark" && e.mark?.shape === "column" && e.h > 0,
      ),
    ).toEqual([]);
  });

  it("cap the city chart at its largest cities, keep Unknown and Other, and put every city in the table", () => {
    const { log, dataset } = get("large");
    const categories = log
      .filter((e) => e.chart === "city" && e.role === "category")
      .map((e) => e.text);
    expect(categories.length).toBeLessThanOrEqual(12 + 2);
    expect(categories).toContain("Unknown");
    const tableRows = new Set(
      log
        .filter(
          (e) => e.table?.id === "city-table" && e.table.section === "body",
        )
        .map((e) => e.table!.row),
    );
    expect(tableRows.size).toBe(dataset.legacyStats.supplyByCity.length);
  });

  it("run the large dataset's city table across several pages", () => {
    const { log } = get("large");
    const pages = new Set(
      log.filter((e) => e.table?.id === "city-table").map((e) => e.page),
    );
    expect(pages.size).toBeGreaterThan(2);
  });
});
