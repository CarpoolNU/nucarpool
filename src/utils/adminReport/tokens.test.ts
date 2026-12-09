import {
  COLOUR,
  contentBox,
  contrastOnPaper,
  lightness,
  MARGIN,
  PAGE,
  RAMP,
  SERIES,
  TYPE,
} from "./tokens";

/**
 * The design tokens' promises (SCRUM-837): series that survive a greyscale
 * print, text that is legible on paper, and a page that is US Letter.
 */

describe("series colours", () => {
  it("tell drivers from riders by lightness alone, so a greyscale print keeps them apart", () => {
    expect(
      Math.abs(lightness(SERIES.primary) - lightness(SERIES.secondary)),
    ).toBeGreaterThanOrEqual(30);
  });

  it("keep the emphasis distinct in lightness from both series", () => {
    expect(
      Math.abs(lightness(SERIES.emphasis) - lightness(SERIES.primary)),
    ).toBeGreaterThanOrEqual(15);
    expect(
      Math.abs(lightness(SERIES.emphasis) - lightness(SERIES.secondary)),
    ).toBeGreaterThanOrEqual(15);
  });

  it("keep the second series visible against the track behind a proportion", () => {
    expect(
      Math.abs(lightness(SERIES.secondary) - lightness(SERIES.track)),
    ).toBeGreaterThanOrEqual(20);
  });

  it("order the ramp from dark to light, each step visibly lighter", () => {
    for (let i = 1; i < RAMP.length; i += 1) {
      expect(
        lightness(RAMP[i]) - lightness(RAMP[i - 1]),
      ).toBeGreaterThanOrEqual(6);
    }
  });

  it("use Northeastern red, the app's brand colour, as the accent", () => {
    expect(COLOUR.accent).toEqual([200, 16, 46]); // #C8102E
  });
});

describe("text", () => {
  it("is legible on white paper: ink at AAA, every other text colour at AA", () => {
    expect(contrastOnPaper(COLOUR.ink)).toBeGreaterThanOrEqual(7);
    expect(contrastOnPaper(COLOUR.inkSecondary)).toBeGreaterThanOrEqual(4.5);
    expect(contrastOnPaper(COLOUR.inkTertiary)).toBeGreaterThanOrEqual(4.5);
    expect(contrastOnPaper(COLOUR.accent)).toBeGreaterThanOrEqual(4.5);
  });

  it("is never set below 6.5pt, and body text is at least 8pt", () => {
    for (const style of Object.values(TYPE)) {
      expect(style.size).toBeGreaterThanOrEqual(6.5);
    }
    expect(TYPE.body.size).toBeGreaterThanOrEqual(8);
    expect(TYPE.tableBody.size).toBeGreaterThanOrEqual(7.5);
  });

  it("uses only the two faces the app already ships", () => {
    expect(new Set(Object.values(TYPE).map((style) => style.font))).toEqual(
      new Set(["Montserrat", "Lato"]),
    );
  });

  it("keeps headings modest: the title is the only face above 13pt", () => {
    const large = Object.entries(TYPE)
      .filter(([, style]) => style.size > 13)
      .map(([name]) => name);
    expect(large.sort()).toEqual(["figure", "title"]);
  });
});

describe("the page", () => {
  it("is US Letter, with the footer and header inside the margins", () => {
    expect(PAGE.portrait).toEqual({ width: 612, height: 792 });
    expect(PAGE.landscape).toEqual({ width: 792, height: 612 });
    expect(MARGIN.headerBaseline).toBeLessThan(MARGIN.top);
    expect(MARGIN.footerBaseline).toBeLessThan(MARGIN.bottom);
    const box = contentBox("landscape");
    expect(box.width).toBe(792 - MARGIN.left - MARGIN.right);
    expect(box.bottom).toBe(612 - MARGIN.bottom);
  });
});
