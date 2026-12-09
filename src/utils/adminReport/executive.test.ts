import { REPORT_FONTS, REPORT_LOGO } from "../../testing/adminReportAssets";
import { csvValueFor, printedMatchesCsv } from "../../testing/reportCsvTrace";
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
  textCollisions,
  tracedRecords,
} from "../../testing/reportLayoutChecks";
import {
  buildCsvExportFiles,
  type CsvFile,
  exportStamp,
} from "../adminExportFiles";
import type { Trace } from "../adminReportModel";
import type { AdminReportDataset } from "../types";
import { ratioText, shareText } from "./derived";
import type { DrawRecord } from "./document";
import {
  buildExecutiveReport,
  EXECUTIVE_REPORT_TITLE,
  METHODOLOGY_TITLE,
} from "./executive";
import { integer } from "./format";
import { buildObservations, OBSERVATION_IDS } from "./observations";

/**
 * The Executive report (SCRUM-839) as whole documents, across the reporting
 * ranges it must handle: an empty database, one day, a week, 30 and 90 days,
 * a year, a large synthetic dataset (366 days, 200 cities), and a dataset on
 * which every observation and every derived figure prints.
 *
 * What is checked, all from the draw log:
 *
 * - the first page is the whole summary and nothing else;
 * - layout: printable area, no text over text or over a mark, no chart split
 *   across pages, no blank page or orphaned heading, accurate page numbers,
 *   and a page budget;
 * - **every printed number traces to its CSV cell**: counts by their cell, a
 *   share, ratio or sum recomputed from the cells it names, proportion
 *   legends from their parts, observations from their quotes; and no other
 *   printed digit depends on the data (the report is built twice, from
 *   datasets with different counts, and every untraced digit compared);
 * - populations: reader-facing labels, one weekday chart, request stages as
 *   separate counts, and the definition-set names only in the methodology.
 *
 * A passing run is necessary, not sufficient: every page of every case was
 * also rendered and inspected (see the PR).
 */

/** A dataset on which no derived figure or observation is suppressed. */
const everythingPrints = (): AdminReportDataset => {
  const base = reportDatasetFixture({ days: 30 });
  const lastSeen = {
    under1Day: 400,
    days1To7: 700,
    days7To14: 300,
    days14To30: 450,
    lapsed: 1150,
    beyondMaxAge: 0,
    noSession: 1012,
  };
  return {
    ...base,
    campaign: {
      ...base.campaign,
      current: { ...base.campaign.current, lastSeen },
    },
  };
};

/** No driver has a live search: the ratio is suppressed, its rule replaced. */
const noLiveDriver = (): AdminReportDataset => {
  const base = reportDatasetFixture({ days: 30 });
  const liveSearch = { ...base.campaign.current.liveSearch, DRIVER: 0 };
  return {
    ...base,
    campaign: {
      ...base.campaign,
      current: { ...base.campaign.current, liveSearch },
    },
  };
};

const CASES = {
  empty: () => reportDatasetFixture({ days: 1, empty: true }),
  "1d": () => reportDatasetFixture({ days: 1 }),
  "7d": () => reportDatasetFixture({ days: 7 }),
  "30d": () => reportDatasetFixture({ days: 30 }),
  "90d": () => reportDatasetFixture({ days: 90 }),
  "365d": () => reportDatasetFixture({ days: 365 }),
  large: () => reportDatasetFixture({ days: 366, cities: 200 }),
  everything: everythingPrints,
  noLiveDriver,
} as const;

type Case = keyof typeof CASES;
const NAMES = Object.keys(CASES) as Case[];

const build = (dataset: AdminReportDataset) => ({
  ...buildExecutiveReport(dataset, { fonts: REPORT_FONTS, logo: REPORT_LOGO }),
  dataset,
  files: buildCsvExportFiles(dataset, exportStamp(FIXTURE_NOW)),
});

const cache = new Map<Case, ReturnType<typeof build>>();
const get = (name: Case) => {
  if (!cache.has(name)) cache.set(name, build(CASES[name]()));
  return cache.get(name)!;
};

const sumOf = (files: readonly CsvFile[], traces: readonly Trace[]) =>
  traces.reduce((sum, trace) => sum + Number(csvValueFor(files, trace)), 0);

/** Text of the records, in draw order, joined. */
const textOf = (records: readonly DrawRecord[]) =>
  records.map((entry) => entry.text ?? "").join("\n");

/** Index in the log of the methodology section's title. */
const methodologyStart = (log: readonly DrawRecord[]) =>
  log.findIndex(
    (entry) =>
      entry.role === "section-title" && entry.text === METHODOLOGY_TITLE,
  );

describe.each(NAMES)("the Executive report for %s", (name) => {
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

  it("numbers every page, as 'Page n of N', all portrait", () => {
    const { log, pageCount, pdf } = get(name);
    expect(pageNumbers(log)).toEqual(
      Array.from({ length: pageCount }, (_, i) => ({
        page: i + 1,
        text: `Page ${i + 1} of ${pageCount}`,
      })),
    );
    for (let page = 1; page <= pageCount; page += 1)
      expect(pdf.orientationOf(page)).toBe("portrait");
  });

  it("stays short: at most six pages, and the methodology last", () => {
    const { log, pageCount } = get(name);
    expect(pageCount).toBeLessThanOrEqual(6);
    const start = methodologyStart(log);
    expect(start).toBeGreaterThan(-1);
    expect(log[start].page).toBe(pageCount);
  });

  it("makes the first page the whole summary and nothing else", () => {
    const { log } = get(name);
    const first = log.filter((e) => e.page === 1 && e.kind !== "chrome");
    expect(first.find((e) => e.role === "report-title")?.text).toBe(
      EXECUTIVE_REPORT_TITLE,
    );
    // Kickers are set in capitals, and logged as drawn.
    expect(first.filter((e) => e.role === "kicker").map((e) => e.text)).toEqual(
      ["SELECTED REPORTING PERIOD", "CURRENT SNAPSHOT"].concat(
        buildObservations(get(name).dataset).length ? ["OBSERVATIONS"] : [],
      ),
    );
    // No section opens on it, and every observation is on it.
    expect(first.filter((e) => e.role === "section-title")).toEqual([]);
    expect(log.filter((e) => e.role === "observation" && e.page !== 1)).toEqual(
      [],
    );
    // The summary's closing note is on it, so nothing of the summary spilled.
    expect(textOf(first)).toMatch(/Methodology, last page\./);
    // And the next page opens the first section.
    const second = log.filter((e) => e.page === 2 && e.kind !== "chrome");
    expect(second.find((e) => e.role === "section-title")?.text).toBe(
      "Growth and acquisition",
    );
  });

  it("prints every traced number exactly as its CSV cell holds it", () => {
    const { log, files } = get(name);
    expect(tracedRecords(log).length).toBeGreaterThan(
      name === "empty" ? 20 : 60,
    );
    expect(csvMismatches(log, files)).toEqual([]);
  });

  it("prints every share, ratio and sum as recomputed from the CSV cells it names", () => {
    const { log, files } = get(name);
    const derivedRecords = log.filter((e) => e.derivation);
    const mismatches = derivedRecords
      .map((entry) => {
        const d = entry.derivation!;
        const expected =
          d.kind === "sum"
            ? integer(sumOf(files, d.parts))
            : (d.kind === "share" ? shareText : ratioText)(
                sumOf(files, d.numerator),
                sumOf(files, d.denominator),
              );
        return { entry, expected };
      })
      .filter(({ entry, expected }) => entry.text !== expected)
      .map(
        ({ entry, expected }) => `${describeBox(entry)} expected ${expected}`,
      );
    expect(mismatches).toEqual([]);
    if (name === "everything") expect(derivedRecords).toHaveLength(5);
  });

  it("prints every proportion's counts and shares from its traced parts", () => {
    const { log, files } = get(name);
    const legends = log.filter((e) => e.role === "legend" && e.trace);
    const byChart = new Map<string, DrawRecord[]>();
    for (const entry of legends)
      byChart.set(entry.chart!, [...(byChart.get(entry.chart!) ?? []), entry]);
    for (const [chart, entries] of byChart) {
      const total = sumOf(
        files,
        entries.map((entry) => entry.trace!),
      );
      const expectedShares: string[] = [];
      for (const entry of entries) {
        const match = /^(.+?) {2}([\d,]+)(?: \((.+)\))?$/.exec(entry.text!);
        expect(match).not.toBeNull();
        const [, , count, share] = match!;
        expect(printedMatchesCsv(count, entry.trace!, files).ok).toBe(true);
        const value = Number(csvValueFor(files, entry.trace!));
        const percent = (value / total) * 100;
        const expected =
          percent > 0 && percent < 1 ? "<1%" : `${Math.round(percent)}%`;
        if (total > 0) expect(share).toBe(expected);
        else expect(share).toBeUndefined();
        if (value > 0) expectedShares.push(expected);
      }
      const insideShares = log
        .filter((e) => e.chart === chart && e.role === "share-label")
        .map((e) => e.text!);
      for (const share of insideShares) expect(expectedShares).toContain(share);
    }
  });

  it("prints the observations the rules produce, every quote traced", () => {
    const { log, files, dataset } = get(name);
    const expected = buildObservations(dataset);
    const printed = log
      .filter((e) => e.role === "observation")
      .map((e) => e.text!)
      .join(" ");
    expect(printed).toBe(expected.map((o) => o.text).join(" "));
    for (const observation of expected) {
      for (const quote of observation.quotes) {
        if (quote.kind === "figure") {
          const f = quote.figure;
          expect(quote.text).toBe(
            (f.kind === "share" ? shareText : ratioText)(
              sumOf(files, f.numerator.traces),
              sumOf(files, f.denominator.traces),
            ),
          );
        } else {
          expect(printedMatchesCsv(quote.text, quote.trace, files).ok).toBe(
            true,
          );
        }
      }
    }
    // Every rule but one prints; "no live driver" and "riders per live
    // driver" exclude each other, so the second dataset shows the other.
    if (name === "everything")
      expect(expected.map((o) => o.id)).toEqual(
        OBSERVATION_IDS.filter((id) => id !== "liveRidersNoDriver"),
      );
    if (name === "noLiveDriver")
      expect(expected.map((o) => o.id)).toContain("liveRidersNoDriver");
  });

  it("keeps the definition-set names out of everything before the methodology", () => {
    const { log } = get(name);
    const start = methodologyStart(log);
    const before = textOf(
      log.slice(0, start).filter((e) => e.kind !== "chrome"),
    );
    expect(before).not.toMatch(/\blegacy\b/i);
    expect(before).not.toMatch(/\bshared\b/i);
    expect(textOf(log.slice(start))).toMatch(/shared definitions/);
    expect(textOf(log.slice(start))).toMatch(/legacy definitions/);
  });

  it("names one timeframe and one staff scope for every row of headline figures", () => {
    const { log } = get(name);
    const details = log
      .filter((e) => e.role === "kicker-detail")
      .map((e) => e.text!);
    expect(details.length).toBeGreaterThanOrEqual(6);
    for (const detail of details) {
      const excluded = detail.includes("Staff excluded");
      const included = detail.includes("Staff included");
      expect(excluded !== included).toBe(true);
    }
  });
});

describe("untraced numbers", () => {
  /**
   * Every nonzero count in the dataset, changed: tripled plus seven, so no
   * value survives. Zero stays zero, so what is empty stays empty and the
   * same notes apply. Dates, flags, labels, the definitions version and
   * days-in-range are left alone, since the report prints those as
   * structure rather than as measurements.
   */
  const scaled = (dataset: AdminReportDataset): AdminReportDataset => {
    const keep = new Set(["definitionsVersion", "daysInRange"]);
    const walk = (value: unknown, key?: string): unknown => {
      if (typeof value === "number")
        return keep.has(key ?? "") || value === 0 ? value : value * 3 + 7;
      if (value instanceof Date) return value;
      if (Array.isArray(value)) return value.map((item) => walk(item, key));
      if (value && typeof value === "object")
        return Object.fromEntries(
          Object.entries(value).map(([k, v]) => [k, walk(v, k)]),
        );
      return value;
    };
    return walk(dataset) as AdminReportDataset;
  };

  /** Printed text with a digit that carries no trace of its own. */
  const untracedDigits = (log: readonly DrawRecord[]) =>
    log
      .filter((e) => e.text && /\d/.test(e.text))
      .filter((e) => !e.trace && !e.derivation)
      // Checked elsewhere, or not measurements: a value scale's ticks, a
      // proportion's shares, the observations' quotes, the page numbers.
      .filter(
        (e) =>
          ![
            "y-tick",
            "share-label",
            "observation",
            "observation-number",
          ].includes(e.role ?? ""),
      )
      .filter((e) => !(e.kind === "chrome" && e.text!.startsWith("Page ")))
      // A value axis's ticks (a bar chart's are x-ticks); date ticks stay.
      .filter((e) => !(e.role === "x-tick" && /^[\d,.]+$/.test(e.text!)))
      .map((e) => `${e.role ?? e.kind}: ${e.text}`)
      .sort();

  it.each(["30d", "365d", "large", "everything"] as const)(
    "are the same whatever the counts, for %s",
    (name) => {
      const original = get(name);
      const changed = build(scaled(original.dataset));
      expect(untracedDigits(changed.log)).toEqual(untracedDigits(original.log));
      // The comparison is not vacuous: the scaled report prints other numbers.
      expect(textOf(tracedRecords(changed.log))).not.toBe(
        textOf(tracedRecords(original.log)),
      );
    },
  );
});

describe("populations and the dashboard's charts", () => {
  const subtitleOf = (name: Case, chart: string) => {
    const { log } = get(name);
    const page = log.find((e) => e.chart === chart)!.page;
    return log
      .filter((e) => e.page === page && e.role === "figure-subtitle")
      .map((e) => e.text!);
  };

  it("labels the weekday chart search enabled and the city chart live search, never the reverse", () => {
    expect(
      subtitleOf("30d", "weekday").some((t) =>
        t.startsWith("Search enabled · any co-op dates · Staff included"),
      ),
    ).toBe(true);
    expect(
      subtitleOf("30d", "city").some((t) =>
        t.startsWith("Live search · Staff included"),
      ),
    ).toBe(true);
  });

  it("draws one weekday chart, not the dashboard's two of the same population", () => {
    const { log } = get("30d");
    const weekdayCharts = new Set(
      log
        .filter((e) => e.trace?.stem === "days_by_weekday" && e.chart)
        .map((e) => e.chart),
    );
    expect([...weekdayCharts]).toEqual(["weekday"]);
    expect(log.filter((e) => e.trace?.stem === "days_frequency")).toEqual([]);
  });

  it("prints the request statistics as three separate stage counts, never as a funnel", () => {
    const { log } = get("30d");
    const stages = log.filter((e) => e.trace?.stem === "request_funnel");
    expect(stages.map((e) => e.trace!.row)).toEqual([0, 1, 2]);
    expect(new Set(stages.map((e) => e.trace!.column))).toEqual(
      new Set(["Count (current state)"]),
    );
    for (const stage of stages) expect(stage.text).toMatch(/^[\d,]+$/);
    // No rate between stages, and no funnel drawn.
    const all = textOf(log);
    expect(all).not.toMatch(/of previous|conversion/i);
    expect(log.some((e) => e.chart?.includes("funnel"))).toBe(false);
    expect(all).toMatch(/not a funnel/);
  });

  it("puts every reader-facing population label in front of the reader", () => {
    const all = textOf(get("30d").log);
    for (const label of [
      "Staff excluded",
      "Staff included",
      "Selected reporting period",
      "Current snapshot",
      "Search enabled",
      "Live search",
      "Estimated",
      "Surviving records",
    ])
      expect(all).toContain(label);
  });
});

describe("short ranges and edge cases", () => {
  it("prints fewer or the same pages for a shorter range", () => {
    const pages = (name: Case) => get(name).pageCount;
    expect(pages("empty")).toBeLessThanOrEqual(pages("1d"));
    expect(pages("1d")).toBeLessThanOrEqual(pages("30d"));
    expect(pages("30d")).toBeLessThanOrEqual(pages("365d"));
  });

  it("charts no trend for a single day, and says why", () => {
    const { log } = get("1d");
    expect(log.some((e) => e.chart?.startsWith("growth-"))).toBe(false);
    expect(textOf(log)).toMatch(/is a single day, so there is no trend/);
  });

  it("charts every metric, each on its own scale, for a longer range", () => {
    const { log } = get("90d");
    const charts = new Set(
      log
        .filter((e) => e.chart?.startsWith("growth-") && e.mark)
        .map((e) => e.chart),
    );
    expect(charts.size).toBe(5);
  });

  it("says there is nothing to show for an empty database, without bare axes, legends or shading notes", () => {
    const { log } = get("empty");
    expect(
      log.filter((e) => e.role === "empty-message").length,
    ).toBeGreaterThanOrEqual(4);
    expect(
      log.filter((e) => e.kind === "mark" && e.mark && e.h > 0 && e.w > 0),
    ).toEqual([]);
    expect(log.filter((e) => e.role === "legend")).toEqual([]);
    expect(textOf(log)).not.toMatch(/Shaded/);
    // Shares and ratios with nothing to divide by are a dash and a reason.
    const dashes = log.filter(
      (e) => e.role === "figure-value" && e.text === "—",
    );
    expect(dashes.length).toBeGreaterThanOrEqual(5);
  });

  it("explains a suppressed share without quoting a number", () => {
    const { log } = get("30d");
    // The fixture has sessions beyond the 30-day lifetime, so both
    // recently-seen shares are suppressed.
    const qualifiers = log
      .filter((e) => e.role === "figure-qualifier")
      .map((e) => e.text!);
    expect(qualifiers.filter((t) => t.startsWith("Not shown"))).toHaveLength(2);
  });

  it("caps the city chart at its largest cities and keeps Unknown", () => {
    const { log } = get("large");
    const categories = log
      .filter((e) => e.chart === "city" && e.role === "category")
      .map((e) => e.text);
    expect(categories.length).toBeLessThanOrEqual(12 + 2);
    expect(categories).toContain("Unknown");
    expect(textOf(log)).toMatch(/Smaller cities are not drawn/);
  });
});
