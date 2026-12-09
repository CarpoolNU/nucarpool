/**
 * Design tokens for the admin analytics PDF (SCRUM-837, phase 1 of SCRUM-836).
 *
 * Every size, colour and spacing the report draws comes from here, so the
 * look is one decision made once rather than a constant per call site. Units
 * are PDF points (1/72 in) throughout.
 *
 * The direction is an institutional research publication, not a dashboard:
 *
 * - **Type does the hierarchy.** Montserrat (headings, figures) and Lato
 *   (text, tables) are the two faces the NUCarpool app already ships and that
 *   SCRUM-832 already embeds; no third face is introduced.
 * - **Ink and greys carry the data; red is an accent.** Northeastern red
 *   (`#C8102E`, the app's own brand colour) marks what the reader must not
 *   miss — a shortage, the report's rule lines — and is never the default
 *   fill of a chart or a table header.
 * - **Series are told apart by lightness first.** The two series that appear
 *   everywhere (drivers and riders) are near-black and mid-grey, so a
 *   greyscale print or a colour-blind reader loses nothing. A test pins the
 *   lightness gap.
 * - **No boxes.** Rules and white space separate content; no shadows, no
 *   gradients, no rounded cards, no filled table headers.
 */

export type Rgb = readonly [number, number, number];

/** US Letter. */
export const PAGE = {
  portrait: { width: 612, height: 792 },
  landscape: { width: 792, height: 612 },
} as const;

export type Orientation = keyof typeof PAGE;

/**
 * Page geometry. Content sits between the running header and footer; the
 * header and footer themselves sit inside the margins, never past them.
 */
export const MARGIN = {
  left: 54,
  right: 54,
  /** Where the running header's baseline sits. */
  headerBaseline: 38,
  /** The header rule, and so the top of the content area, sits below it. */
  top: 62,
  /** The bottom of the content area; the footer sits below. */
  bottom: 58,
  /** Where the footer's baseline sits, measured up from the page edge. */
  footerBaseline: 34,
} as const;

/** Printable content box for an orientation. */
export type ContentBox = {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
};

export const contentBox = (orientation: Orientation): ContentBox => {
  const { width, height } = PAGE[orientation];
  return {
    left: MARGIN.left,
    right: width - MARGIN.right,
    top: MARGIN.top,
    bottom: height - MARGIN.bottom,
    width: width - MARGIN.left - MARGIN.right,
    height: height - MARGIN.top - MARGIN.bottom,
  };
};

/** A 4pt base unit: every gap is a multiple of it. */
export const SPACE = {
  hair: 2,
  xs: 4,
  sm: 8,
  md: 12,
  lg: 18,
  xl: 28,
  /** Between two columns laid side by side. */
  gutter: 18,
} as const;

export const FONT = {
  heading: "Montserrat",
  body: "Lato",
} as const;

export type FontStyle = "normal" | "bold";

export type TypeStyle = {
  font: (typeof FONT)[keyof typeof FONT];
  style: FontStyle;
  size: number;
  /** Line height as a multiple of the size. */
  leading: number;
  colour: Rgb;
  /** Extra space between characters, in points; used only for small capitals. */
  tracking?: number;
  /** Written in capitals. Only the small kicker labels use this. */
  caps?: boolean;
};

export const COLOUR = {
  /** Text and the darker series. Not pure black: softer on paper. */
  ink: [26, 26, 26],
  /** Secondary text: labels, units, ledes. 7.0:1 on white. */
  inkSecondary: [89, 89, 89],
  /** Axis tick labels and the quietest text. 4.6:1 on white. */
  inkTertiary: [117, 117, 117],
  /** Section and table rules. */
  rule: [190, 190, 190],
  /** Gridlines and table row separators: one step off the paper. */
  hairline: [226, 226, 226],
  paper: [255, 255, 255],
  /** Northeastern red, from the app's theme. Accent only. */
  accent: [200, 16, 46],
} as const satisfies Record<string, Rgb>;

/**
 * Chart series, in fixed order. Lightness is the primary channel, so two
 * series stay distinct with colour removed; text never wears these.
 */
export const SERIES = {
  /** Drivers, and any single series. */
  primary: [38, 38, 38],
  /** Riders: the second series of a pair. */
  secondary: [166, 166, 166],
  /** The emphasised value: a shortage, the one bar the story is about. */
  emphasis: COLOUR.accent,
  /** The track behind a proportion, and an incomplete period's outline fill. */
  track: [238, 238, 238],
} as const satisfies Record<string, Rgb>;

/**
 * An ordered ramp for a proportion split into ranked parts (for example
 * "last seen" from most to least recent): dark to light in one grey hue.
 */
export const RAMP: readonly Rgb[] = [
  [38, 38, 38],
  [84, 84, 84],
  [125, 125, 125],
  [163, 163, 163],
  [196, 196, 196],
  [222, 222, 222],
];

const type = (style: Omit<TypeStyle, "leading"> & { leading?: number }) =>
  ({ leading: 1.3, ...style }) as TypeStyle;

/**
 * The type scale. Sizes are chosen for reading on paper at 100%: nothing
 * below 6.5pt, body text at 8.5pt, and one large title on the first page
 * only.
 */
export const TYPE = {
  /** The report title, first page only. */
  title: type({
    font: FONT.heading,
    style: "bold",
    size: 19,
    colour: COLOUR.ink,
    leading: 1.15,
  }),
  /** A section: "Growth and acquisition". */
  section: type({
    font: FONT.heading,
    style: "bold",
    size: 12.5,
    colour: COLOUR.ink,
    leading: 1.2,
  }),
  /** One sentence under a section title saying what it covers. */
  lede: type({
    font: FONT.body,
    style: "normal",
    size: 9,
    colour: COLOUR.inkSecondary,
  }),
  /** A figure's title: "New signups per week". */
  figureTitle: type({
    font: FONT.heading,
    style: "bold",
    size: 8.5,
    colour: COLOUR.ink,
  }),
  /** The population and unit under a figure title. */
  figureSubtitle: type({
    font: FONT.body,
    style: "normal",
    size: 7.5,
    colour: COLOUR.inkSecondary,
  }),
  /** A small capitalised label above a group: "CURRENT SNAPSHOT". */
  kicker: type({
    font: FONT.heading,
    style: "bold",
    size: 6.5,
    colour: COLOUR.inkSecondary,
    tracking: 0.6,
    caps: true,
  }),
  body: type({
    font: FONT.body,
    style: "normal",
    size: 8.5,
    colour: COLOUR.ink,
    leading: 1.4,
  }),
  bodyStrong: type({
    font: FONT.body,
    style: "bold",
    size: 8.5,
    colour: COLOUR.ink,
    leading: 1.4,
  }),
  /** Captions and notes under a figure. */
  note: type({
    font: FONT.body,
    style: "normal",
    size: 7,
    colour: COLOUR.inkSecondary,
    leading: 1.35,
  }),
  /** A headline figure's value. */
  figure: type({
    font: FONT.heading,
    style: "bold",
    size: 17,
    colour: COLOUR.ink,
    leading: 1.1,
  }),
  /** The label above a headline figure. */
  figureLabel: type({
    font: FONT.body,
    style: "normal",
    size: 7.5,
    colour: COLOUR.inkSecondary,
    leading: 1.25,
  }),
  /** The qualifier under a headline figure: "of 5,118 counted users". */
  figureQualifier: type({
    font: FONT.body,
    style: "normal",
    size: 6.5,
    colour: COLOUR.inkTertiary,
    leading: 1.25,
  }),
  /** Axis ticks and chart labels. */
  axis: type({
    font: FONT.body,
    style: "normal",
    size: 6.5,
    colour: COLOUR.inkTertiary,
    leading: 1.2,
  }),
  /** A value printed at the end of a bar or line. */
  dataLabel: type({
    font: FONT.body,
    style: "normal",
    size: 6.5,
    colour: COLOUR.ink,
    leading: 1.1,
  }),
  /** Table header cells. */
  tableHead: type({
    font: FONT.heading,
    style: "bold",
    size: 6.5,
    colour: COLOUR.inkSecondary,
    leading: 1.25,
  }),
  /** Table body cells. */
  tableBody: type({
    font: FONT.body,
    style: "normal",
    size: 7.5,
    colour: COLOUR.ink,
    leading: 1.25,
  }),
  /** The running header and footer. */
  chrome: type({
    font: FONT.body,
    style: "normal",
    size: 6.5,
    colour: COLOUR.inkTertiary,
    leading: 1.2,
  }),
  chromeStrong: type({
    font: FONT.heading,
    style: "bold",
    size: 6.5,
    colour: COLOUR.inkSecondary,
    leading: 1.2,
    tracking: 0.4,
    caps: true,
  }),
} as const satisfies Record<string, TypeStyle>;

/** Line weights, in points. */
export const STROKE = {
  /** Gridlines and table row separators. */
  hairline: 0.35,
  /** Axis baselines and table header rules. */
  rule: 0.6,
  /** A chart's data line. */
  line: 1.25,
  /** The short accent rule beside an observation. */
  accentRule: 1.5,
} as const;

/** Chart geometry. */
export const CHART = {
  /** The thickest a bar or column may be; a band's leftover is air. */
  maxBarThickness: 14,
  /** The gap between the two bars of a pair. */
  pairGap: 1,
  /** Share of a band a single column or bar fills, before the cap. */
  bandFill: 0.72,
  /** Space reserved left of a plot for y-axis tick labels. */
  yAxisWidth: 26,
  /** Space reserved under a plot for x-axis tick labels. */
  xAxisHeight: 13,
  /** The most y-axis ticks a plot shows, so gridlines stay sparse. */
  maxYTicks: 5,
  /** The least horizontal room an x-axis label is given, in points. */
  minXLabelSpacing: 34,
  /** A line's end marker radius. */
  markerRadius: 1.6,
  /** Height of a proportion bar. */
  proportionHeight: 9,
  /** The thickness of the white gap between touching parts. */
  surfaceGap: 0.75,
} as const;

/** Table geometry. */
export const TABLE = {
  cellPaddingX: 4,
  cellPaddingY: 2.6,
  /** Header rows a table may start a page with, plus this many body rows. */
  minBodyRowsOnPage: 3,
} as const;

/** sRGB → CIE L* (0–100), for the greyscale-separation check. */
export const lightness = ([r, g, b]: Rgb): number => {
  const linear = (channel: number) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const y = 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  return y > 216 / 24389 ? 116 * Math.cbrt(y) - 16 : (24389 / 27) * y;
};

/** WCAG contrast ratio of a colour against white paper. */
export const contrastOnPaper = ([r, g, b]: Rgb): number => {
  const linear = (channel: number) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const luminance =
    0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  return 1.05 / (luminance + 0.05);
};
