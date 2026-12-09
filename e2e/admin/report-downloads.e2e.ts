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
 * Parsing the PDF's text with a PDF reader is SCRUM-833. Here the PDF is
 * checked for its signature, its page count and its size.
 *
 * Desktop only: on a phone `/admin` shows a notice instead of the console.
 */

import fs from "fs";
import JSZip from "jszip";
import type { Download, Page } from "@playwright/test";
import { Role } from "@prisma/client";
import { CURRENT_TERMS_VERSION } from "../../src/utils/termsAcceptance";
import { expect, test } from "../support/fixtures";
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
