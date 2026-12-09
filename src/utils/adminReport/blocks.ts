import type { Trace } from "../adminReportModel";
import type { Derivation, ReportDocument } from "./document";
import type { Block } from "./flow";
import { COLOUR, SPACE, STROKE, TYPE, type TypeStyle } from "./tokens";

/**
 * The report's editorial blocks (SCRUM-837): everything that is not a chart
 * or a table. Each is a {@link Block} for the flow to place.
 *
 * Three kinds of content are kept visibly apart, because a reader must never
 * confuse them:
 *
 * - **Measurements** — figures, charts, tables — set in ink.
 * - **Observations** — sentences stating what the measurements show — set
 *   beside a short red rule, under their own kicker.
 * - **Method** — population, caveats, definitions — set small and grey, as
 *   notes directly under what they qualify.
 */

/** A block of text at one style. */
export const textBlock = (
  pdf: ReportDocument,
  content: string,
  style: TypeStyle,
  options: { role?: string; trace?: Trace } = {},
): Block => ({
  height: (width) => pdf.measure(content, style, width),
  draw: (x, y, width) => {
    pdf.text(content, x, y, style, {
      width,
      role: options.role,
      trace: options.trace,
    });
  },
});

/** Notes under a figure: method and caveats, small and grey. */
export const notes = (
  pdf: ReportDocument,
  lines: readonly string[],
): Block => ({
  height: (width) =>
    lines.reduce((sum, line) => sum + pdf.measure(line, TYPE.note, width), 0) +
    SPACE.hair * Math.max(0, lines.length - 1),
  draw: (x, y, width) => {
    let cursor = y;
    lines.forEach((line, index) => {
      if (index > 0) cursor += SPACE.hair;
      cursor = pdf.text(line, x, cursor, TYPE.note, { width, role: "note" });
    });
  },
});

/** A small capitalised label above a group. */
export const kicker = (
  pdf: ReportDocument,
  content: string,
  detail?: string,
): Block => ({
  height: () => pdf.lineHeight(TYPE.kicker),
  draw: (x, y, width) => {
    pdf.text(content, x, y, TYPE.kicker, { role: "kicker" });
    if (detail) {
      const offset = pdf.lineWidth(content, TYPE.kicker) + SPACE.sm;
      pdf.text(
        detail,
        x + offset,
        y +
          (pdf.lineHeight(TYPE.kicker) - pdf.lineHeight(TYPE.figureQualifier)) /
            2,
        TYPE.figureQualifier,
        {
          role: "kicker-detail",
          width: width - offset,
          maxLines: 1,
        },
      );
    }
  },
});

/**
 * A section opening: a red rule the width of a column, the title, and one
 * sentence saying what the section covers and for which population.
 */
export const sectionHeading = (
  pdf: ReportDocument,
  title: string,
  lede?: string,
): Block => {
  const ruleSpace = 5;
  return {
    height: (width) =>
      ruleSpace +
      pdf.measure(title, TYPE.section, width) +
      (lede ? SPACE.xs + pdf.measure(lede, TYPE.lede, width * 0.82) : 0),
    draw: (x, y, width) => {
      pdf.line(
        x,
        y + STROKE.accentRule / 2,
        x + 28,
        y + STROKE.accentRule / 2,
        COLOUR.accent,
        STROKE.accentRule,
        { role: "section-rule" },
      );
      let cursor = pdf.text(title, x, y + ruleSpace, TYPE.section, {
        width,
        role: "section-title",
      });
      if (lede) {
        cursor += SPACE.xs;
        pdf.text(lede, x, cursor, TYPE.lede, {
          width: width * 0.82,
          role: "lede",
        });
      }
    },
  };
};

/**
 * A figure: its title, a subtitle naming the population and unit, an
 * optional legend on the title line, the chart, and notes under it. Drawn
 * whole on one page, so a chart is never separated from what it is.
 */
export const figure = (
  pdf: ReportDocument,
  {
    title,
    subtitle,
    legend,
    body,
    notes: noteLines = [],
  }: {
    title: string;
    subtitle?: string;
    legend?: Block;
    body: Block;
    notes?: readonly string[];
  },
): Block => {
  const notesBlock = notes(pdf, noteLines);
  const head = (width: number) => {
    const titleWidth = width;
    return {
      titleWidth,
      height:
        pdf.measure(title, TYPE.figureTitle, titleWidth) +
        (subtitle ? pdf.measure(subtitle, TYPE.figureSubtitle, width) : 0),
    };
  };
  const legendHeight = () => (legend ? legend.height(0) + SPACE.xs : 0);
  return {
    height: (width) =>
      head(width).height +
      legendHeight() +
      SPACE.xs +
      body.height(width) +
      (noteLines.length ? SPACE.xs + notesBlock.height(width) : 0),
    draw: (x, y, width) => {
      const { titleWidth, height } = head(width);
      let cursor = pdf.text(title, x, y, TYPE.figureTitle, {
        width: titleWidth,
        role: "figure-title",
      });
      if (subtitle)
        cursor = pdf.text(subtitle, x, cursor, TYPE.figureSubtitle, {
          width,
          role: "figure-subtitle",
        });
      cursor = y + height;
      if (legend) {
        legend.draw(x, cursor + SPACE.hair, width);
        cursor += legendHeight();
      }
      cursor += SPACE.xs;
      body.draw(x, cursor, width);
      cursor += body.height(width);
      if (noteLines.length) notesBlock.draw(x, cursor + SPACE.xs, width);
    },
  };
};

export type HeadlineFigure = {
  label: string;
  value: string;
  trace?: Trace;
  /** For a value computed from several cells: how, so a test can redo it. */
  derivation?: Derivation;
  /** What the value is out of, or who it counts: "of 5,118 counted users". */
  qualifier?: string;
};

/**
 * A row of headline figures under a kicker, separated by hairlines rather
 * than boxed. Every figure in a row shares the kicker's scope, which is the
 * point: "selected period" and "current snapshot" are separate rows.
 */
export const figureRow = (
  pdf: ReportDocument,
  {
    kicker: label,
    detail,
    items,
  }: { kicker: string; detail?: string; items: readonly HeadlineFigure[] },
): Block => {
  const head = kicker(pdf, label, detail);
  const cellWidth = (width: number) => width / Math.max(1, items.length);
  const pad = SPACE.sm;
  const cellHeight = (width: number) =>
    Math.max(
      0,
      ...items.map((item) => {
        const inner = cellWidth(width) - 2 * pad;
        return (
          pdf.measure(item.label, TYPE.figureLabel, inner, 2) +
          pdf.lineHeight(TYPE.figure) +
          SPACE.hair +
          (item.qualifier
            ? pdf.measure(item.qualifier, TYPE.figureQualifier, inner, 2)
            : 0)
        );
      }),
    );
  return {
    height: (width) =>
      head.height(width) +
      SPACE.xs +
      STROKE.rule +
      SPACE.xs +
      cellHeight(width),
    draw: (x, y, width) => {
      head.draw(x, y, width);
      let top = y + head.height(width) + SPACE.xs;
      pdf.line(x, top, x + width, top, COLOUR.ink, STROKE.rule, {
        role: "figure-row-rule",
      });
      top += STROKE.rule + SPACE.xs;
      const height = cellHeight(width);
      items.forEach((item, index) => {
        const left = x + index * cellWidth(width);
        const inner = cellWidth(width) - 2 * pad;
        const textLeft = index === 0 ? left : left + pad;
        const textWidth = index === 0 ? inner + pad : inner;
        if (index > 0) {
          pdf.line(
            left,
            top,
            left,
            top + height,
            COLOUR.hairline,
            STROKE.hairline,
            { role: "figure-divider" },
          );
        }
        let cursor = pdf.text(item.label, textLeft, top, TYPE.figureLabel, {
          width: textWidth,
          maxLines: 2,
          role: "figure-label",
        });
        cursor = pdf.text(item.value, textLeft, cursor, TYPE.figure, {
          role: "figure-value",
          trace: item.trace,
          derivation: item.derivation,
          kind: "text",
        });
        if (item.qualifier) {
          pdf.text(
            item.qualifier,
            textLeft,
            cursor + SPACE.hair,
            TYPE.figureQualifier,
            { width: textWidth, maxLines: 2, role: "figure-qualifier" },
          );
        }
      });
    },
  };
};

/**
 * Observations: numbered factual statements, beside a short red rule. Only
 * sentences the data supports go here (phase 2 generates them); method
 * belongs in notes.
 */
export const observations = (
  pdf: ReportDocument,
  statements: readonly string[],
): Block => {
  const indent = 14;
  const textWidth = (width: number) => width - indent;
  const head = kicker(pdf, "Observations");
  return {
    height: (width) =>
      head.height(width) +
      SPACE.xs +
      statements.reduce(
        (sum, line) => sum + pdf.measure(line, TYPE.body, textWidth(width)),
        0,
      ) +
      SPACE.xs * Math.max(0, statements.length - 1),
    draw: (x, y, width) => {
      const total =
        statements.reduce(
          (sum, line) => sum + pdf.measure(line, TYPE.body, textWidth(width)),
          0,
        ) +
        SPACE.xs * Math.max(0, statements.length - 1);
      head.draw(x + indent, y, width - indent);
      let cursor = y + head.height(width) + SPACE.xs;
      pdf.line(
        x + STROKE.accentRule / 2,
        y,
        x + STROKE.accentRule / 2,
        cursor + total,
        COLOUR.accent,
        STROKE.accentRule,
        { role: "observation-rule" },
      );
      statements.forEach((statement, index) => {
        if (index > 0) cursor += SPACE.xs;
        pdf.text(
          `${index + 1}`,
          x + indent - 6,
          cursor,
          { ...TYPE.body, colour: COLOUR.inkTertiary },
          { align: "right", role: "observation-number" },
        );
        cursor = pdf.text(statement, x + indent, cursor, TYPE.body, {
          width: textWidth(width),
          role: "observation",
        });
      });
    },
  };
};

/**
 * The first page's masthead: logo, title, reporting period, generation time
 * and scope, on the left; nothing decorative.
 */
export const masthead = (
  pdf: ReportDocument,
  {
    title,
    period,
    generated,
    scope,
  }: { title: string; period: string; generated: string; scope: string },
): Block => {
  const logo = 26;
  const textLeft = logo + SPACE.md;
  return {
    height: (width) =>
      Math.max(
        logo,
        pdf.measure(title, TYPE.title, width - textLeft) +
          SPACE.xs +
          pdf.lineHeight(TYPE.lede),
      ) +
      SPACE.md +
      STROKE.rule +
      SPACE.xs +
      pdf.measure(`${generated}  ·  ${scope}`, TYPE.figureSubtitle, width),
    draw: (x, y, width) => {
      pdf.image(x, y, logo);
      let cursor = pdf.text(title, x + textLeft, y, TYPE.title, {
        width: width - textLeft,
        role: "report-title",
      });
      cursor += SPACE.xs;
      pdf.text(
        period,
        x + textLeft,
        cursor,
        { ...TYPE.lede, colour: COLOUR.ink },
        { role: "report-period" },
      );
      const ruleY =
        y +
        Math.max(
          logo,
          pdf.measure(title, TYPE.title, width - textLeft) +
            SPACE.xs +
            pdf.lineHeight(TYPE.lede),
        ) +
        SPACE.md;
      pdf.line(x, ruleY, x + width, ruleY, COLOUR.ink, STROKE.rule, {
        role: "masthead-rule",
      });
      pdf.text(
        `${generated}  ·  ${scope}`,
        x,
        ruleY + STROKE.rule + SPACE.xs,
        TYPE.figureSubtitle,
        { width, role: "report-scope" },
      );
    },
  };
};
