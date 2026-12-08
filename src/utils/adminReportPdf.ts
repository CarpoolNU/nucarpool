import { jsPDF } from "jspdf";
import { autoTable, type CellHookData, type CellDef } from "jspdf-autotable";
import type {
  Block,
  ChartSpec,
  FunnelBar,
  KindBadge,
  Kpi,
  ReportModel,
  ReportSection,
  ReportTable,
  Trace,
} from "./adminReportModel";
import type { ChartImage } from "./adminReportCharts";
import type { MetricKind } from "./analyticsMetricDefinitions";

/**
 * Lays the admin report model out as a PDF (SCRUM-832).
 *
 * Everything the report says comes from `adminReportModel.ts`; this file only
 * places it. US Letter, 0.75in margins, a header rule with the logo on every
 * page after the cover, a footer with "Page X of Y" written in a final pass,
 * keep-together blocks so a heading is never stranded from its chart, and
 * tables that split across pages with their header repeated.
 *
 * **It records every box it draws** (page, rectangle, kind, and the string
 * and trace of every value), so the layout rules and "every number in the
 * PDF equals its CSV cell" are checked in jest from the real document, with
 * no PDF parser. Charts arrive as images from an injected renderer: a canvas
 * in the browser, a stub in tests.
 *
 * Loaded only by `await import()` when someone builds a PDF, so neither this
 * nor jsPDF reaches `/admin`'s initial JavaScript.
 */

// ---------------------------------------------------------------------------
// Inputs and the draw log
// ---------------------------------------------------------------------------

/** The four embedded font files, as base64 TrueType. */
export type ReportFonts = {
  montserratRegular: string;
  montserratBold: string;
  latoRegular: string;
  latoBold: string;
};

export type ReportLogo = { dataUrl: string };

export type ChartRenderer = (
  chart: ChartSpec,
  size: { widthPt: number; heightPt: number },
) => Promise<ChartImage>;

export type DrawKind =
  | "text"
  | "value"
  | "chart"
  | "cell"
  | "bar"
  | "card"
  | "badge"
  | "logo"
  | "rule"
  | "chrome";

export type DrawRecord = {
  page: number;
  kind: DrawKind;
  x: number;
  y: number;
  w: number;
  h: number;
  text?: string;
  trace?: Trace;
  table?: {
    id: string;
    section: "head" | "body";
    row: number;
    column: number;
  };
};

export type RenderedReport = {
  doc: jsPDF;
  log: DrawRecord[];
  pageCount: number;
};

// ---------------------------------------------------------------------------
// Geometry and style
// ---------------------------------------------------------------------------

/** 0.75in. */
export const MARGIN = 54;
/** Where content starts below the header rule. */
export const CONTENT_TOP = 70;
/** Space kept clear above the bottom edge for the footer. */
export const CONTENT_BOTTOM_GAP = 58;

const HEADING_FONT = "Montserrat";
const BODY_FONT = "Lato";
const RED: [number, number, number] = [200, 16, 46];
const INK: [number, number, number] = [26, 26, 26];
const MUTED: [number, number, number] = [96, 96, 96];
const RULE_GREY: [number, number, number] = [210, 210, 210];
const CARD_FILL: [number, number, number] = [246, 246, 246];

/** Badge colours, from the dashboard's own chart palette. */
const BADGE_COLOURS: Record<MetricKind, [number, number, number]> = {
  historical_series: [63, 158, 77],
  surviving_record_count: [218, 125, 37],
  current_state_snapshot: [107, 125, 179],
  estimated: [128, 128, 128],
  label: [0, 0, 0],
  metadata: [0, 0, 0],
};

const LINE_HEIGHT = 1.3;

type FontStyle = "normal" | "bold";

type TextStyle = {
  font?: string;
  style?: FontStyle;
  size: number;
  colour?: [number, number, number];
  align?: "left" | "center" | "right";
};

// ---------------------------------------------------------------------------
// The renderer
// ---------------------------------------------------------------------------

export const renderReportPdf = async (
  model: ReportModel,
  {
    fonts,
    logo,
    renderChart,
  }: { fonts: ReportFonts; logo: ReportLogo; renderChart: ChartRenderer },
): Promise<RenderedReport> => {
  const doc = new jsPDF({
    unit: "pt",
    format: "letter",
    orientation: "portrait",
  });
  doc.setProperties({
    title: model.cover.title,
    subject: `${model.cover.rangeLabel}, generated ${model.cover.generatedLabel}`,
    creator: "NUCarpool admin dashboard",
  });

  doc.addFileToVFS("Montserrat-Regular.ttf", fonts.montserratRegular);
  doc.addFont("Montserrat-Regular.ttf", HEADING_FONT, "normal");
  doc.addFileToVFS("Montserrat-Bold.ttf", fonts.montserratBold);
  doc.addFont("Montserrat-Bold.ttf", HEADING_FONT, "bold");
  doc.addFileToVFS("Lato-Regular.ttf", fonts.latoRegular);
  doc.addFont("Lato-Regular.ttf", BODY_FONT, "normal");
  doc.addFileToVFS("Lato-Bold.ttf", fonts.latoBold);
  doc.addFont("Lato-Bold.ttf", BODY_FONT, "bold");

  const log: DrawRecord[] = [];
  let orientation: "portrait" | "landscape" = "portrait";

  // jspdf-autotable adds its continuation pages with a bare `addPage()`,
  // which jsPDF gives the document's first orientation. Defaulting the
  // orientation to the current section's keeps a landscape table landscape.
  const rawAddPage = doc.addPage.bind(doc);
  doc.addPage = ((
    format?: string,
    pageOrientation?: "portrait" | "landscape",
  ) =>
    rawAddPage(
      format ?? "letter",
      pageOrientation ?? orientation,
    )) as typeof doc.addPage;

  const pageNumber = () => doc.getCurrentPageInfo().pageNumber;
  const pageWidth = () => doc.internal.pageSize.getWidth();
  const pageHeight = () => doc.internal.pageSize.getHeight();
  const contentWidth = () => pageWidth() - 2 * MARGIN;
  const bottom = () => pageHeight() - CONTENT_BOTTOM_GAP;

  let y = CONTENT_TOP;

  const record = (entry: Omit<DrawRecord, "page">) =>
    log.push({ page: pageNumber(), ...entry });

  const pageHasContent = (page: number) =>
    log.some((entry) => entry.page === page && entry.kind !== "chrome");

  const newPage = (next: "portrait" | "landscape" = orientation) => {
    orientation = next;
    doc.addPage("letter", next);
    y = CONTENT_TOP;
  };

  /** Starts a new page unless `height` fits below the cursor or the page is still empty. */
  const ensure = (height: number) => {
    if (y + height > bottom() && pageHasContent(pageNumber())) newPage();
  };

  const applyText = ({
    font = BODY_FONT,
    style = "normal",
    size,
    colour = INK,
  }: TextStyle) => {
    doc.setFont(font, style);
    doc.setFontSize(size);
    doc.setTextColor(...colour);
  };

  const linesOf = (
    text: string,
    style: TextStyle,
    width?: number,
  ): string[] => {
    applyText(style);
    return width ? (doc.splitTextToSize(text, width) as string[]) : [text];
  };

  const measure = (text: string, style: TextStyle, width?: number) =>
    linesOf(text, style, width).length * style.size * LINE_HEIGHT;

  /**
   * Writes text from `top`, wrapping to `width`, and logs one box per line.
   * With `flow`, a line that would cross the bottom starts a new page.
   */
  const write = (
    text: string,
    x: number,
    top: number,
    style: TextStyle,
    options: {
      width?: number;
      kind?: DrawKind;
      trace?: Trace;
      flow?: boolean;
    } = {},
  ): number => {
    const lines = linesOf(text, style, options.width);
    const lineHeight = style.size * LINE_HEIGHT;
    let cursor = top;
    for (const line of lines) {
      if (
        options.flow &&
        cursor + lineHeight > bottom() &&
        pageHasContent(pageNumber())
      ) {
        newPage();
        cursor = y;
      }
      applyText(style);
      const width = doc.getTextWidth(line);
      const align = style.align ?? "left";
      const left =
        align === "right" ? x - width : align === "center" ? x - width / 2 : x;
      doc.text(line, left, cursor + style.size * 0.92);
      record({
        kind: options.kind ?? "text",
        x: left,
        y: cursor,
        w: width,
        h: lineHeight,
        text: line,
        trace: options.trace,
      });
      cursor += lineHeight;
    }
    return cursor;
  };

  // ---- Blocks --------------------------------------------------------------

  const BADGE_SIZE = 6;
  const BADGE_HEIGHT = 10;

  const badgeWidth = (badge: KindBadge) => {
    applyText({ font: HEADING_FONT, style: "bold", size: BADGE_SIZE });
    return doc.getTextWidth(badge.label.toUpperCase()) + 8;
  };

  const drawBadge = (badge: KindBadge, x: number, top: number) => {
    const width = badgeWidth(badge);
    doc.setFillColor(...BADGE_COLOURS[badge.kind]);
    doc.roundedRect(x, top, width, BADGE_HEIGHT, 2, 2, "F");
    applyText({
      font: HEADING_FONT,
      style: "bold",
      size: BADGE_SIZE,
      colour: [255, 255, 255],
    });
    doc.text(badge.label.toUpperCase(), x + 4, top + 7);
    record({
      kind: "badge",
      x,
      y: top,
      w: width,
      h: BADGE_HEIGHT,
      text: badge.label,
    });
    return width;
  };

  const HEADING_STYLE: TextStyle = {
    font: HEADING_FONT,
    style: "bold",
    size: 12,
  };
  const PARAGRAPH_STYLE: TextStyle = { size: 8.5 };
  const CAPTION_STYLE: TextStyle = { size: 7.5, colour: MUTED };

  const headingHeight = (block: Extract<Block, { type: "heading" }>) =>
    measure(block.text, HEADING_STYLE, contentWidth()) +
    (block.badges?.length ? BADGE_HEIGHT + 4 : 0) +
    6;

  const drawHeading = (block: Extract<Block, { type: "heading" }>) => {
    y = write(block.text, MARGIN, y, HEADING_STYLE, { width: contentWidth() });
    if (block.badges?.length) {
      let x = MARGIN;
      for (const badge of block.badges) {
        x += drawBadge(badge, x, y + 2) + 4;
      }
      y += BADGE_HEIGHT + 4;
    }
    y += 6;
  };

  const captionHeight = (caption: readonly string[]) =>
    caption.reduce(
      (sum, line) => sum + measure(line, CAPTION_STYLE, contentWidth()) + 2,
      0,
    );

  const drawCaption = (caption: readonly string[]) => {
    for (const line of caption) {
      y =
        write(line, MARGIN, y, CAPTION_STYLE, {
          width: contentWidth(),
          flow: true,
        }) + 2;
    }
  };

  const KPI_HEIGHT = 58;
  const KPI_GAP = 8;
  const kpiColumns = () => (orientation === "landscape" ? 4 : 3);

  const KPI_LABEL: TextStyle = { size: 7, colour: MUTED };
  const KPI_VALUE: TextStyle = { font: HEADING_FONT, style: "bold", size: 15 };

  const kpiWidth = () => {
    const columns = kpiColumns();
    return (contentWidth() - KPI_GAP * (columns - 1)) / columns;
  };

  /**
   * The card rows of a KPI group and their heights. A row is as tall as its
   * longest label needs, so a label that wraps to a third line pushes the
   * values down instead of running into them.
   */
  const kpiRows = (items: readonly Kpi[]) => {
    const columns = kpiColumns();
    const width = kpiWidth();
    const rows: { items: readonly Kpi[]; height: number }[] = [];
    for (let start = 0; start < items.length; start += columns) {
      const row = items.slice(start, start + columns);
      const labelHeight = Math.max(
        ...row.map((item) => measure(item.label, KPI_LABEL, width - 12)),
      );
      rows.push({
        items: row,
        height: Math.max(
          KPI_HEIGHT,
          19 + labelHeight + 2 + KPI_VALUE.size * LINE_HEIGHT + 4,
        ),
      });
    }
    return rows;
  };

  /** A KPI group's height, or its first row's when the group cannot fit one page. */
  const kpiLeadHeight = (items: readonly Kpi[]) => {
    const rows = kpiRows(items);
    const total = rows.reduce((sum, row) => sum + row.height + KPI_GAP, 0);
    return total <= bottom() - CONTENT_TOP ? total : (rows[0]?.height ?? 0);
  };

  const drawKpis = (items: readonly Kpi[]) => {
    const width = kpiWidth();
    const labelStyle = KPI_LABEL;
    const valueStyle = KPI_VALUE;
    // The whole group together when it fits a page: a reader compares these.
    ensure(kpiLeadHeight(items));
    for (const { items: row, height } of kpiRows(items)) {
      ensure(height);
      row.forEach((item, offset) => {
        const x = MARGIN + offset * (width + KPI_GAP);
        doc.setFillColor(...CARD_FILL);
        doc.roundedRect(x, y, width, height, 3, 3, "F");
        record({ kind: "card", x, y, w: width, h: height });
        drawBadge(item.badge, x + 6, y + 6);
        write(item.label, x + 6, y + 19, labelStyle, { width: width - 12 });
        write(
          item.value.text,
          x + 6,
          y + height - valueStyle.size * LINE_HEIGHT - 4,
          valueStyle,
          { kind: "value", trace: item.value.trace },
        );
      });
      y += height + KPI_GAP;
    }
  };

  /** The tallest a chart may be drawn, with its caption, on an empty page. */
  const chartHeightFor = (chart: ChartSpec, caption: readonly string[]) =>
    Math.min(
      chart.heightPt,
      bottom() - CONTENT_TOP - captionHeight(caption) - 8,
    );

  const drawChart = async (chart: ChartSpec, caption: readonly string[]) => {
    const heightPt = chartHeightFor(chart, caption);
    ensure(heightPt + captionHeight(caption) + 8);
    const widthPt = contentWidth();
    const image = await renderChart(chart, { widthPt, heightPt });
    doc.addImage(
      image.dataUrl,
      "PNG",
      MARGIN,
      y,
      widthPt,
      heightPt,
      undefined,
      "FAST",
    );
    record({
      kind: "chart",
      x: MARGIN,
      y,
      w: widthPt,
      h: heightPt,
      text: chart.id,
    });
    y += heightPt + 4;
    drawCaption(caption);
    y += 4;
  };

  const tableFontSize = (table: ReportTable) => table.fontSize ?? 8;

  /** Header rows plus two body rows: the least a table may start a page with. */
  const tableLeadHeight = (table: ReportTable) =>
    (table.head.length + Math.min(2, table.rows.length)) *
    (tableFontSize(table) * LINE_HEIGHT + 6);

  /**
   * A short table's estimated height with its caption, so it is kept whole
   * and its caption is never stranded on the next page; for a table longer
   * than a page, only its header and first rows.
   */
  const tableKeepHeight = (table: ReportTable, caption?: readonly string[]) => {
    const whole =
      (table.head.length + table.rows.length) *
        (tableFontSize(table) * LINE_HEIGHT + 6) +
      4 +
      captionHeight(caption ?? []);
    return whole <= bottom() - CONTENT_TOP ? whole : tableLeadHeight(table);
  };

  const drawTable = (table: ReportTable, caption?: readonly string[]) => {
    ensure(tableKeepHeight(table, caption));
    const weights = table.widths ?? table.align.map(() => 1);
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    const width = contentWidth();
    const columnStyles = Object.fromEntries(
      weights.map((weight, index) => [
        index,
        { cellWidth: (width * weight) / total, halign: table.align[index] },
      ]),
    );
    const head = table.head.map((row) => {
      let column = 0;
      return row.map((cell): CellDef => {
        const def: CellDef = {
          content: cell.text,
          colSpan: cell.colSpan,
          styles: {
            halign: (cell.colSpan ?? 1) > 1 ? "center" : table.align[column],
          },
        };
        column += cell.colSpan ?? 1;
        return def;
      });
    });
    const body = table.rows.map((row) =>
      row.map(
        (cell) =>
          ({ content: cell.text, trace: cell.trace }) as CellDef & {
            trace?: Trace;
          },
      ),
    );

    autoTable(doc, {
      startY: y,
      head,
      body,
      theme: "grid",
      margin: {
        top: CONTENT_TOP,
        bottom: pageHeight() - bottom(),
        left: MARGIN,
        right: MARGIN,
      },
      tableWidth: width,
      showHead: "everyPage",
      rowPageBreak: "avoid",
      pageBreak: "auto",
      styles: {
        font: BODY_FONT,
        fontStyle: "normal",
        fontSize: tableFontSize(table),
        cellPadding: 3,
        textColor: INK,
        lineColor: RULE_GREY,
        lineWidth: 0.4,
        overflow: "linebreak",
      },
      headStyles: {
        font: HEADING_FONT,
        fontStyle: "bold",
        fillColor: RED,
        textColor: [255, 255, 255],
      },
      alternateRowStyles: { fillColor: [250, 250, 250] },
      columnStyles,
      didDrawCell: (data: CellHookData) => {
        if (data.section === "foot") return;
        const raw = data.cell.raw as { content?: unknown; trace?: Trace };
        record({
          kind: "cell",
          x: data.cell.x,
          y: data.cell.y,
          w: data.cell.width,
          h: data.cell.height,
          text: String(raw?.content ?? ""),
          trace: data.section === "body" ? raw?.trace : undefined,
          table: {
            id: table.id,
            section: data.section,
            row: data.row.index,
            column: data.column.index,
          },
        });
      },
    });

    y =
      (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable
        .finalY + 4;
    if (caption?.length) {
      ensure(
        Math.min(captionHeight(caption), 3 * CAPTION_STYLE.size * LINE_HEIGHT),
      );
      drawCaption(caption);
    }
    y += 8;
  };

  const FUNNEL_ROW = 16;
  const FUNNEL_GAP = 6;
  const funnelHeight = (bars: readonly FunnelBar[]) =>
    bars.length * (FUNNEL_ROW + FUNNEL_GAP) + 4;

  const drawFunnel = (bars: readonly FunnelBar[]) => {
    ensure(funnelHeight(bars));
    const labelWidth = 120;
    const valueWidth = 70;
    const track = contentWidth() - labelWidth - valueWidth - 16;
    for (const bar of bars) {
      write(bar.label, MARGIN + labelWidth - 6, y + 3, {
        size: 8,
        align: "right",
      });
      doc.setFillColor(238, 238, 238);
      doc.rect(MARGIN + labelWidth, y, track, FUNNEL_ROW, "F");
      const length =
        Math.max(0, Math.min(100, bar.widthPercent)) * (track / 100);
      if (length > 0) {
        doc.setFillColor(...RED);
        doc.rect(MARGIN + labelWidth, y, length, FUNNEL_ROW, "F");
      }
      record({
        kind: "bar",
        x: MARGIN + labelWidth,
        y,
        w: track,
        h: FUNNEL_ROW,
      });
      write(
        bar.count.text,
        MARGIN + labelWidth + track + 8,
        y + 2,
        { font: HEADING_FONT, style: "bold", size: 9 },
        { kind: "value", trace: bar.count.trace },
      );
      y += FUNNEL_ROW + FUNNEL_GAP;
    }
    y += 4;
  };

  /** The least height a block needs on the page its heading is on. */
  const leadHeight = (block: Block | undefined): number => {
    if (!block) return 0;
    switch (block.type) {
      case "heading":
        return headingHeight(block);
      case "paragraph":
        return Math.min(
          measure(block.text, PARAGRAPH_STYLE, contentWidth()),
          3 * PARAGRAPH_STYLE.size * LINE_HEIGHT,
        );
      case "empty":
        return 28;
      case "kpis":
        return kpiLeadHeight(block.items);
      case "chart":
        return (
          chartHeightFor(block.chart, block.caption) +
          captionHeight(block.caption) +
          8
        );
      case "table":
        return tableKeepHeight(block.table, block.caption);
      case "funnel":
        return funnelHeight(block.bars);
    }
  };

  const drawBlock = async (block: Block, next: Block | undefined) => {
    switch (block.type) {
      case "heading":
        // Kept with what it introduces: a heading never ends a page.
        ensure(headingHeight(block) + leadHeight(next));
        drawHeading(block);
        return;
      case "paragraph": {
        const style =
          block.tone === "caption" ? CAPTION_STYLE : PARAGRAPH_STYLE;
        ensure(style.size * LINE_HEIGHT);
        y =
          write(block.text, MARGIN, y, style, {
            width: contentWidth(),
            flow: true,
          }) + 6;
        return;
      }
      case "empty":
        ensure(28);
        y =
          write(block.text, MARGIN + contentWidth() / 2, y + 6, {
            size: 9,
            colour: MUTED,
            align: "center",
          }) + 14;
        return;
      case "kpis":
        drawKpis(block.items);
        return;
      case "chart":
        await drawChart(block.chart, block.caption);
        return;
      case "table":
        drawTable(block.table, block.caption);
        return;
      case "funnel":
        drawFunnel(block.bars);
        return;
    }
  };

  const drawSection = async (section: ReportSection) => {
    newPage(section.orientation);
    y = write(section.title, MARGIN, y, {
      font: HEADING_FONT,
      style: "bold",
      size: 18,
    });
    doc.setDrawColor(...RED);
    doc.setLineWidth(1.2);
    doc.line(MARGIN, y + 2, MARGIN + 60, y + 2);
    record({ kind: "rule", x: MARGIN, y: y + 1.4, w: 60, h: 1.2 });
    y += 10;
    if (section.lede) {
      y =
        write(
          section.lede,
          MARGIN,
          y,
          { size: 9, colour: MUTED },
          { width: contentWidth() },
        ) + 10;
    }
    for (let index = 0; index < section.blocks.length; index += 1) {
      await drawBlock(section.blocks[index], section.blocks[index + 1]);
    }
  };

  // ---- The cover -----------------------------------------------------------

  const drawCover = () => {
    const centre = pageWidth() / 2;
    const logoSize = 90;
    doc.addImage(
      logo.dataUrl,
      "PNG",
      centre - logoSize / 2,
      100,
      logoSize,
      logoSize,
      "logo",
      "FAST",
    );
    record({
      kind: "logo",
      x: centre - logoSize / 2,
      y: 100,
      w: logoSize,
      h: logoSize,
    });
    y = 100 + logoSize + 30;
    y = write(model.cover.title, centre, y, {
      font: HEADING_FONT,
      style: "bold",
      size: 26,
      align: "center",
    });
    y += 6;
    y = write(model.cover.rangeLabel, centre, y, {
      size: 13,
      colour: MUTED,
      align: "center",
    });
    y += 40;

    const labelWidth = 200;
    for (const fact of model.cover.facts) {
      const top = y;
      const afterLabel = write(
        fact.label,
        MARGIN,
        top,
        { font: HEADING_FONT, style: "bold", size: 9 },
        { width: labelWidth - 10 },
      );
      const afterValue = write(
        fact.value,
        MARGIN + labelWidth,
        top,
        { size: 9.5 },
        {
          width: contentWidth() - labelWidth,
          kind: fact.trace ? "value" : "text",
          trace: fact.trace,
        },
      );
      y = Math.max(afterLabel, afterValue) + 6;
    }
    y += 24;
    y = write("How to read this report", MARGIN, y, HEADING_STYLE) + 6;
    for (const paragraph of model.cover.howToRead) {
      y =
        write(paragraph, MARGIN, y, PARAGRAPH_STYLE, {
          width: contentWidth(),
          flow: true,
        }) + 6;
    }
  };

  drawCover();
  for (const section of model.sections) {
    await drawSection(section);
  }

  // ---- Final pass: drop empty pages, then header and footer ----------------

  for (let page = doc.getNumberOfPages(); page >= 1; page -= 1) {
    if (!pageHasContent(page) && doc.getNumberOfPages() > 1) {
      doc.deletePage(page);
      for (const entry of log) {
        if (entry.page > page) entry.page -= 1;
      }
    }
  }

  const pageCount = doc.getNumberOfPages();
  for (let page = 1; page <= pageCount; page += 1) {
    doc.setPage(page);
    const width = pageWidth();
    const height = pageHeight();
    const chrome = (
      text: string,
      x: number,
      baseline: number,
      style: TextStyle,
    ) => {
      applyText(style);
      const w = doc.getTextWidth(text);
      const left =
        style.align === "right"
          ? x - w
          : style.align === "center"
            ? x - w / 2
            : x;
      doc.text(text, left, baseline);
      log.push({
        page,
        kind: "chrome",
        x: left,
        y: baseline - style.size,
        w,
        h: style.size * LINE_HEIGHT,
        text,
      });
    };

    if (page > 1) {
      doc.addImage(logo.dataUrl, "PNG", MARGIN, 30, 18, 18, "logo", "FAST");
      log.push({
        page,
        kind: "chrome",
        x: MARGIN,
        y: 30,
        w: 18,
        h: 18,
        text: "logo",
      });
      chrome(model.cover.title, MARGIN + 24, 43, {
        font: HEADING_FONT,
        style: "bold",
        size: 9,
      });
      chrome(model.cover.rangeLabel, width - MARGIN, 43, {
        size: 7.5,
        colour: MUTED,
        align: "right",
      });
      doc.setDrawColor(...RED);
      doc.setLineWidth(0.8);
      doc.line(MARGIN, 54, width - MARGIN, 54);
    }

    doc.setDrawColor(...RULE_GREY);
    doc.setLineWidth(0.5);
    doc.line(MARGIN, height - 48, width - MARGIN, height - 48);
    const footerStyle: TextStyle = { size: 7, colour: MUTED };
    chrome(model.footer, MARGIN, height - 36, footerStyle);
    chrome(model.cover.rangeLabel, width / 2, height - 36, {
      ...footerStyle,
      align: "center",
    });
    chrome(`Page ${page} of ${pageCount}`, width - MARGIN, height - 36, {
      ...footerStyle,
      align: "right",
    });
  }

  return { doc, log, pageCount };
};
