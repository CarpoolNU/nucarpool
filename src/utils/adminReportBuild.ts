import { buildExecutiveReport } from "./adminReport/executive";
import { buildReportModel } from "./adminReportModel";
import { renderReportPdf, type ReportFonts } from "./adminReportPdf";
import { renderChartImage } from "./adminReportCharts";
import type { AdminReportDataset } from "./types";

/**
 * Builds the admin PDF reports in the browser: the Detailed analytics report
 * (SCRUM-832) and the Executive report (SCRUM-839).
 *
 * `AdminData` reaches this only through `await import()`, so this module,
 * jsPDF, jspdf-autotable, the fonts and the logo all load the first time an
 * admin asks for a PDF, and never on a plain visit to `/admin`.
 *
 * The fonts are fetched once from `/fonts/report/` (same origin, so the CSP
 * is unchanged) and used twice from the same bytes: embedded in the PDF, and
 * registered with `FontFace` under report-only family names so the chart
 * canvases draw in exactly the font the PDF text uses.
 */

/** The family the charts are drawn in; registered from the embedded bytes. */
export const CHART_FONT_FAMILY = "ReportMontserrat";

const FONT_FILES = {
  montserratRegular: "Montserrat-Regular.ttf",
  montserratBold: "Montserrat-Bold.ttf",
  latoRegular: "Lato-Regular.ttf",
  latoBold: "Lato-Bold.ttf",
} as const satisfies Record<keyof ReportFonts, string>;

const fetchBytes = async (url: string): Promise<ArrayBuffer> => {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Could not load ${url} (${response.status})`);
  }
  return response.arrayBuffer();
};

/** Base64 without a call per byte, and without one huge spread that can overflow the stack. */
const toBase64 = (bytes: ArrayBuffer): string => {
  const view = new Uint8Array(bytes);
  let binary = "";
  for (let start = 0; start < view.length; start += 0x8000) {
    binary += String.fromCharCode(...view.subarray(start, start + 0x8000));
  }
  return btoa(binary);
};

type Assets = { fonts: ReportFonts; logo: { dataUrl: string } };

let assets: Promise<Assets> | null = null;

const loadAssets = (): Promise<Assets> => {
  assets ??= (async () => {
    const entries = await Promise.all(
      (Object.keys(FONT_FILES) as (keyof ReportFonts)[]).map(
        async (key) =>
          [key, await fetchBytes(`/fonts/report/${FONT_FILES[key]}`)] as const,
      ),
    );
    const bytes = Object.fromEntries(entries) as Record<
      keyof ReportFonts,
      ArrayBuffer
    >;

    const faces = [
      new FontFace(CHART_FONT_FAMILY, bytes.montserratRegular, {
        weight: "400",
      }),
      new FontFace(CHART_FONT_FAMILY, bytes.montserratBold, { weight: "700" }),
    ];
    await Promise.all(faces.map((face) => face.load()));
    faces.forEach((face) => document.fonts.add(face));

    const logo = await fetchBytes("/logo.png");
    return {
      fonts: Object.fromEntries(
        entries.map(([key, buffer]) => [key, toBase64(buffer)]),
      ) as ReportFonts,
      logo: { dataUrl: `data:image/png;base64,${toBase64(logo)}` },
    };
  })().catch((error) => {
    // A failed load is retried on the next click rather than cached.
    assets = null;
    throw error;
  });
  return assets;
};

/** The PDF for one export's dataset, as a Blob ready to save or zip. */
export const buildReportPdf = async (
  dataset: AdminReportDataset,
): Promise<Blob> => {
  performance.mark("admin-report:start");
  const { fonts, logo } = await loadAssets();
  performance.mark("admin-report:assets");
  const model = buildReportModel(dataset);
  const { doc } = await renderReportPdf(model, {
    fonts,
    logo,
    renderChart: (chart, size) =>
      renderChartImage(chart, size, CHART_FONT_FAMILY),
  });
  const blob = doc.output("blob");
  performance.mark("admin-report:end");
  performance.measure("admin-report", "admin-report:start", "admin-report:end");
  return blob;
};

/**
 * The Executive report (SCRUM-839) for one export's dataset, as a Blob.
 *
 * All vector, so it needs only the embedded fonts and the logo. The chart
 * font registration `loadAssets` also does is for the Detailed report's
 * canvases; it is unneeded here but harmless, and runs once per page load.
 */
export const buildExecutiveReportPdf = async (
  dataset: AdminReportDataset,
): Promise<Blob> => {
  performance.mark("admin-executive-report:start");
  const { fonts, logo } = await loadAssets();
  const { doc } = buildExecutiveReport(dataset, { fonts, logo });
  const blob = doc.output("blob");
  performance.mark("admin-executive-report:end");
  performance.measure(
    "admin-executive-report",
    "admin-executive-report:start",
    "admin-executive-report:end",
  );
  return blob;
};
