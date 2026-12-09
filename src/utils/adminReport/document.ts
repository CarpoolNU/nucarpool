import { jsPDF } from "jspdf";
import type { Trace } from "../adminReportModel";
import {
  COLOUR,
  contentBox,
  FONT,
  MARGIN,
  type Orientation,
  PAGE,
  type Rgb,
  STROKE,
  TYPE,
  type TypeStyle,
} from "./tokens";

/**
 * The drawing surface for the admin analytics PDF (SCRUM-837).
 *
 * A thin layer over jsPDF that does two things the report needs everywhere:
 * it draws text and shapes in the design tokens' terms, and it **records
 * every box it draws** — page, rectangle, kind, string, and for a chart mark
 * the series, index and value it encodes. That log is what the geometry
 * tests read: margins, overlaps, bar lengths, baselines and label positions
 * are all checked from it in jest, with no PDF parser and no canvas.
 *
 * Everything is vector: text in the embedded fonts, rules and marks as PDF
 * paths. The only image is the logo.
 */

/** The four embedded font files, as base64 TrueType (as SCRUM-832 ships them). */
export type ReportFonts = {
  montserratRegular: string;
  montserratBold: string;
  latoRegular: string;
  latoBold: string;
};

export type ReportLogo = { dataUrl: string };

export type DrawKind =
  | "text"
  | "rule"
  | "grid"
  | "axis"
  | "mark"
  | "legend"
  | "cell"
  | "logo"
  | "chrome";

/** What a chart mark encodes: enough to check it against its data. */
export type MarkInfo = {
  chart: string;
  series: string;
  /** The datum's position in its series. */
  index: number;
  /** The value drawn; `null` for a missing value, which draws nothing. */
  value: number | null;
  shape: "column" | "bar" | "point" | "line" | "segment" | "band";
  /** An incomplete period, drawn hollow. */
  partial?: boolean;
  /** The baseline a column or bar grows from, in page coordinates. */
  baseline?: number;
};

/**
 * How a printed figure that is not one CSV cell was computed from cells
 * (SCRUM-839): a share or ratio of two sums, as `derived.ts` computes them,
 * or a plain sum. A test recomputes it from the CSVs of the same export.
 */
export type Derivation =
  | {
      kind: "share" | "ratio";
      numerator: readonly Trace[];
      denominator: readonly Trace[];
    }
  | { kind: "sum"; parts: readonly Trace[] };

export type DrawRecord = {
  page: number;
  kind: DrawKind;
  x: number;
  y: number;
  w: number;
  h: number;
  text?: string;
  trace?: Trace;
  derivation?: Derivation;
  mark?: MarkInfo;
  /** A free-form tag for tests: "y-tick", "x-tick", "value-label", "legend". */
  role?: string;
  /** The figure a text or rule belongs to. */
  chart?: string;
  fill?: Rgb;
  stroke?: Rgb;
  table?: { id: string; section: "head" | "body"; row: number; column: number };
};

export type TextOptions = {
  /** Wrap to this width; without it the text is one line. */
  width?: number;
  align?: "left" | "center" | "right";
  kind?: DrawKind;
  role?: string;
  chart?: string;
  trace?: Trace;
  derivation?: Derivation;
  /** At most this many lines; the last kept line ends in an ellipsis. */
  maxLines?: number;
};

export type ShapeOptions = {
  kind?: DrawKind;
  role?: string;
  chart?: string;
  mark?: MarkInfo;
};

export type ChromeText = {
  /** Left of the running header, from page 2. */
  headerLeft: string;
  /** Right of the running header, from page 2. */
  headerRight: string;
  /** Left of the footer, every page. */
  footerLeft: string;
};

const ELLIPSIS = "…";

export type ReportDocument = ReturnType<typeof createReportDocument>;

export const createReportDocument = ({
  fonts,
  logo,
  title,
  subject,
  orientation: firstOrientation = "portrait",
}: {
  fonts: ReportFonts;
  logo: ReportLogo;
  title: string;
  subject: string;
  orientation?: Orientation;
}) => {
  const doc = new jsPDF({
    unit: "pt",
    format: "letter",
    orientation: firstOrientation,
    compress: true,
  });
  doc.setProperties({ title, subject, creator: "NUCarpool admin dashboard" });

  doc.addFileToVFS("Montserrat-Regular.ttf", fonts.montserratRegular);
  doc.addFont("Montserrat-Regular.ttf", FONT.heading, "normal");
  doc.addFileToVFS("Montserrat-Bold.ttf", fonts.montserratBold);
  doc.addFont("Montserrat-Bold.ttf", FONT.heading, "bold");
  doc.addFileToVFS("Lato-Regular.ttf", fonts.latoRegular);
  doc.addFont("Lato-Regular.ttf", FONT.body, "normal");
  doc.addFileToVFS("Lato-Bold.ttf", fonts.latoBold);
  doc.addFont("Lato-Bold.ttf", FONT.body, "bold");

  const log: DrawRecord[] = [];
  const orientations: Orientation[] = [firstOrientation];
  let orientation: Orientation = firstOrientation;

  // jspdf-autotable adds continuation pages with a bare `addPage()`, which
  // jsPDF gives the document's first orientation. Defaulting to the current
  // page's keeps a landscape table landscape.
  const rawAddPage = doc.addPage.bind(doc);
  doc.addPage = ((format?: string, pageOrientation?: Orientation) => {
    const next = pageOrientation ?? orientation;
    rawAddPage(format ?? "letter", next);
    orientation = next;
    orientations[doc.getNumberOfPages() - 1] = next;
    return doc;
  }) as typeof doc.addPage;

  const page = () => doc.getCurrentPageInfo().pageNumber;
  const box = () => contentBox(orientation);

  const record = (entry: Omit<DrawRecord, "page">) =>
    log.push({ page: page(), ...entry });

  const addPage = (next: Orientation = orientation) => {
    doc.addPage("letter", next);
  };

  const pageHasContent = (pageNumber: number) =>
    log.some((entry) => entry.page === pageNumber && entry.kind !== "chrome");

  // ---- Text ---------------------------------------------------------------

  const apply = (style: TypeStyle) => {
    doc.setFont(style.font, style.style);
    doc.setFontSize(style.size);
    doc.setTextColor(...style.colour);
  };

  const shown = (text: string, style: TypeStyle) =>
    style.caps ? text.toUpperCase() : text;

  /** Width of one line as drawn, including tracking. */
  const lineWidth = (text: string, style: TypeStyle) => {
    apply(style);
    const content = shown(text, style);
    return (
      doc.getTextWidth(content) +
      (style.tracking ?? 0) * Math.max(0, content.length - 1)
    );
  };

  const fitWithEllipsis = (line: string, style: TypeStyle, width: number) => {
    let text = line;
    while (text.length > 1 && lineWidth(`${text}${ELLIPSIS}`, style) > width) {
      text = text.slice(0, -1);
    }
    return `${text.trimEnd()}${ELLIPSIS}`;
  };

  /** The lines a text breaks into at a width, honouring `maxLines`. */
  const linesOf = (
    text: string,
    style: TypeStyle,
    width?: number,
    maxLines?: number,
  ): string[] => {
    apply(style);
    const content = shown(text, style);
    let lines: string[];
    if (!width) {
      lines = [content];
    } else if (style.tracking) {
      // splitTextToSize knows nothing of tracking: wrap by measured words.
      lines = [];
      let current = "";
      for (const word of content.split(/\s+/)) {
        const candidate = current ? `${current} ${word}` : word;
        if (current && lineWidth(candidate, style) > width) {
          lines.push(current);
          current = word;
        } else {
          current = candidate;
        }
      }
      if (current) lines.push(current);
    } else {
      lines = doc.splitTextToSize(content, width) as string[];
    }
    if (maxLines && lines.length > maxLines) {
      const kept = lines.slice(0, maxLines);
      kept[maxLines - 1] = fitWithEllipsis(
        `${kept[maxLines - 1]} ${lines[maxLines]}`,
        style,
        width ?? Infinity,
      );
      lines = kept;
    }
    // A single unbreakable word wider than the width is shortened rather
    // than allowed to run past it.
    if (width) {
      lines = lines.map((line) =>
        lineWidth(line, style) > width + 0.01
          ? fitWithEllipsis(line, style, width)
          : line,
      );
    }
    return lines;
  };

  const lineHeight = (style: TypeStyle) => style.size * style.leading;

  /** The height a text takes at a width. */
  const measure = (
    text: string,
    style: TypeStyle,
    width?: number,
    maxLines?: number,
  ) => linesOf(text, style, width, maxLines).length * lineHeight(style);

  /** The widest line a text breaks into. */
  const measureWidth = (text: string, style: TypeStyle, width?: number) =>
    Math.max(
      0,
      ...linesOf(text, style, width).map((line) => lineWidth(line, style)),
    );

  /**
   * Draws text whose first line's box starts at `top`, and logs one box per
   * line. `x` is the left edge, the centre or the right edge by `align`.
   * Returns the y just below the last line.
   */
  const text = (
    content: string,
    x: number,
    top: number,
    style: TypeStyle,
    options: TextOptions = {},
  ): number => {
    const lines = linesOf(content, style, options.width, options.maxLines);
    const height = lineHeight(style);
    let cursor = top;
    for (const line of lines) {
      apply(style);
      const width = lineWidth(line, style);
      const align = options.align ?? "left";
      const left =
        align === "right" ? x - width : align === "center" ? x - width / 2 : x;
      // The baseline: the line box centred on the font's cap-and-descender band.
      const baseline = cursor + (height - style.size) / 2 + style.size * 0.8;
      doc.text(line, left, baseline, {
        ...(style.tracking ? { charSpace: style.tracking } : {}),
      });
      record({
        kind: options.kind ?? "text",
        x: left,
        y: cursor,
        w: width,
        h: height,
        text: line,
        trace: options.trace,
        derivation: options.derivation,
        role: options.role,
        chart: options.chart,
      });
      cursor += height;
    }
    return cursor;
  };

  // ---- Shapes -------------------------------------------------------------

  const rect = (
    x: number,
    y: number,
    w: number,
    h: number,
    {
      fill,
      stroke,
      weight = STROKE.rule,
    }: { fill?: Rgb; stroke?: Rgb; weight?: number },
    options: ShapeOptions = {},
  ) => {
    if (w <= 0 || h <= 0) {
      record({
        kind: options.kind ?? "mark",
        x,
        y,
        w: Math.max(0, w),
        h: Math.max(0, h),
        fill,
        stroke,
        ...options,
      });
      return;
    }
    if (fill) doc.setFillColor(...fill);
    if (stroke) {
      doc.setDrawColor(...stroke);
      doc.setLineWidth(weight);
    }
    doc.rect(x, y, w, h, fill && stroke ? "FD" : fill ? "F" : "S");
    record({
      kind: options.kind ?? "mark",
      x,
      y,
      w,
      h,
      fill,
      stroke,
      ...options,
    });
  };

  const line = (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    colour: Rgb,
    weight: number,
    options: ShapeOptions = {},
  ) => {
    doc.setDrawColor(...colour);
    doc.setLineWidth(weight);
    doc.line(x1, y1, x2, y2);
    record({
      kind: options.kind ?? "rule",
      x: Math.min(x1, x2),
      y: Math.min(y1, y2) - (y1 === y2 ? weight / 2 : 0),
      w: Math.abs(x2 - x1),
      h: y1 === y2 ? weight : Math.abs(y2 - y1),
      stroke: colour,
      ...options,
    });
  };

  /** An open path through `points`, drawn in one stroke. */
  const polyline = (
    points: readonly { x: number; y: number }[],
    colour: Rgb,
    weight: number,
    options: ShapeOptions = {},
  ) => {
    if (points.length < 2) return;
    doc.setDrawColor(...colour);
    doc.setLineWidth(weight);
    doc.setLineJoin("round");
    doc.setLineCap("round");
    const [first, ...rest] = points;
    const deltas = rest.map((point, index) => {
      const previous = points[index];
      return [point.x - previous.x, point.y - previous.y];
    });
    doc.lines(deltas, first.x, first.y, [1, 1], "S", false);
    doc.setLineCap("butt");
    doc.setLineJoin("miter");
    const xs = points.map((point) => point.x);
    const ys = points.map((point) => point.y);
    record({
      kind: options.kind ?? "mark",
      x: Math.min(...xs),
      y: Math.min(...ys),
      w: Math.max(...xs) - Math.min(...xs),
      h: Math.max(...ys) - Math.min(...ys),
      stroke: colour,
      ...options,
    });
  };

  const circle = (
    x: number,
    y: number,
    r: number,
    {
      fill,
      stroke,
      weight = STROKE.rule,
    }: { fill?: Rgb; stroke?: Rgb; weight?: number },
    options: ShapeOptions = {},
  ) => {
    if (fill) doc.setFillColor(...fill);
    if (stroke) {
      doc.setDrawColor(...stroke);
      doc.setLineWidth(weight);
    }
    doc.circle(x, y, r, fill && stroke ? "FD" : fill ? "F" : "S");
    record({
      kind: options.kind ?? "mark",
      x: x - r,
      y: y - r,
      w: 2 * r,
      h: 2 * r,
      fill,
      stroke,
      ...options,
    });
  };

  const image = (x: number, y: number, size: number) => {
    doc.addImage(logo.dataUrl, "PNG", x, y, size, size, "logo", "FAST");
    record({ kind: "logo", x, y, w: size, h: size });
  };

  // ---- Final pass ---------------------------------------------------------

  /**
   * Deletes pages nothing was drawn on, then writes the running header (from
   * page 2) and the footer with "Page X of Y" on every page. Run once, last.
   */
  const finish = (chrome: ChromeText) => {
    for (let index = doc.getNumberOfPages(); index >= 1; index -= 1) {
      if (!pageHasContent(index) && doc.getNumberOfPages() > 1) {
        doc.deletePage(index);
        orientations.splice(index - 1, 1);
        for (const entry of log) {
          if (entry.page > index) entry.page -= 1;
        }
      }
    }
    const count = doc.getNumberOfPages();
    for (let index = 1; index <= count; index += 1) {
      doc.setPage(index);
      orientation = orientations[index - 1] ?? "portrait";
      const { width, height } = PAGE[orientation];
      const right = width - MARGIN.right;
      const chromeText = (
        content: string,
        x: number,
        baseline: number,
        style: TypeStyle,
        align: "left" | "right",
      ) => {
        const w = lineWidth(content, style);
        const left = align === "right" ? x - w : x;
        apply(style);
        doc.text(shown(content, style), left, baseline, {
          ...(style.tracking ? { charSpace: style.tracking } : {}),
        });
        log.push({
          page: index,
          kind: "chrome",
          x: left,
          y: baseline - style.size * 0.8,
          w,
          h: style.size,
          text: content,
        });
      };
      if (index > 1) {
        chromeText(
          chrome.headerLeft,
          MARGIN.left,
          MARGIN.headerBaseline,
          TYPE.chromeStrong,
          "left",
        );
        chromeText(
          chrome.headerRight,
          right,
          MARGIN.headerBaseline,
          TYPE.chrome,
          "right",
        );
        doc.setDrawColor(...COLOUR.rule);
        doc.setLineWidth(STROKE.hairline);
        doc.line(
          MARGIN.left,
          MARGIN.headerBaseline + 6,
          right,
          MARGIN.headerBaseline + 6,
        );
        log.push({
          page: index,
          kind: "chrome",
          x: MARGIN.left,
          y: MARGIN.headerBaseline + 6,
          w: right - MARGIN.left,
          h: STROKE.hairline,
        });
      }
      const footerBaseline = height - MARGIN.footerBaseline;
      doc.setDrawColor(...COLOUR.rule);
      doc.setLineWidth(STROKE.hairline);
      doc.line(MARGIN.left, footerBaseline - 10, right, footerBaseline - 10);
      log.push({
        page: index,
        kind: "chrome",
        x: MARGIN.left,
        y: footerBaseline - 10,
        w: right - MARGIN.left,
        h: STROKE.hairline,
      });
      chromeText(
        chrome.footerLeft,
        MARGIN.left,
        footerBaseline,
        TYPE.chrome,
        "left",
      );
      chromeText(
        `Page ${index} of ${count}`,
        right,
        footerBaseline,
        TYPE.chrome,
        "right",
      );
    }
    return count;
  };

  return {
    doc,
    log,
    page,
    box,
    orientation: () => orientation,
    orientationOf: (pageNumber: number) => orientations[pageNumber - 1],
    addPage,
    pageHasContent,
    record,
    text,
    measure,
    measureWidth,
    lineWidth,
    lineHeight,
    linesOf,
    rect,
    line,
    polyline,
    circle,
    image,
    finish,
  };
};
