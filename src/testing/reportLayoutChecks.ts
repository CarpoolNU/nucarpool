import type { CsvFile } from "../utils/adminExportFiles";
import type { AdminReportDataset } from "../utils/types";
import type { DrawRecord, ReportDocument } from "../utils/adminReport/document";
import { contentBox, PAGE } from "../utils/adminReport/tokens";
import { printedMatchesCsv } from "./reportCsvTrace";

/**
 * Layout checks for a redesigned admin PDF (SCRUM-837, SCRUM-839), read from
 * its draw log: each returns the offending boxes, described, so a test can
 * `expect(...).toEqual([])` and a failure names what to look at.
 *
 * Shared by the design samples' suite and the two reports' (Executive and
 * Detailed), so every document is held to the same rules. Test support only;
 * imported by no production module.
 */

const EPS = 0.5;

export const overlaps = (a: DrawRecord, b: DrawRecord) =>
  a.page === b.page &&
  a.x < b.x + b.w - EPS &&
  b.x < a.x + a.w - EPS &&
  a.y < b.y + b.h - EPS &&
  b.y < a.y + a.h - EPS;

export const describeBox = (entry: DrawRecord) =>
  `p${entry.page} ${entry.kind}/${entry.role ?? ""} "${entry.text ?? ""}" @${entry.x.toFixed(1)},${entry.y.toFixed(1)} ${entry.w.toFixed(1)}x${entry.h.toFixed(1)}`;

/** Content boxes outside the printable area of their page's orientation. */
export const outsidePrintableArea = (
  log: readonly DrawRecord[],
  pdf: Pick<ReportDocument, "orientationOf">,
) =>
  log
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

/** Header and footer boxes that run off the page. */
export const chromeOffPage = (
  log: readonly DrawRecord[],
  pdf: Pick<ReportDocument, "orientationOf">,
) =>
  log
    .filter((entry) => entry.kind === "chrome")
    .filter((entry) => {
      const { width, height } = PAGE[pdf.orientationOf(entry.page)];
      return (
        entry.x < 0 ||
        entry.x + entry.w > width ||
        entry.y < 0 ||
        entry.y + entry.h > height
      );
    })
    .map(describeBox);

/** Pairs of text boxes set over each other. */
export const textCollisions = (log: readonly DrawRecord[]) => {
  const text = log.filter(
    (entry) =>
      (entry.kind === "text" ||
        entry.kind === "legend" ||
        entry.kind === "chrome") &&
      entry.text !== undefined,
  );
  const collisions: string[] = [];
  for (let i = 0; i < text.length; i += 1) {
    for (let j = i + 1; j < text.length; j += 1) {
      if (overlaps(text[i], text[j]))
        collisions.push(`${describeBox(text[i])}  ×  ${describeBox(text[j])}`);
    }
  }
  return collisions;
};

/** Labels set over a bar, column or segment they do not belong inside. */
export const labelsOverMarks = (log: readonly DrawRecord[]) => {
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
  return hits;
};

/** Charts (not tables) whose boxes fall on more than one page. */
export const chartsSplitAcrossPages = (log: readonly DrawRecord[]) => {
  const pagesByChart = new Map<string, Set<number>>();
  for (const entry of log) {
    if (!entry.chart || entry.table) continue;
    if (entry.role?.startsWith("table")) continue;
    const pages = pagesByChart.get(entry.chart) ?? new Set<number>();
    pages.add(entry.page);
    pagesByChart.set(entry.chart, pages);
  }
  return [...pagesByChart]
    .filter(([, pages]) => pages.size > 1)
    .map(([chart]) => chart);
};

const HEADING_ROLES = [
  "section-title",
  "lede",
  "section-rule",
  "figure-title",
  "table-title",
  "kicker",
];

/** Pages with no content, or whose lowest box is a heading. */
export const blankOrOrphanedPages = (
  log: readonly DrawRecord[],
  pageCount: number,
) => {
  const problems: string[] = [];
  for (let page = 1; page <= pageCount; page += 1) {
    const content = log.filter(
      (entry) => entry.page === page && entry.kind !== "chrome",
    );
    if (!content.length) {
      problems.push(`p${page} is blank`);
      continue;
    }
    const last = content.reduce((lowest, entry) =>
      entry.y + entry.h > lowest.y + lowest.h ? entry : lowest,
    );
    if (HEADING_ROLES.includes(last.role ?? ""))
      problems.push(`p${page} ends in ${describeBox(last)}`);
  }
  return problems;
};

/** The "Page n of N" texts, with the page each was drawn on. */
export const pageNumbers = (log: readonly DrawRecord[]) =>
  log
    .filter(
      (entry) => entry.kind === "chrome" && entry.text?.startsWith("Page "),
    )
    .map((entry) => ({ page: entry.page, text: entry.text! }));

/** Every value printed with a single-cell trace: counts, labels and cells. */
export const tracedRecords = (log: readonly DrawRecord[]) =>
  log.filter(
    (entry) =>
      entry.trace &&
      (entry.kind === "cell" ||
        entry.role === "figure-value" ||
        entry.role === "value-label"),
  );

/** Traced values whose printed text is not their CSV cell. */
export const csvMismatches = (
  log: readonly DrawRecord[],
  files: readonly CsvFile[],
) =>
  tracedRecords(log)
    .map((entry) => ({
      entry,
      check: printedMatchesCsv(entry.text!, entry.trace!, files),
    }))
    .filter(({ check }) => !check.ok)
    .map(
      ({ entry, check }) =>
        `${describeBox(entry)} csv=${check.csv} ${JSON.stringify(entry.trace)}`,
    );

/**
 * Every nonzero count in the dataset, changed: tripled plus seven, so no
 * value survives; a fraction (a city's riders per driver) keeps one decimal,
 * as the dataset holds it, so it does not wrap its cell. Zero stays zero, so
 * what is empty stays empty and the same notes apply. Dates, flags, labels, the definitions version and
 * days-in-range are left alone, since a report prints those as structure
 * rather than as measurements.
 */
export const scaledCounts = (
  dataset: AdminReportDataset,
): AdminReportDataset => {
  const keep = new Set(["definitionsVersion", "daysInRange"]);
  const walk = (value: unknown, key?: string): unknown => {
    if (typeof value === "number") {
      if (keep.has(key ?? "") || value === 0) return value;
      // A ratio the dataset holds to one decimal stays at one decimal.
      return Number.isInteger(value)
        ? value * 3 + 7
        : Math.round((value * 3 + 7) * 10) / 10;
    }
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

/**
 * Printed text with a digit that carries no trace of its own, as sorted
 * "role: text" strings. Built from a dataset and from its
 * {@link scaledCounts} copy, the two lists must be equal: no untraced digit
 * depends on the data.
 */
export const untracedDigits = (log: readonly DrawRecord[]) =>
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
