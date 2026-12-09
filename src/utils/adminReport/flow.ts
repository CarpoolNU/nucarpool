import type { ReportDocument } from "./document";
import { SPACE, type Orientation } from "./tokens";

/**
 * Content-driven pagination for the admin analytics PDF (SCRUM-837).
 *
 * The report is a column of **blocks** — a heading, a row of figures, a
 * chart, a note — each of which can say how tall it is at a width before it
 * draws. The flow places them top to bottom and starts a new page only when
 * the next block does not fit, so sections share pages instead of each
 * opening its own. A block is never split: a chart, a figure row or a note
 * is drawn whole on one page. Only tables split, and they do it themselves
 * (see `table.ts`) with their header repeated.
 *
 * Deliberately small: no nesting beyond a row of side-by-side blocks, and no
 * layout language. The report has a handful of shapes and this is exactly
 * enough for them.
 */

export type Block = {
  /** The block's height at `width`, in points, including its own padding. */
  height: (width: number) => number;
  /** Draws the block with its top-left at (`x`, `y`). */
  draw: (x: number, y: number, width: number) => void;
};

export type Flow = ReturnType<typeof createFlow>;

export const createFlow = (pdf: ReportDocument) => {
  let y = pdf.box().top;
  let started = false;

  const remaining = () => pdf.box().bottom - y;
  const pageIsEmpty = () => !pdf.pageHasContent(pdf.page());

  /** A new page, in the given orientation, with the cursor at the top. */
  const newPage = (orientation: Orientation = pdf.orientation()) => {
    pdf.addPage(orientation);
    y = pdf.box().top;
  };

  /**
   * Starts a new page unless `height` fits below the cursor. An empty page
   * always accepts, so a block taller than a page is drawn rather than
   * looping; such a block is a layout bug the margin tests catch.
   */
  const ensure = (height: number) => {
    if (height > remaining() + 0.01 && !pageIsEmpty()) newPage();
  };

  /** The gap before a block, dropped at the top of a page. */
  const gap = (space: number) => {
    if (y > pdf.box().top + 0.01) y += space;
  };

  /** Places a block, on a new page if it does not fit on this one. */
  const place = (
    block: Block,
    { before = SPACE.md as number }: { before?: number } = {},
  ) => {
    const width = pdf.box().width;
    const height = block.height(width);
    if (started) {
      if (height + before > remaining() && !pageIsEmpty()) newPage();
      else gap(before);
    }
    started = true;
    block.draw(pdf.box().left, y, width);
    y += height;
  };

  /**
   * Places blocks that must stay on one page together — a heading and the
   * first thing under it, or a figure and its note.
   */
  const placeTogether = (
    blocks: Block[],
    {
      before = SPACE.md as number,
      between = SPACE.sm as number,
    }: { before?: number; between?: number } = {},
  ) => {
    const width = pdf.box().width;
    const heights = blocks.map((block) => block.height(width));
    const total =
      heights.reduce((sum, h) => sum + h, 0) +
      between * Math.max(0, blocks.length - 1);
    if (started) {
      if (total + before > remaining() && !pageIsEmpty()) newPage();
      else gap(before);
    }
    started = true;
    blocks.forEach((block, index) => {
      if (index > 0) y += between;
      block.draw(pdf.box().left, y, width);
      y += heights[index];
    });
  };

  return {
    y: () => y,
    setY: (next: number) => {
      y = next;
      started = true;
    },
    remaining,
    ensure,
    newPage,
    place,
    placeTogether,
  };
};

/**
 * Side-by-side blocks sharing the content width by `weights`, separated by
 * the gutter. The row is as tall as its tallest block.
 */
export const row = (
  blocks: Block[],
  weights: number[] = blocks.map(() => 1),
  gutter: number = SPACE.gutter,
): Block => {
  const widths = (width: number) => {
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    const usable = width - gutter * (blocks.length - 1);
    return weights.map((weight) => (usable * weight) / total);
  };
  return {
    height: (width) => {
      const each = widths(width);
      return Math.max(
        0,
        ...blocks.map((block, index) => block.height(each[index])),
      );
    },
    draw: (x, top, width) => {
      const each = widths(width);
      let left = x;
      blocks.forEach((block, index) => {
        block.draw(left, top, each[index]);
        left += each[index] + gutter;
      });
    },
  };
};

/** A block with nothing in it, of a fixed height: vertical space. */
export const spacer = (height: number): Block => ({
  height: () => height,
  draw: () => undefined,
});

/** Blocks stacked in one column, as one block (so they move together). */
export const stack = (blocks: Block[], between: number = SPACE.sm): Block => ({
  height: (width) =>
    blocks.reduce((sum, block) => sum + block.height(width), 0) +
    between * Math.max(0, blocks.length - 1),
  draw: (x, top, width) => {
    let y = top;
    blocks.forEach((block, index) => {
      if (index > 0) y += between;
      block.draw(x, y, width);
      y += block.height(width);
    });
  },
});
