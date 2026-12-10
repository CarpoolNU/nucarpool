/**
 * Reading a downloaded admin report back with a PDF reader (SCRUM-833).
 *
 * The jest suites check both reports from the renderer's draw log: every
 * string it wrote, where, and the CSV cell each number came from. That
 * shows what the code asked jsPDF to draw. It does not show what a reader
 * gets out of the file. Here the file the browser saved is parsed with
 * pdf.js, and its text is held against the draw log of the same report,
 * rebuilt in Node from the dataset the browser received:
 *
 *   - every string the log records is what pdf.js reads inside that
 *     string's box, on that page;
 *   - every string pdf.js reads lies inside some recorded box.
 *
 * With both true, the log describes the file, so a number's trace from the
 * log can be checked against what pdf.js read at that spot. The journey then
 * compares that text with the CSVs in the same download.
 *
 * `pdfjs-dist` is a development dependency, used only here and in local
 * tooling. `pdfjs-dist.test.ts` fails if anything under `src/` imports it.
 */

import type { DrawRecord } from "../../src/utils/adminReport/document";
import { contentBox } from "../../src/utils/adminReport/tokens";

/** One run of text, as pdf.js reads it: its baseline origin from the page's top left. */
export type PdfTextItem = { text: string; x: number; y: number };

export type PdfPage = {
  /** 1-based. */
  number: number;
  width: number;
  height: number;
  items: PdfTextItem[];
};

/**
 * Passed on every load, as the design requires, though inert in pdf.js 6:
 * that release has no eval path left to switch off (neither build holds
 * `new Function(` or `eval(`), and its types no longer name the option.
 * The protection that matters is the version floor `pdfjs-dist.test.ts`
 * pins, above the CVE-2024-4367 fix in 4.2.67.
 */
const NO_EVAL: Record<string, unknown> = { isEvalSupported: false };

/** Every page's text runs, from the PDF's bytes. Text only: nothing is rendered. */
export const readPdf = async (bytes: Uint8Array): Promise<PdfPage[]> => {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({
    // pdf.js detaches the buffer it is given; hand it a copy.
    data: new Uint8Array(bytes),
    ...NO_EVAL,
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: pdfjs.VerbosityLevel.ERRORS,
  });
  try {
    const document = await task.promise;
    const pages: PdfPage[] = [];
    for (let number = 1; number <= document.numPages; number += 1) {
      const page = await document.getPage(number);
      const { width, height } = page.getViewport({ scale: 1 });
      const { items } = await page.getTextContent();
      pages.push({
        number,
        width,
        height,
        items: items.flatMap((item) =>
          "str" in item && item.str.trim() !== ""
            ? [
                {
                  text: item.str,
                  x: item.transform[4],
                  y: height - item.transform[5],
                },
              ]
            : [],
        ),
      });
    }
    return pages;
  } finally {
    await task.destroy();
  }
};

/** Text compared as a reader sees it: case-blind (some styles set capitals) and with spacing collapsed. */
const normalise = (text: string) =>
  text.replace(/\s+/g, " ").trim().toUpperCase();

/**
 * How far, in points, a run's origin may sit outside its recorded box. The
 * log records boxes to the renderer's own rounding; 1pt leaves no room for a
 * neighbouring row (the tightest is about 8pt away).
 */
const TOLERANCE = 1;

const inside = (item: PdfTextItem, record: DrawRecord) =>
  item.x >= record.x - TOLERANCE &&
  item.x <= record.x + record.w + TOLERANCE &&
  item.y >= record.y - TOLERANCE &&
  item.y <= record.y + record.h + TOLERANCE;

/**
 * Whether what pdf.js read in a box is the recorded string. Wrapped text
 * comes back one run per line, joined here with a space; jspdf-autotable
 * breaks a word too long for its column inside the word
 * ("campaign_current_state.c" / "sv"), which only a comparison with no
 * spaces at all accepts.
 */
const reads = (runs: readonly PdfTextItem[], text: string) => {
  const read = normalise(runs.map((run) => run.text).join(" "));
  const want = normalise(text);
  return read === want || read.replace(/ /g, "") === want.replace(/ /g, "");
};

export type ReadBack = {
  /** What pdf.js read in each recorded string's box, wrapped lines joined. */
  textOf: Map<DrawRecord, string>;
  /** Recorded strings pdf.js did not read where they were drawn. */
  mismatches: string[];
  /** Runs pdf.js read that lie inside no recorded string's box. */
  unaccounted: string[];
};

/** Holds a parsed PDF against the draw log of the same report. */
export const readBack = (
  pages: readonly PdfPage[],
  log: readonly DrawRecord[],
): ReadBack => {
  const textOf = new Map<DrawRecord, string>();
  const mismatches: string[] = [];
  const claimed = new Set<PdfTextItem>();
  for (const record of log) {
    if (!record.text || record.text.trim() === "") continue;
    const page = pages[record.page - 1];
    const runs = (page?.items ?? [])
      .filter((item) => inside(item, record))
      .sort((a, b) => a.y - b.y || a.x - b.x);
    for (const run of runs) claimed.add(run);
    const read = runs.map((run) => run.text).join(" ");
    textOf.set(record, read);
    if (!reads(runs, record.text)) {
      mismatches.push(
        `p${record.page} ${record.kind}${record.role ? `/${record.role}` : ""} at (${record.x.toFixed(1)}, ${record.y.toFixed(1)}): drew ${JSON.stringify(record.text)}, read ${JSON.stringify(read)}`,
      );
    }
  }
  const unaccounted = pages.flatMap((page) =>
    page.items
      .filter((item) => !claimed.has(item))
      .map(
        (item) =>
          `p${page.number} at (${item.x.toFixed(1)}, ${item.y.toFixed(1)}): ${JSON.stringify(item.text)}`,
      ),
  );
  return { textOf, mismatches, unaccounted };
};

/** A page's text in reading order, one string, for "the cover says X" checks. */
export const pageText = (page: PdfPage) =>
  [...page.items]
    .sort((a, b) => a.y - b.y || a.x - b.x)
    .map((item) => item.text)
    .join(" ")
    .replace(/\s+/g, " ");

/**
 * The pages whose footer does not read "Page n of N" with this page's n and
 * the file's N, exactly once. From pdf.js alone, not the log.
 */
export const misnumberedPages = (pages: readonly PdfPage[]) =>
  pages
    .filter((page) => {
      const footers = page.items.filter((item) =>
        /^Page \d+ of \d+$/.test(item.text.trim()),
      );
      return (
        footers.length !== 1 ||
        footers[0].text.trim() !== `Page ${page.number} of ${pages.length}`
      );
    })
    .map((page) => page.number);

/**
 * The pages with no text between the running header and the footer: a
 * page that carries only its chrome. From pdf.js alone, not the log.
 */
export const textlessPages = (pages: readonly PdfPage[]) =>
  pages
    .filter((page) => {
      const box = contentBox(
        page.width > page.height ? "landscape" : "portrait",
      );
      return !page.items.some(
        (item) => item.y >= box.top && item.y <= box.bottom,
      );
    })
    .map((page) => page.number);
