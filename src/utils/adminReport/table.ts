import { autoTable, type CellDef, type CellHookData } from "jspdf-autotable";
import type { Trace } from "./trace";
import type { ReportDocument } from "./document";
import type { Block, Flow } from "./flow";
import { COLOUR, PAGE, SPACE, STROKE, TABLE, TYPE } from "./tokens";

/**
 * Compact data tables for the admin analytics PDF (SCRUM-837), over
 * jspdf-autotable (already a dependency since SCRUM-832).
 *
 * Styled as a publication table, not a spreadsheet: no vertical rules, no
 * filled header, an ink rule under the header, hairlines between rows,
 * numbers right-aligned. A table longer than the page continues on the next
 * with its header repeated and its title marked "(continued)", and never
 * starts a page with fewer than {@link TABLE.minBodyRowsOnPage} body rows.
 *
 * Body cells keep the font size a reader can use at print scale; a table
 * that does not fit across the page belongs on a landscape page (see the
 * appendix sample), not in a smaller font.
 */

export type TableCell = {
  text: string;
  trace?: Trace;
  /** Columns this cell spans: a group heading row inside the body. */
  colSpan?: number;
};

export type TableSpec = {
  id: string;
  /** Printed above the table, and as "(continued)" on each later page. */
  title?: string;
  head: readonly (readonly { text: string; colSpan?: number }[])[];
  align: readonly ("left" | "right")[];
  /** Relative column widths; equal when omitted. */
  widths?: readonly number[];
  rows: readonly (readonly TableCell[])[];
  /** Rows to set in bold, by index (a total row, a group heading). */
  strongRows?: readonly number[];
  /** Vertical alignment of body cells: "top" for prose columns. */
  valign?: "top" | "middle";
};

const rowHeightEstimate = () =>
  TYPE.tableBody.size * TYPE.tableBody.leading + 2 * TABLE.cellPaddingY;

/**
 * The least room {@link drawTable} needs on the page it starts on, with the
 * gap it opens above itself: the whole of a table short enough to fit a
 * page, or the title, header and first rows of a longer one. A heading set
 * just above a table ensures this much below itself, so it is never left at
 * the foot of a page with its table on the next.
 */
export const tableLeadHeight = (pdf: ReportDocument, spec: TableSpec) => {
  const titleHeight = spec.title
    ? pdf.lineHeight(TYPE.figureTitle) + SPACE.xs
    : 0;
  const headHeight =
    spec.head.length *
    (TYPE.tableHead.size * TYPE.tableHead.leading + 2 * TABLE.cellPaddingY);
  const lead =
    titleHeight +
    headHeight +
    Math.min(spec.rows.length, TABLE.minBodyRowsOnPage) * rowHeightEstimate();
  const whole =
    titleHeight + headHeight + spec.rows.length * rowHeightEstimate();
  return (whole <= pdf.box().height ? whole : lead) + SPACE.md;
};

/** Places a table at the flow's cursor, splitting across pages as needed. */
export const drawTable = (pdf: ReportDocument, flow: Flow, spec: TableSpec) => {
  // Keep a short table whole; a long one needs only its lead on this page.
  flow.ensure(tableLeadHeight(pdf, spec));
  if (flow.y() > pdf.box().top + 0.01) flow.setY(flow.y() + SPACE.md);

  const width = pdf.box().width;
  const weights = spec.widths ?? spec.align.map(() => 1);
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const columnStyles = Object.fromEntries(
    weights.map((weight, index) => [
      index,
      { cellWidth: (width * weight) / total, halign: spec.align[index] },
    ]),
  );

  let y = flow.y();
  if (spec.title) {
    y =
      pdf.text(spec.title, pdf.box().left, y, TYPE.figureTitle, {
        role: "table-title",
        chart: spec.id,
      }) + SPACE.xs;
  }

  const head = spec.head.map((row) => {
    let column = 0;
    return row.map((cell): CellDef => {
      const def: CellDef = {
        content: cell.text,
        colSpan: cell.colSpan,
        styles: {
          halign: (cell.colSpan ?? 1) > 1 ? "center" : spec.align[column],
        },
      };
      column += cell.colSpan ?? 1;
      return def;
    });
  });
  const strong = new Set(spec.strongRows ?? []);
  const body = spec.rows.map((row, rowIndex) =>
    row.map(
      (cell) =>
        ({
          content: cell.text,
          trace: cell.trace,
          colSpan: cell.colSpan,
          styles: strong.has(rowIndex)
            ? {
                fontStyle: "bold",
                ...(cell.colSpan
                  ? {
                      font: TYPE.tableHead.font,
                      textColor: [...COLOUR.ink],
                      fontSize: TYPE.tableBody.size,
                    }
                  : {}),
              }
            : undefined,
        }) as CellDef & { trace?: Trace },
    ),
  );

  const continuedTop =
    pdf.box().top +
    (spec.title ? pdf.lineHeight(TYPE.figureTitle) + SPACE.xs : 0);
  const bottomMargin = () => PAGE[pdf.orientation()].height - pdf.box().bottom;

  autoTable(pdf.doc, {
    startY: y,
    head,
    body,
    theme: "plain",
    margin: {
      top: continuedTop,
      bottom: bottomMargin(),
      left: pdf.box().left,
      right: pdf.box().left,
    },
    tableWidth: width,
    showHead: "everyPage",
    rowPageBreak: "avoid",
    pageBreak: "auto",
    styles: {
      font: TYPE.tableBody.font,
      fontStyle: "normal",
      fontSize: TYPE.tableBody.size,
      textColor: [...TYPE.tableBody.colour],
      cellPadding: {
        top: TABLE.cellPaddingY,
        bottom: TABLE.cellPaddingY,
        left: TABLE.cellPaddingX,
        right: TABLE.cellPaddingX,
      },
      lineWidth: 0,
      overflow: "linebreak",
      minCellHeight: rowHeightEstimate(),
      valign: spec.valign ?? "middle",
    },
    headStyles: {
      font: TYPE.tableHead.font,
      fontStyle: "bold",
      fontSize: TYPE.tableHead.size,
      textColor: [...TYPE.tableHead.colour],
      valign: "bottom",
    },
    columnStyles,
    willDrawPage: (data) => {
      if (spec.title && data.pageNumber > 1) {
        pdf.text(
          `${spec.title} (continued)`,
          pdf.box().left,
          pdf.box().top,
          TYPE.figureTitle,
          { role: "table-title-continued", chart: spec.id },
        );
      }
    },
    didDrawCell: (data: CellHookData) => {
      if (data.section === "foot") return;
      const { x, y: top, width: w, height: h } = data.cell;
      // Rules: ink under the header's last row, hairlines between body rows.
      if (data.section === "head" && data.row.index === spec.head.length - 1) {
        pdf.line(x, top + h, x + w, top + h, COLOUR.ink, STROKE.rule, {
          kind: "rule",
          role: "table-head-rule",
          chart: spec.id,
        });
      }
      if (data.section === "body") {
        pdf.line(x, top + h, x + w, top + h, COLOUR.hairline, STROKE.hairline, {
          kind: "rule",
          role: "table-row-rule",
          chart: spec.id,
        });
      }
      const raw = data.cell.raw as { content?: unknown; trace?: Trace };
      pdf.record({
        kind: "cell",
        x,
        y: top,
        w,
        h,
        text: String(raw?.content ?? ""),
        trace: data.section === "body" ? raw?.trace : undefined,
        chart: spec.id,
        table: {
          id: spec.id,
          section: data.section,
          row: data.row.index,
          column: data.column.index,
        },
      });
    },
  });
  const finalY = (pdf.doc as unknown as { lastAutoTable: { finalY: number } })
    .lastAutoTable.finalY;
  flow.setY(finalY);
};

export type CompactTableSpec = {
  id: string;
  head: readonly string[];
  align: readonly ("left" | "right")[];
  widths?: readonly number[];
  rows: readonly (readonly TableCell[])[];
  /** Body rows whose last cell is printed in the accent, bold: a flagged row. */
  flaggedRows?: readonly number[];
};

/**
 * A short table drawn as one block — never split — for a figure's
 * companion numbers (a weekday table beside its chart). Same rules as
 * {@link drawTable}; use that for anything that may run past a page.
 */
export const compactTable = (
  pdf: ReportDocument,
  spec: CompactTableSpec,
): Block => {
  const rowHeight = rowHeightEstimate();
  const headHeight =
    TYPE.tableHead.size * TYPE.tableHead.leading + 2 * TABLE.cellPaddingY;
  const widths = (width: number) => {
    const weights = spec.widths ?? spec.align.map(() => 1);
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    return weights.map((weight) => (width * weight) / total);
  };
  const flagged = new Set(spec.flaggedRows ?? []);
  return {
    height: () => headHeight + spec.rows.length * rowHeight,
    draw: (x, y, width) => {
      const columns = widths(width);
      const cellX = (index: number) =>
        x + columns.slice(0, index).reduce((sum, w) => sum + w, 0);
      const write = (
        text: string,
        index: number,
        top: number,
        height: number,
        style: typeof TYPE.tableBody,
        extra: { trace?: Trace; section: "head" | "body"; row: number },
      ) => {
        const align = spec.align[index];
        const left =
          align === "right"
            ? cellX(index) + columns[index] - TABLE.cellPaddingX
            : cellX(index) + TABLE.cellPaddingX;
        const textTop = top + (height - pdf.lineHeight(style)) / 2;
        pdf.text(text, left, textTop, style, {
          align,
          width: columns[index] - 2 * TABLE.cellPaddingX,
          maxLines: 1,
          kind: "text",
          role: `table-${extra.section}`,
          chart: spec.id,
          trace: extra.trace,
        });
        pdf.record({
          kind: "cell",
          x: cellX(index),
          y: top,
          w: columns[index],
          h: height,
          text,
          trace: extra.trace,
          chart: spec.id,
          table: {
            id: spec.id,
            section: extra.section,
            row: extra.row,
            column: index,
          },
        });
      };
      spec.head.forEach((text, index) =>
        write(text, index, y, headHeight, TYPE.tableHead, {
          section: "head",
          row: 0,
        }),
      );
      pdf.line(
        x,
        y + headHeight,
        x + width,
        y + headHeight,
        COLOUR.ink,
        STROKE.rule,
        { role: "table-head-rule", chart: spec.id },
      );
      spec.rows.forEach((row, rowIndex) => {
        const top = y + headHeight + rowIndex * rowHeight;
        // A flagged row says so in its last cell only, in the accent.
        const flagStyle = {
          ...TYPE.tableBody,
          style: "bold" as const,
          colour: COLOUR.accent,
        };
        row.forEach((cell, index) =>
          write(
            cell.text,
            index,
            top,
            rowHeight,
            flagged.has(rowIndex) && index === row.length - 1
              ? flagStyle
              : TYPE.tableBody,
            { trace: cell.trace, section: "body", row: rowIndex },
          ),
        );
        pdf.line(
          x,
          top + rowHeight,
          x + width,
          top + rowHeight,
          COLOUR.hairline,
          STROKE.hairline,
          { role: "table-row-rule", chart: spec.id },
        );
      });
    },
  };
};
