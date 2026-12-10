import { buildDetailedReport } from "./adminReport/detailed";
import type { ReportFonts, ReportLogo } from "./adminReport/document";
import { buildExecutiveReport } from "./adminReport/executive";
import type { AdminReportDataset } from "./types";

/**
 * Builds the admin PDF reports in the browser: the Executive report
 * (SCRUM-839) and the Detailed analytics report (SCRUM-840), both drawn as
 * vector PDFs on the same design system.
 *
 * `AdminData` reaches this only through `await import()`, so this module,
 * jsPDF, jspdf-autotable, the fonts and the logo all load the first time an
 * admin asks for a PDF, and never on a plain visit to `/admin`.
 *
 * The fonts and the logo are fetched once from the app's own origin
 * (`/fonts/report/`, `/logo.png`, so the CSP is unchanged) and embedded in
 * each PDF. Nothing is drawn on a canvas: until SCRUM-840 the Detailed
 * report's charts were Chart.js images, which needed the fonts registered
 * with `FontFace` as well; its charts are now PDF paths like the Executive
 * report's.
 */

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

type Assets = { fonts: ReportFonts; logo: ReportLogo };

let assets: Promise<Assets> | null = null;

const loadAssets = (): Promise<Assets> => {
  assets ??= (async () => {
    const [fonts, logo] = await Promise.all([
      Promise.all(
        (Object.keys(FONT_FILES) as (keyof ReportFonts)[]).map(
          async (key) =>
            [
              key,
              toBase64(await fetchBytes(`/fonts/report/${FONT_FILES[key]}`)),
            ] as const,
        ),
      ),
      fetchBytes("/logo.png"),
    ]);
    return {
      fonts: Object.fromEntries(fonts) as ReportFonts,
      logo: { dataUrl: `data:image/png;base64,${toBase64(logo)}` },
    };
  })().catch((error) => {
    // A failed load is retried on the next click rather than cached.
    assets = null;
    throw error;
  });
  return assets;
};

/** Times one build in the Performance panel, as `admin-<name>`. */
const measured = async (name: string, build: () => Promise<Blob>) => {
  performance.mark(`admin-${name}:start`);
  const blob = await build();
  performance.mark(`admin-${name}:end`);
  performance.measure(
    `admin-${name}`,
    `admin-${name}:start`,
    `admin-${name}:end`,
  );
  return blob;
};

/** The Detailed analytics report (SCRUM-840) for one export's dataset, as a Blob. */
export const buildDetailedReportPdf = (dataset: AdminReportDataset) =>
  measured("detailed-report", async () =>
    buildDetailedReport(dataset, await loadAssets()).doc.output("blob"),
  );

/** The Executive report (SCRUM-839) for one export's dataset, as a Blob. */
export const buildExecutiveReportPdf = (dataset: AdminReportDataset) =>
  measured("executive-report", async () =>
    buildExecutiveReport(dataset, await loadAssets()).doc.output("blob"),
  );
