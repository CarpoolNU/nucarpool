/**
 * SCRUM-832, SCRUM-839 and SCRUM-840, through the real stack: an admin
 * downloads the Executive report, the Detailed analytics report (the PDF
 * once labelled "PDF report"), the CSV data and the complete data package
 * (once "Download all") from `/admin` -> Data, in a production build,
 * against a real MySQL. Both PDFs are all vector since SCRUM-840: no chart
 * is drawn on a canvas.
 *
 * The jest suites build both PDFs and check their layout and numbers from
 * the renderer's draw log. What only a browser can show is that the whole
 * path works: the lazy chunk loads, the fonts are fetched, jsPDF produces a
 * file, and the browser receives the downloads with the right names and
 * contents, with no Content Security Policy violation on the way.
 *
 * The single downloads are checked for their signature, page count and
 * size. The complete data package's two PDFs are then read back with a PDF
 * reader (SCRUM-833): their page numbers, their pages, their table headers,
 * their cover against the manifest, and every number in them against the
 * CSVs in the same ZIP. See `support/pdf.ts` for how.
 *
 * Desktop only: on a phone `/admin` shows a notice instead of the console.
 */

import fs from "fs";
import JSZip from "jszip";
import superjson from "superjson";
import type { Download, Page } from "@playwright/test";
import { Role } from "@prisma/client";
import { REPORT_FONTS, REPORT_LOGO } from "../../src/testing/adminReportAssets";
import {
  csvValueFor,
  parseCsv,
  printedMatchesCsv,
} from "../../src/testing/reportCsvTrace";
import { tracedRecords } from "../../src/testing/reportLayoutChecks";
import type { CsvFile } from "../../src/utils/adminExportFiles";
import { ratioText, shareText } from "../../src/utils/adminReport/derived";
import { buildDetailedReport } from "../../src/utils/adminReport/detailed";
import type { DrawRecord } from "../../src/utils/adminReport/document";
import { buildExecutiveReport } from "../../src/utils/adminReport/executive";
import { bostonDateTime, rangeLabel } from "../../src/utils/adminReport/format";
import type { Trace } from "../../src/utils/adminReport/trace";
import { CURRENT_TERMS_VERSION } from "../../src/utils/termsAcceptance";
import type { AdminReportDataset } from "../../src/utils/types";
import { expect, test } from "../support/fixtures";
import {
  misnumberedPages,
  pageText,
  readBack,
  readPdf,
  textlessPages,
  type ReadBack,
} from "../support/pdf";
import { seedSessionUser } from "../support/session";

test.skip(
  ({ isMobile }) => isMobile,
  "/admin shows a notice on a phone, not the console",
);

const LEGACY_STEMS = [
  "line_chart",
  "user_counts",
  "days_frequency",
  "days_by_weekday",
  "request_funnel",
  "supply_by_city",
  "quick_stats",
];
const CAMPAIGN_FILES = [
  "campaign_weekly_series.csv",
  "campaign_daily_series.csv",
  "campaign_current_state.csv",
  "metric_definitions.csv",
  "export_manifest.csv",
];

const bytesOf = async (download: Download) =>
  fs.promises.readFile((await download.path())!);

/** Pages in a PDF, counted from its page objects. */
const pageCount = (pdf: Buffer) =>
  (pdf.toString("latin1").match(/\/Type\s*\/Page(?!s)/g) ?? []).length;

/** The document title jsPDF writes into the info dictionary, uncompressed. */
const titleOf = (pdf: Buffer) =>
  /\/Title \(([^)]*)\)/.exec(pdf.toString("latin1"))?.[1];

const openDataTab = async (page: Page) => {
  await page.goto("/admin");
  await page.getByRole("button", { name: "Data", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Detailed analytics report" }),
  ).toBeEnabled();
};

/** Every report-only CSP violation the page logs while the test runs. */
const watchCsp = (page: Page) => {
  const violations: string[] = [];
  page.on("console", (message) => {
    if (
      /Content Security Policy|Content-Security-Policy/i.test(message.text())
    ) {
      violations.push(message.text());
    }
  });
  return violations;
};

/**
 * The `getReportDataset` answer the page receives, decoded as the client
 * decodes it: the one object every file in that export was built from.
 */
const captureDataset = (page: Page) => {
  const answers: Promise<unknown>[] = [];
  page.on("response", (response) => {
    if (response.url().includes("user.admin.getReportDataset"))
      answers.push(response.json());
  });
  return async (): Promise<AdminReportDataset> => {
    expect(answers).toHaveLength(1);
    const body = await answers[0];
    // httpBatchLink answers with an array, one entry per batched call.
    const [entry] = (Array.isArray(body) ? body : [body]) as {
      result: { data: Parameters<typeof superjson.deserialize>[0] };
    }[];
    return superjson.deserialize<AdminReportDataset>(entry.result.data);
  };
};

/** The CSVs in a ZIP, under the stems the traces name. */
const csvFilesOf = (zip: JSZip): Promise<CsvFile[]> =>
  Promise.all(
    Object.keys(zip.files)
      .filter((name) => name.endsWith(".csv"))
      .map(async (name) => ({
        name,
        // Legacy files carry a date suffix (`user_counts_12_9_2026.csv`).
        stem: name.replace(/(_\d+_\d+_\d+)?\.csv$/, ""),
        contents: await zip.file(name)!.async("string"),
      })),
  );

/** `export_manifest.csv`, one object per row, keyed by its header. */
const manifestOf = (files: readonly CsvFile[]) => {
  const manifest = files.find((file) => file.stem === "export_manifest")!;
  const [header, ...rows] = parseCsv(manifest.contents).filter(
    (row) => row.length > 1,
  );
  return rows.map((row) =>
    Object.fromEntries(header.map((column, index) => [column, row[index]])),
  );
};

const squash = (text: string) => text.replace(/\s+/g, "").toUpperCase();

/**
 * Every table that runs onto a later page must open each of those pages
 * with its header, above its first row there. Read from pdf.js, and held
 * against the header the table opened with.
 */
const headerProblems = (log: readonly DrawRecord[], back: ReadBack) => {
  const problems: string[] = [];
  const tables = new Map<string, DrawRecord[]>();
  for (const entry of log) {
    if (entry.kind === "cell" && entry.table)
      tables.set(entry.table.id, [
        ...(tables.get(entry.table.id) ?? []),
        entry,
      ]);
  }
  let continued = 0;
  for (const [id, cells] of tables) {
    const heads = (page: number) =>
      cells.filter(
        (cell) => cell.table!.section === "head" && cell.page === page,
      );
    const bodyPages = [
      ...new Set(
        cells
          .filter((cell) => cell.table!.section === "body")
          .map((cell) => cell.page),
      ),
    ];
    if (bodyPages.length > 1) continued += 1;
    const opening = heads(Math.min(...bodyPages))
      .map((cell) => squash(cell.text ?? ""))
      .join("|");
    for (const page of bodyPages) {
      const top = Math.min(
        ...cells
          .filter(
            (cell) => cell.table!.section === "body" && cell.page === page,
          )
          .map((cell) => cell.y),
      );
      const here = heads(page);
      const read = here
        .map((cell) => squash(back.textOf.get(cell) ?? ""))
        .join("|");
      if (read !== opening)
        problems.push(`${id} p${page}: header read ${read}, opened ${opening}`);
      if (here.some((cell) => cell.y >= top))
        problems.push(`${id} p${page}: header below the first row`);
    }
  }
  return { problems, continued };
};

const sumOf = (files: readonly CsvFile[], traces: readonly Trace[]) =>
  traces.reduce((sum, trace) => sum + Number(csvValueFor(files, trace)), 0);

const isNumber = (text: string) => /\d/.test(text) && /^[\d,.%\s]+$/.test(text);

/**
 * Every number as pdf.js read it, against the CSVs of the same download:
 * a traced value equal to its cell, a share or ratio equal to its
 * recomputation from the cells it names, and no number in a table body
 * without one or the other. Axis ticks and a proportion's share labels are
 * scale and arithmetic, not cells; the jest suites check those.
 */
const numberProblems = (
  log: readonly DrawRecord[],
  back: ReadBack,
  files: readonly CsvFile[],
) => {
  const at = (entry: DrawRecord) =>
    `p${entry.page} (${entry.x.toFixed(1)}, ${entry.y.toFixed(1)})`;
  const problems: string[] = [];
  const traced = tracedRecords(log);
  for (const entry of traced) {
    const read = back.textOf.get(entry) ?? "";
    const check = printedMatchesCsv(read, entry.trace!, files);
    if (!check.ok)
      problems.push(
        `${at(entry)} read ${JSON.stringify(read)}, csv ${JSON.stringify(check.csv)} ${JSON.stringify(entry.trace)}`,
      );
  }
  const derived = log.filter((entry) => entry.derivation);
  for (const entry of derived) {
    const { kind, numerator, denominator } = entry.derivation!;
    const expected = (kind === "share" ? shareText : ratioText)(
      sumOf(files, numerator),
      sumOf(files, denominator),
    );
    const read = back.textOf.get(entry) ?? "";
    if (read.trim() !== expected)
      problems.push(`${at(entry)} read ${read}, recomputed ${expected}`);
  }
  for (const entry of log) {
    const read = back.textOf.get(entry) ?? "";
    if (
      entry.kind === "cell" &&
      entry.table?.section === "body" &&
      isNumber(read) &&
      !entry.trace &&
      !entry.derivation
    )
      problems.push(`${at(entry)} ${entry.table.id}: ${read} has no CSV cell`);
  }
  return { problems, traced: traced.length, derived: derived.length };
};

test.describe("admin report downloads", () => {
  test.beforeEach(async ({ signInAs, prisma }) => {
    const admin = await signInAs({ permission: "ADMIN", role: Role.DRIVER });
    await prisma.user.update({
      where: { id: admin.id },
      data: {
        licenseSigned: true,
        licenseSignedAt: new Date(),
        licenseVersion: CURRENT_TERMS_VERSION,
      },
    });
    // A few counted users with profiles, so the charts have something to draw.
    for (const role of [Role.DRIVER, Role.RIDER, Role.RIDER, Role.VIEWER]) {
      await seedSessionUser(prisma, { role });
    }
  });

  test("Executive report downloads a real, short PDF", async ({ page }) => {
    const csp = watchCsp(page);
    await openDataTab(page);

    const started = Date.now();
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Executive report" }).click(),
    ]);
    const elapsed = Date.now() - started;

    expect(download.suggestedFilename()).toMatch(
      /^nucarpool_executive_report_\d{4}-\d{2}-\d{2}_\d{6}\.pdf$/,
    );
    const pdf = await bytesOf(download);
    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(titleOf(pdf)).toBe("NUCarpool Executive Report");
    // A one-page summary, then a few short sections: never the long report.
    expect(pageCount(pdf)).toBeGreaterThanOrEqual(2);
    expect(pageCount(pdf)).toBeLessThanOrEqual(6);
    // Embedded fonts and vector charts only: no chart images.
    expect(pdf.length).toBeGreaterThan(50_000);
    expect(pdf.length).toBeLessThan(1_000_000);
    expect(csp).toEqual([]);
    console.log(
      `[report] Executive PDF ${pdf.length} bytes, ${pageCount(pdf)} pages, click to download ${elapsed} ms`,
    );
  });

  test("Detailed analytics report downloads a real, multi-page PDF under its old name", async ({
    page,
  }) => {
    const csp = watchCsp(page);
    await openDataTab(page);

    const started = Date.now();
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Detailed analytics report" }).click(),
    ]);
    const elapsed = Date.now() - started;

    expect(download.suggestedFilename()).toMatch(
      /^nucarpool_analytics_report_\d{4}-\d{2}-\d{2}_\d{6}\.pdf$/,
    );
    const pdf = await bytesOf(download);
    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(titleOf(pdf)).toBe("NUCarpool Detailed Analytics Report");
    expect(pageCount(pdf)).toBeGreaterThanOrEqual(8);
    // Embedded fonts and vector charts only: no chart images, so far under
    // SCRUM-832's 5 MB target.
    expect(pdf.length).toBeGreaterThan(50_000);
    expect(pdf.length).toBeLessThan(1_000_000);
    expect(csp).toEqual([]);
    // Recorded for the PR, not asserted: a timing gate would flake.
    console.log(
      `[report] PDF ${pdf.length} bytes, ${pageCount(pdf)} pages, click to download ${elapsed} ms`,
    );
  });

  test("CSV data downloads exactly the twelve CSVs", async ({ page }) => {
    const csp = watchCsp(page);
    await openDataTab(page);

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "CSV data" }).click(),
    ]);

    expect(download.suggestedFilename()).toMatch(
      /^all_data_\d+_\d+_\d+_\d{6}\.zip$/,
    );
    const zip = await JSZip.loadAsync(await bytesOf(download));
    const names = Object.keys(zip.files).sort();
    expect(names).toHaveLength(12);
    for (const stem of LEGACY_STEMS) {
      expect(
        names.some((name) =>
          new RegExp(`^${stem}_\\d+_\\d+_\\d+\\.csv$`).test(name),
        ),
      ).toBe(true);
    }
    for (const file of CAMPAIGN_FILES) expect(names).toContain(file);
    expect(csp).toEqual([]);
  });

  test("Complete data package holds the CSVs and both PDFs, all from one read", async ({
    page,
  }) => {
    const csp = watchCsp(page);
    await openDataTab(page);

    let reads = 0;
    page.on("request", (request) => {
      if (request.url().includes("user.admin.getReportDataset")) reads += 1;
    });
    const started = Date.now();
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Complete data package" }).click(),
    ]);
    const elapsed = Date.now() - started;

    expect(download.suggestedFilename()).toMatch(
      /^nucarpool_analytics_\d{4}-\d{2}-\d{2}_\d{6}\.zip$/,
    );
    const bytes = await bytesOf(download);
    const zip = await JSZip.loadAsync(bytes);
    const names = Object.keys(zip.files);
    // Twelve CSVs and two PDFs.
    expect(names).toHaveLength(14);
    for (const stem of LEGACY_STEMS) {
      expect(
        names.some((name) =>
          new RegExp(`^${stem}_\\d+_\\d+_\\d+\\.csv$`).test(name),
        ),
      ).toBe(true);
    }
    for (const file of CAMPAIGN_FILES) expect(names).toContain(file);

    const pdfTitles: Record<string, string | undefined> = {};
    for (const name of names.filter((entry) => entry.endsWith(".pdf"))) {
      const pdf = Buffer.from(await zip.file(name)!.async("uint8array"));
      expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
      pdfTitles[name.replace(/_\d{4}-\d{2}-\d{2}_\d{6}\.pdf$/, "")] =
        titleOf(pdf);
    }
    expect(pdfTitles).toEqual({
      nucarpool_executive_report: "NUCarpool Executive Report",
      nucarpool_analytics_report: "NUCarpool Detailed Analytics Report",
    });

    // One read, one collection time for every file, and a row per PDF.
    expect(reads).toBe(1);
    const manifest = await zip.file("export_manifest.csv")!.async("string");
    const rows = manifest
      .split("\n")
      .slice(1)
      .map((row) => row.split(","));
    for (const name of names.filter((entry) => entry !== "export_manifest.csv"))
      expect(rows.map((row) => row[0])).toContain(name);
    expect(new Set(rows.map((row) => row[4])).size).toBe(1);
    expect(csp).toEqual([]);
    console.log(
      `[report] Complete data package ${bytes.length} bytes, click to download ${elapsed} ms`,
    );
  });

  test("Complete data package's PDFs read back with a PDF reader say what its CSVs say", async ({
    page,
  }) => {
    const received = captureDataset(page);
    await openDataTab(page);
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Complete data package" }).click(),
    ]);
    const zip = await JSZip.loadAsync(await bytesOf(download));
    const files = await csvFilesOf(zip);
    const manifest = manifestOf(files);
    const dataset = await received();
    // The dataset captured here is the one the files were built from.
    expect(new Set(manifest.map((row) => row.collected_at_utc))).toEqual(
      new Set([dataset.collectedAt]),
    );

    const reports = [
      ["nucarpool_executive_report", buildExecutiveReport, 20],
      ["nucarpool_analytics_report", buildDetailedReport, 80],
    ] as const;
    for (const [stem, build, leastTraced] of reports) {
      const name = Object.keys(zip.files).find(
        (entry) => entry.startsWith(`${stem}_`) && entry.endsWith(".pdf"),
      )!;
      const pages = await readPdf(await zip.file(name)!.async("uint8array"));

      // From the PDF reader alone.
      expect(misnumberedPages(pages), `${stem}: misnumbered pages`).toEqual([]);
      expect(textlessPages(pages), `${stem}: pages with no text`).toEqual([]);

      // The cover states the manifest's collection time and range.
      const row = manifest.find((entry) => entry.file === name)!;
      const [startDate, endDate] = row.date_range.split(" to ");
      const cover = pageText(pages[0]);
      expect(cover).toContain(bostonDateTime(row.collected_at_utc));
      expect(cover).toContain(rangeLabel(startDate, endDate));

      // The same report rebuilt from the same dataset, so its draw log
      // says which CSV cell each spot in the file holds.
      const { log } = build(dataset, {
        fonts: REPORT_FONTS,
        logo: REPORT_LOGO,
      });
      expect(pages).toHaveLength(Math.max(...log.map((entry) => entry.page)));
      const back = readBack(pages, log);
      expect(back.mismatches, `${stem}: drawn but not read`).toEqual([]);
      expect(back.unaccounted, `${stem}: read but not drawn`).toEqual([]);

      const headers = headerProblems(log, back);
      expect(headers.problems, `${stem}: table headers`).toEqual([]);
      // The data dictionary, at least, runs over several pages.
      if (stem === "nucarpool_analytics_report")
        expect(headers.continued).toBeGreaterThan(0);

      const numbers = numberProblems(log, back, files);
      expect(numbers.problems, `${stem}: numbers against the CSVs`).toEqual([]);
      expect(numbers.traced).toBeGreaterThan(leastTraced);
      console.log(
        `[report] ${stem}: ${pages.length} pages read back, ${numbers.traced} traced numbers and ${numbers.derived} derived figures equal to the CSVs, ${headers.continued} continued tables`,
      );
    }
  });
});

test("a USER is refused the report dataset", async ({ page, signInAs }) => {
  await signInAs({ permission: "USER" });
  const today = new Date().toISOString().slice(0, 10);
  const input = encodeURIComponent(
    JSON.stringify({
      json: {
        range: { startDate: today, endDate: today },
        legacySeries: false,
      },
    }),
  );
  const response = await page.request.get(
    `/api/trpc/user.admin.getReportDataset?input=${input}`,
  );
  expect(response.status()).toBe(401);
});
