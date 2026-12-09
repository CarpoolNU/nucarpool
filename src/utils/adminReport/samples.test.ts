import { REPORT_FONTS, REPORT_LOGO } from "../../testing/adminReportAssets";
import {
  blankOrOrphanedPages,
  chartsSplitAcrossPages,
  chromeOffPage,
  csvMismatches,
  labelsOverMarks,
  outsidePrintableArea,
  pageNumbers,
  textCollisions,
  tracedRecords,
} from "../../testing/reportLayoutChecks";
import {
  FIXTURE_NOW,
  reportDatasetFixture,
} from "../../testing/reportDatasetFixture";
import { buildCsvExportFiles, exportStamp } from "../adminExportFiles";
import { buildSamplePages } from "./samples";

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

describe.each(Object.keys(CASES) as Case[])(
  "the design samples for %s",
  (name) => {
    it("keep every box inside the printable area of its page's orientation", () => {
      const { log, pdf } = get(name);
      expect(outsidePrintableArea(log, pdf)).toEqual([]);
    });

    it("keep the header and footer inside the page", () => {
      const { log, pdf } = get(name);
      expect(chromeOffPage(log, pdf)).toEqual([]);
    });

    it("never set text over text", () => {
      expect(textCollisions(get(name).log)).toEqual([]);
    });

    it("never set a label over a bar, column or point it does not belong inside", () => {
      expect(labelsOverMarks(get(name).log)).toEqual([]);
    });

    it("draw every chart whole on one page", () => {
      expect(chartsSplitAcrossPages(get(name).log)).toEqual([]);
    });

    it("leave no page blank and no heading last on its page", () => {
      const { log, pageCount } = get(name);
      expect(blankOrOrphanedPages(log, pageCount)).toEqual([]);
    });

    it("number every page, as 'Page n of N'", () => {
      const { log, pageCount } = get(name);
      expect(pageNumbers(log)).toEqual(
        Array.from({ length: pageCount }, (_, i) => ({
          page: i + 1,
          text: `Page ${i + 1} of ${pageCount}`,
        })),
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
      expect(tracedRecords(log).length).toBeGreaterThan(
        name === "empty" ? 0 : 50,
      );
      expect(csvMismatches(log, files)).toEqual([]);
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
