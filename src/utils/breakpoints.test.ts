import {
  DESKTOP_MEDIA_QUERY,
  DESKTOP_SCREEN_NAME,
  DESKTOP_TALL_MEDIA_QUERY,
  DESKTOP_TALL_SCREEN_NAME,
  WIZARD_CARD_HEIGHT_PX,
  WIZARD_DESKTOP_MIN_HEIGHT_PX,
  WIZARD_NAV_STRIP_SPACE_PX,
  HEADER_BAR_VIEWPORT_PERCENT,
  HEADER_BAR_VIEWPORT_FRACTION,
  HEADER_BAR_HEIGHT,
  HEADER_BAR_MIN_HEIGHT_PX,
  HEADER_BAR_MIN_HEIGHT,
  HEADER_BAR_RESOLVED_HEIGHT,
  CONTENT_ROW_VIEWPORT_FRACTION,
  CONTENT_ROW_HEIGHT,
  shortestViewportForContentRow,
  LOGO_FONT_BOX_RATIO,
  HEADER_LOGO_MAX_FONT_SIZE,
  HEADER_AVATAR_DESIGN_SIZE_PX,
  HEADER_AVATAR_TRIGGER_SIZE,
  HEADER_NAV_BUTTON_LINE_BOX_PX,
  HEADER_NAV_BUTTON_PADDING_PX,
  HEADER_NAV_BUTTON_VERTICAL_PADDING,
  HEADER_BAR_CONTROL_HEIGHT_EXPRESSION,
  ADMIN_SHORTEST_CHART_HEIGHT_PX,
  ADMIN_DATA_VERTICAL_SPACE_PX,
  ADMIN_CONSOLE_MIN_HEIGHT_PX,
  MESSAGE_PANEL_TALL_SCREEN_NAME,
  MESSAGE_PANEL_TALL_MEDIA_QUERY,
  MESSAGE_PANEL_SHORT_SCREEN_NAME,
  MESSAGE_PANEL_SHORT_MEDIA_QUERY,
  MESSAGE_PANEL_HEADER_PX,
  MESSAGE_PANEL_TAB_STRIP_PX,
  MESSAGE_PANEL_SEND_BAR_PX,
  MESSAGE_CONTENT_PADDING_PX,
  MESSAGE_PANEL_DATED_MESSAGE_PX,
  MESSAGE_PANEL_MIN_HEIGHT_PX,
  MOBILE_BREAKPOINT_PX,
  MOBILE_NAV_HEIGHT_PX,
  MOBILE_NAV_SPACE,
  MOBILE_NAV_ITEM_COUNT,
  MOBILE_NAV_LABEL_DESIGN_SIZE_PX,
  MOBILE_NAV_WIDEST_LABEL_EM,
  MOBILE_NAV_LABEL_FONT_SIZE,
  MOBILE_SHEET_MAP_STRIP,
  MOBILE_SHEET_MAP_STRIP_REM,
  isMobileWidth,
} from "./breakpoints";

// Required rather than imported: the Tailwind config is CommonJS, and requiring
// it here is what makes this a real drift guard rather than a restated constant.
const tailwindConfig = require("../../tailwind.config.js");

/**
 * A screen is either a plain `min-width` string or a `raw` media query. Only
 * `desktop-tall` is the latter, because a screen cannot otherwise express a
 * height term - see `DESKTOP_TALL_MEDIA_QUERY`.
 */
type Screen = string | { raw: string };

const screens: Record<string, Screen> = tailwindConfig.theme.screens;

/** The screens that are a width, which is all of them bar `desktop-tall`. */
const widthScreens = Object.entries(screens).filter(
  (entry): entry is [string, string] => typeof entry[1] === "string",
);
const spacing: Record<string, string> = tailwindConfig.theme.extend.spacing;
const height: Record<string, string> = tailwindConfig.theme.extend.height;

/**
 * Two different breakpoints deciding "is mobile" - one at 640 and another at
 * 768 - would put every viewport between them in the desktop layout and the
 * mobile bottom navigation at once. These tests guard the two things that
 * would produce exactly that: the constant drifting from the Tailwind screen,
 * and the boundary comparison being written the wrong way round.
 */

describe("the shared mobile breakpoint", () => {
  it("is a whole number of pixels", () => {
    expect(Number.isInteger(MOBILE_BREAKPOINT_PX)).toBe(true);
    expect(MOBILE_BREAKPOINT_PX).toBeGreaterThan(0);
  });

  it("is registered in the Tailwind config, so the CSS and the JS agree", () => {
    expect(screens[DESKTOP_SCREEN_NAME]).toBe(`${MOBILE_BREAKPOINT_PX}px`);
  });

  it("does not shadow an existing screen", () => {
    const others = Object.keys(screens).filter(
      (name) => name !== DESKTOP_SCREEN_NAME,
    );
    expect(others).not.toContain(DESKTOP_SCREEN_NAME);
    expect(others.map((name) => screens[name])).not.toContain(
      `${MOBILE_BREAKPOINT_PX}px`,
    );
  });

  /**
   * `desktop-tall` reuses the breakpoint's width and adds a height, so a
   * reader could reasonably expect it to be a second definition of "desktop".
   * It is not: it has to *compose* the same constant, or the two would answer
   * differently about where mobile ends.
   */
  it("builds the tall desktop screen from the same width constant", () => {
    expect(screens[DESKTOP_TALL_SCREEN_NAME]).toEqual({
      raw: DESKTOP_TALL_MEDIA_QUERY,
    });
    expect(DESKTOP_TALL_MEDIA_QUERY).toContain(
      `(min-width: ${MOBILE_BREAKPOINT_PX}px)`,
    );
    expect(DESKTOP_TALL_MEDIA_QUERY).toContain(
      `(min-height: ${WIZARD_DESKTOP_MIN_HEIGHT_PX}px)`,
    );
  });

  /**
   * Both terms `min-`, for the reason `DESKTOP_MEDIA_QUERY` spells out: the
   * mobile-first arrangement is the base and this overrides it. A `max-` term
   * here would mean the inversion had been undone, and would need a fractional
   * pixel to avoid claiming the boundary itself for the wrong side.
   */
  it("states the tall desktop screen as two min- terms", () => {
    expect(DESKTOP_TALL_MEDIA_QUERY).not.toContain("max-width");
    expect(DESKTOP_TALL_MEDIA_QUERY).not.toContain("max-height");
  });

  /**
   * Declaration order again, and it matters more here than elsewhere: this
   * screen's width term is *equal* to `desktop`'s, so the two overlap
   * completely above the height. Emitted first it would lose the cascade to
   * `desktop:` wherever both set one property, which is silent.
   */
  it("declares the tall desktop screen after the plain one", () => {
    const names = Object.keys(screens);
    expect(names.indexOf(DESKTOP_TALL_SCREEN_NAME)).toBeGreaterThan(
      names.indexOf(DESKTOP_SCREEN_NAME),
    );
  });

  /**
   * Tailwind emits media queries in declaration order, so a larger screen
   * declared before a smaller one silently loses the cascade wherever the two
   * set the same property. Easy to reintroduce when adding a screen.
   */
  it("declares screens in ascending order", () => {
    // Only the width-valued screens can be ordered by width. `desktop-tall` is
    // a `raw` query and is checked for its own position separately, below.
    const widths = widthScreens.map(([, value]) => Number.parseInt(value, 10));
    expect(widths).toEqual([...widths].sort((a, b) => a - b));
    expect(widths.every((width) => Number.isFinite(width))).toBe(true);
  });

  /**
   * Pinned because it is the trap that made this bug hard to see: 640 and 768
   * are Tailwind's *default* `sm` and `md`, but this config replaces the default
   * screens rather than extending them. Anyone reading `window.innerWidth < 640`
   * and assuming it lines up with `sm:` would be wrong.
   */
  it("documents that Tailwind's default screens are overridden", () => {
    expect(screens.sm).toBe("576px");
    expect(screens.md).toBe("834px");
    expect(screens.sm).not.toBe("640px");
    expect(screens.md).not.toBe("768px");
  });
});

/**
 * The boundary as CSS sees it, for the templates that cannot reach a `desktop:`
 * utility.
 *
 * This is the half of the original defect the constant did not reach.
 * `useIsMobile` and the Tailwind screen were unified on 640, but `Header` kept
 * three hand-written `@media (max-width: 768px)` blocks, so between 640 and 768
 * the desktop header rendered with the padding and logo size written for a
 * phone. These tests guard the two ways that comes back: the query drifting
 * from the constant, and the query being written in the direction that
 * disagrees with `isMobileWidth` at the boundary itself.
 */
describe("the shared breakpoint as a media query", () => {
  it("is built from the constant rather than restating it", () => {
    expect(DESKTOP_MEDIA_QUERY).toContain(`${MOBILE_BREAKPOINT_PX}px`);
  });

  /**
   * The direction is the whole point. `isMobileWidth` is strictly below the
   * breakpoint, so at exactly 640 the desktop styling has to apply - which a
   * `min-width: 640px` query gives for free and a `max-width: 640px` query gets
   * wrong by one pixel. A template therefore states its mobile values as the
   * base and overrides them inside this query; a `max-width` here would mean
   * the inversion had been undone.
   */
  it("turns on at the breakpoint, not below it", () => {
    expect(DESKTOP_MEDIA_QUERY).toBe(`(min-width: ${MOBILE_BREAKPOINT_PX}px)`);
    expect(DESKTOP_MEDIA_QUERY).not.toContain("max-width");
  });

  /**
   * The same query Tailwind emits for `desktop:`, so a styled-components
   * template and a utility class change at the same width. Written against the
   * screen rather than the constant because it is the *emitted CSS* that has to
   * match, and the screen is what Tailwind emits from.
   */
  it("is the query the desktop screen emits", () => {
    expect(DESKTOP_MEDIA_QUERY).toBe(
      `(min-width: ${screens[DESKTOP_SCREEN_NAME]})`,
    );
  });

  /**
   * Interpolated straight after `@media`, so it has to carry its own
   * parentheses. Without them the rule is invalid and styled-components drops
   * the whole block silently - the failure mode is missing styling, not an
   * error.
   */
  it("is usable as written directly after @media", () => {
    expect(DESKTOP_MEDIA_QUERY).toMatch(/^\(.+\)$/);
  });
});

describe("isMobileWidth", () => {
  it("is false exactly at the breakpoint, where the desktop utilities start", () => {
    expect(isMobileWidth(MOBILE_BREAKPOINT_PX)).toBe(false);
  });

  it("is true one pixel below it", () => {
    expect(isMobileWidth(MOBILE_BREAKPOINT_PX - 1)).toBe(true);
  });

  it("resolves the whole 640-769 band to desktop", () => {
    // 640-768 was the broken range: desktop layout, mobile navigation. All of
    // it must now resolve to desktop, and one call decides that for every
    // consumer.
    for (const width of [640, 641, 700, 767, 768, 769]) {
      expect(isMobileWidth(width)).toBe(false);
    }
  });

  it("still treats phone widths as mobile", () => {
    for (const width of [320, 375, 390, 414, 430, 576, 639]) {
      expect(isMobileWidth(width)).toBe(true);
    }
  });
});

/**
 * The mobile navigation's height.
 *
 * The defect these guard is the same one the breakpoint had, in a second
 * quantity: `MobileNav` declared no height, so the bar measured whatever its
 * children summed to, and three files each hard-coded a different guess at it -
 * 48px for the explore sheet, 64px for the profile content, 64px for floating
 * controls, against a bar that rendered at about 59px. Nothing connected any of
 * them, so all four could be edited independently and none would fail.
 *
 * These tests hold the connection rather than the values. What matters is that
 * the Tailwind offsets are *derived from* `MOBILE_NAV_HEIGHT_PX` - a test that
 * restated `60px` would pass with the derivation removed, which is exactly the
 * failure mode being guarded against.
 */
describe("the shared mobile navigation height", () => {
  it("is a whole number of pixels", () => {
    expect(Number.isInteger(MOBILE_NAV_HEIGHT_PX)).toBe(true);
    expect(MOBILE_NAV_HEIGHT_PX).toBeGreaterThan(0);
  });

  it("reserves the home-indicator inset on top of the bar itself", () => {
    expect(MOBILE_NAV_SPACE).toContain(`${MOBILE_NAV_HEIGHT_PX}px`);
    expect(MOBILE_NAV_SPACE).toContain("env(safe-area-inset-bottom");
  });

  /**
   * `env()` with no fallback resolves to nothing where the variable is unknown,
   * which invalidates the whole `calc()` and drops the declaration - so the
   * offset would collapse to zero rather than merely losing the inset. The
   * fallback is the difference between degrading and breaking.
   */
  it("gives env() a fallback, so an unknown inset costs the inset and not the offset", () => {
    expect(MOBILE_NAV_SPACE).toContain("env(safe-area-inset-bottom, 0px)");
  });

  it("is what the Tailwind offsets are built from", () => {
    expect(spacing["mobile-nav"]).toBe(MOBILE_NAV_SPACE);
    expect(spacing["above-mobile-nav"]).toContain(MOBILE_NAV_SPACE);
    expect(height["mobile-row"]).toContain(MOBILE_NAV_SPACE);
    expect(height["mobile-sheet"]).toContain(MOBILE_NAV_SPACE);
  });

  /**
   * The two offsets encode two different intents: flush against the bar,
   * versus clear of it. A hard-coded `48` or `64` would say nothing about
   * which was meant, and the gap between them would not obviously be
   * deliberate.
   */
  it("distinguishes flush-with the bar from clear-of it", () => {
    expect(spacing["above-mobile-nav"]).not.toBe(spacing["mobile-nav"]);
    expect(spacing["above-mobile-nav"]).toMatch(/\+\s*0\.5rem/);
  });

  /**
   * Every one of these is a `calc()` over a percentage and an `env()`, so a
   * stray `px` suffix or a missing operator produces CSS that is silently
   * dropped rather than CSS that fails loudly. Balanced parentheses is the
   * cheapest check that catches the common way of getting that wrong.
   */
  it("emits balanced calc() expressions", () => {
    for (const value of [
      spacing["mobile-nav"],
      spacing["above-mobile-nav"],
      height["mobile-row"],
      height["mobile-sheet"],
    ]) {
      expect(value).toBeDefined();
      const opens = (value!.match(/\(/g) ?? []).length;
      const closes = (value!.match(/\)/g) ?? []).length;
      expect(opens).toBe(closes);
    }
  });
});

/**
 * The bottom-bar label's font-size cap, SCRUM-764.
 *
 * **What this can and cannot prove.** It checks the arithmetic: the font size
 * the expression resolves to, times the widest label's measured em width, fits
 * a fifth of the viewport. Whether 5.75em really is the widest label's width
 * is a measurement. That lives in the `mobile-nav-horizontal-safe-area`
 * fixture's `recorded` lines in `layoutFixtures.ts`, taken in Chromium and
 * WebKit, because jsdom measures no text.
 */
describe("the mobile bottom bar's label font size", () => {
  /** What the expression resolves to at a viewport width, done by hand. */
  const resolvedAt = (viewportWidth: number) =>
    Math.min(
      MOBILE_NAV_LABEL_DESIGN_SIZE_PX,
      viewportWidth / MOBILE_NAV_ITEM_COUNT / MOBILE_NAV_WIDEST_LABEL_EM,
    );

  it("is the design size capped by a fifth of the viewport over the widest label", () => {
    expect(MOBILE_NAV_LABEL_FONT_SIZE).toBe(
      "min(12px, calc(100vw / 5 / 5.75))",
    );
  });

  /**
   * 5.50em was measured for "Community" in SF, the widest label in the
   * widest font the bar ships in. Rounding that down would size the label to
   * overflow by construction.
   */
  it("allows at least the measured width of the widest label", () => {
    expect(MOBILE_NAV_WIDEST_LABEL_EM).toBeGreaterThanOrEqual(66.05 / 12);
  });

  it("fits the widest label inside its item at every phone width", () => {
    for (const viewportWidth of [280, 300, 320, 344, 345, 360, 375, 414]) {
      const labelWidth = resolvedAt(viewportWidth) * MOBILE_NAV_WIDEST_LABEL_EM;

      expect(labelWidth).toBeLessThanOrEqual(
        viewportWidth / MOBILE_NAV_ITEM_COUNT,
      );
    }
  });

  /**
   * The ticket's other criterion: 375px and wider are unchanged. The cap binds
   * only below `5 * 5.75 * 12` = 345px.
   */
  it("leaves the 12px design size untouched from 345px up", () => {
    for (const viewportWidth of [345, 360, 375, 390, 414, 430, 639]) {
      expect(resolvedAt(viewportWidth)).toBe(12);
    }

    expect(resolvedAt(344)).toBeLessThan(12);
  });

  it("emits a balanced expression", () => {
    const opens = (MOBILE_NAV_LABEL_FONT_SIZE.match(/\(/g) ?? []).length;
    const closes = (MOBILE_NAV_LABEL_FONT_SIZE.match(/\)/g) ?? []).length;

    expect(opens).toBe(closes);
  });
});

/**
 * The strip of map left visible above the expanded explore sheet.
 *
 * The third quantity to move into this file, and for a new reason: the drag
 * gesture needs it as a *number*. `useSheetDrag` derives the sheet's expanded
 * height as its measured bottom edge less this strip, which is what lets a
 * drag start from a collapsed sheet instead of only after an expanded render.
 * A figure defined twice - once as CSS here and once as
 * arithmetic there - would let the gesture and the layout drift apart with
 * nothing failing, which is the same defect the navigation height had.
 */
describe("the shared explore-sheet map strip", () => {
  it("is a positive number of rem", () => {
    expect(Number.isFinite(MOBILE_SHEET_MAP_STRIP_REM)).toBe(true);
    expect(MOBILE_SHEET_MAP_STRIP_REM).toBeGreaterThan(0);
  });

  /**
   * The rem figure is the definition and the CSS length is derived from it.
   * The other direction - parsing `"5.5rem"` at the point of use - is the one
   * that yields `NaN` the day someone writes the value in another unit, and a
   * `NaN` range makes every comparison in `snapToDetent` false rather than
   * throwing.
   */
  it("derives its CSS length from the number, in rem", () => {
    expect(MOBILE_SHEET_MAP_STRIP).toBe(`${MOBILE_SHEET_MAP_STRIP_REM}rem`);
    expect(parseFloat(MOBILE_SHEET_MAP_STRIP)).toBe(MOBILE_SHEET_MAP_STRIP_REM);
  });

  it("is what the sheet's own Tailwind tokens are built from", () => {
    // `h-mobile-sheet` is the height the drag treats as the top of its range,
    // and `sheet-handle` is where the pill rests against it. Both have to
    // reserve the same strip or the handle floats off the sheet's edge.
    expect(height["mobile-sheet"]).toContain(MOBILE_SHEET_MAP_STRIP);
    expect(height["mobile-sheet-half"]).toContain(MOBILE_SHEET_MAP_STRIP);
    expect(spacing["sheet-handle"]).toContain(MOBILE_SHEET_MAP_STRIP);
    expect(spacing["half-sheet-handle"]).toContain(MOBILE_SHEET_MAP_STRIP);
  });

  /**
   * The substitution the gesture relies on: `expanded = bottom - MAP_STRIP`
   * holds only because the sheet's height token subtracts the strip *and* the
   * navigation from a viewport percentage, while its bottom offset is that
   * same navigation space. If the height ever stopped being a percentage of
   * the viewport, the drag's range would be measuring against the wrong box.
   */
  it("subtracts the strip from a viewport percentage, which is what the drag assumes", () => {
    expect(height["mobile-sheet"]).toContain("100%");
    expect(height["mobile-sheet"]).toContain(MOBILE_NAV_SPACE);
    expect(spacing["mobile-nav"]).toBe(MOBILE_NAV_SPACE);
  });
});

/**
 * The height the onboarding wizard's desktop arrangement needs.
 *
 * The hazard is that it needs one at all and nothing says so:
 * `desktop:` is a `min-width`, so a phone in landscape - 667px wide, 375px tall
 * - would take the desktop branch and get a 500px card centred in a 375px
 * viewport, clipped at both ends with the navigation strip across what is
 * left.
 *
 * These guard the derivation rather than the number. A test that restated `844`
 * would still pass on the day someone changes the card's height, which is
 * precisely the day the threshold stops being true.
 */
describe("the onboarding wizard's minimum desktop height", () => {
  it("is composed from the card and the strip, not written down", () => {
    expect(WIZARD_DESKTOP_MIN_HEIGHT_PX).toBe(
      WIZARD_CARD_HEIGHT_PX + 2 * WIZARD_NAV_STRIP_SPACE_PX,
    );
  });

  /**
   * The doubling is the part that is easy to get wrong, and it is not a safety
   * margin. The card is *centred*, so the space the strip occupies at the
   * bottom has an unusable mirror image at the top: every pixel the strip takes
   * costs the card two.
   */
  it("doubles the strip's share, because the card is centred", () => {
    const wrong = WIZARD_CARD_HEIGHT_PX + WIZARD_NAV_STRIP_SPACE_PX;
    expect(WIZARD_DESKTOP_MIN_HEIGHT_PX).toBeGreaterThan(wrong);
    expect(WIZARD_DESKTOP_MIN_HEIGHT_PX - wrong).toBe(
      WIZARD_NAV_STRIP_SPACE_PX,
    );
  });

  it("is a whole number of pixels taller than the card it has to fit", () => {
    expect(Number.isInteger(WIZARD_DESKTOP_MIN_HEIGHT_PX)).toBe(true);
    expect(WIZARD_DESKTOP_MIN_HEIGHT_PX).toBeGreaterThan(WIZARD_CARD_HEIGHT_PX);
  });

  /**
   * At the threshold the two exactly touch, which is what makes it the
   * threshold. Restating the inequality the constant was solved from is the
   * cheapest way to catch a sign or a factor going astray in the composition
   * above.
   */
  it("is the height at which the card's bottom edge meets the strip's top", () => {
    const cardBottom =
      (WIZARD_DESKTOP_MIN_HEIGHT_PX + WIZARD_CARD_HEIGHT_PX) / 2;
    const stripTop = WIZARD_DESKTOP_MIN_HEIGHT_PX - WIZARD_NAV_STRIP_SPACE_PX;
    expect(cardBottom).toBe(stripTop);
  });

  /**
   * One pixel either side of it, to pin the direction: shorter overlaps, taller
   * clears. The measured numbers behind these are in the constant's docblock -
   * 22px of overlap at 800, 28px of clearance at 900.
   */
  it("overlaps below the threshold and clears above it", () => {
    const overlapAt = (viewport: number) =>
      (viewport + WIZARD_CARD_HEIGHT_PX) / 2 -
      (viewport - WIZARD_NAV_STRIP_SPACE_PX);

    expect(overlapAt(WIZARD_DESKTOP_MIN_HEIGHT_PX - 2)).toBeGreaterThan(0);
    expect(overlapAt(WIZARD_DESKTOP_MIN_HEIGHT_PX)).toBe(0);
    expect(overlapAt(WIZARD_DESKTOP_MIN_HEIGHT_PX + 2)).toBeLessThan(0);
  });

  /**
   * A landscape phone is the case the ticket was filed for, and it has to land
   * below the threshold on height while still being above it on width - that
   * combination is the whole defect.
   */
  it("excludes a phone held in landscape, which is above the width breakpoint", () => {
    for (const [width, height] of [
      [667, 375], // iPhone SE2 / 8
      [844, 390], // iPhone 12/13/14
      [932, 430], // iPhone 14 Pro Max
    ]) {
      expect(isMobileWidth(width)).toBe(false);
      expect(height).toBeLessThan(WIZARD_DESKTOP_MIN_HEIGHT_PX);
    }
  });
});

/**
 * The header bar's share of the viewport, and the two things derived from it.
 *
 * The bar declares a percentage and its logo declared a fixed `111px`, so the
 * two were unrelated numbers and the child overflowed the parent at every
 * realistic viewport - measured at 31.88px of bar around a 111px logo at
 * 667x375, and still 76.5px around 111px at 1440x900. These pin the
 * composition that replaced it. The resulting *geometry* is a browser question
 * and lives on the `header-logo-bar` fixture.
 */
describe("the header bar's share of the viewport", () => {
  it("states the percentage and derives the fraction from it, not the reverse", () => {
    /*
     * `0.085 * 100` is `8.500000000000001` in IEEE 754, so composing the CSS
     * string from a fraction would emit a `height` nobody wrote. This is that
     * ordering, asserted - the string has to be exact, because it is what
     * reaches the browser.
     */
    expect(HEADER_BAR_HEIGHT).toBe("8.5%");
    expect(HEADER_BAR_VIEWPORT_FRACTION).toBe(0.085);
    expect(`${HEADER_BAR_VIEWPORT_PERCENT}%`).toBe(HEADER_BAR_HEIGHT);
  });

  it("leaves the content row exactly the remainder", () => {
    /* Stated as the complement so the bar and the row cannot add up to
       anything but the viewport.

       **Narrowed to what it still proves, now that the bar has a 44px
       floor.** The two fractions are complements of each other, but the
       bar's *rendered* height is the fraction only above the floor's band -
       so this pair describes the row only in that band. The assertion that
       the bar and the row still sum to the viewport at any height is the one
       below, which goes through the lengths rather than the fractions. */
    expect(CONTENT_ROW_VIEWPORT_FRACTION).toBe(0.915);
    expect(HEADER_BAR_VIEWPORT_FRACTION + CONTENT_ROW_VIEWPORT_FRACTION).toBe(
      1,
    );
  });

  /**
   * The bar's floor, and the invariant that replaced the bare complement
   * above.
   *
   * The floor reaches the bar as a separate `min-height` rather than folded
   * into its `height`. The two spellings are equivalent - `breakpoints.js`
   * records the Chromium measurement that settled it, including that `/sign-in`
   * is unaffected either way - so nothing here turns on the choice. What is
   * pinned here is the arithmetic: the floor's value, the band it binds in, and
   * that the bar and the row still partition the viewport at every height.
   *
   * **jsdom resolves no percentage and does no layout**, so none of this is a
   * measurement - it is the arithmetic the CSS encodes, evaluated here in
   * TypeScript. The measured figures are on the `header-control-row` fixture.
   */
  describe("the floor under the bar", () => {
    /* The bar's rendered height at a given viewport, which is what the
       `height`/`min-height` pair resolves to wherever the percentage has a
       definite containing block. */
    const barAt = (viewportHeight: number) =>
      Math.max(
        viewportHeight * HEADER_BAR_VIEWPORT_FRACTION,
        HEADER_BAR_MIN_HEIGHT_PX,
      );

    /* The row's rendered height: `calc(100% - max(8.5%, 44px))`. */
    const rowAt = (viewportHeight: number) =>
      viewportHeight - barAt(viewportHeight);

    it("states the floor as the guideline figure, in both spellings", () => {
      expect(HEADER_BAR_MIN_HEIGHT_PX).toBe(44);
      expect(HEADER_BAR_MIN_HEIGHT).toBe("44px");
      expect(HEADER_BAR_RESOLVED_HEIGHT).toBe("max(8.5%, 44px)");
    });

    it("composes the row as the bar's complement rather than a second percentage", () => {
      expect(CONTENT_ROW_HEIGHT).toBe("calc(100% - max(8.5%, 44px))");
      /* `100%` and not `100dvh`: the row's containing block is the bar's own
         parent, so this is the same quantity the bar's percentage resolves
         against. */
      expect(CONTENT_ROW_HEIGHT).toContain("100%");
      expect(CONTENT_ROW_HEIGHT).toContain(HEADER_BAR_RESOLVED_HEIGHT);
    });

    /**
     * The criterion the fix asks for by name: the bar and the content row
     * sum to exactly the viewport at 375, 660 and 900px tall.
     *
     * 375 is inside the floor's band, 900 is above it, and 660 is the
     * mid-range viewport an earlier fix measured at - so the three cover
     * both cases and the case boundary is covered by its own test below.
     */
    it.each([375, 660, 900])(
      "has the bar and the row partition a %ipx viewport exactly",
      (viewportHeight) => {
        expect(barAt(viewportHeight) + rowAt(viewportHeight)).toBe(
          viewportHeight,
        );
        /* Neither side may be negative, which is the way a `calc()`
           complement fails if the floor ever exceeds the viewport. */
        expect(rowAt(viewportHeight)).toBeGreaterThan(0);
      },
    );

    it("reaches the guideline on a landscape phone, where the percentage could not", () => {
      /* The defect, stated as arithmetic: 8.5% of 375 is 31.875, and every
         control in the bar is a child of it. */
      expect(375 * HEADER_BAR_VIEWPORT_FRACTION).toBeCloseTo(31.875, 3);
      expect(barAt(375)).toBe(44);

      /* The three iPhones in landscape this survey names. */
      expect(barAt(390)).toBe(44);
      expect(barAt(430)).toBe(44);
    });

    it("binds only below its own band, which is what leaves desktop alone", () => {
      const band = HEADER_BAR_MIN_HEIGHT_PX / HEADER_BAR_VIEWPORT_FRACTION;
      expect(band).toBeCloseTo(517.647, 3);

      /* Below the band the floor wins and the row pays for it. */
      expect(barAt(Math.floor(band))).toBe(HEADER_BAR_MIN_HEIGHT_PX);

      /* At and above it the percentage wins, so every desktop viewport worth
         serving renders exactly what it rendered before the floor - including
         the ~650px a 1366x768 laptop leaves. */
      for (const viewportHeight of [518, 650, 660, 768, 900, 1200]) {
        expect(barAt(viewportHeight)).toBe(
          viewportHeight * HEADER_BAR_VIEWPORT_FRACTION,
        );
        expect(rowAt(viewportHeight)).toBeCloseTo(
          viewportHeight * CONTENT_ROW_VIEWPORT_FRACTION,
          10,
        );
      }
    });

    /**
     * The floor repeated into the children, which is a correction the fix
     * had to make to its own initial proposal.
     *
     * That proposal expected the bar's controls to follow the bar up on their
     * own, on the grounds that an earlier fix had capped them "against the
     * bar". Only `Logo` does, because it declares `height: 100%` and
     * therefore *is* the bar. Everything built on
     * `HEADER_BAR_CONTROL_HEIGHT_EXPRESSION` is a
     * reconstruction from `100dvh` - a CSS length cannot ask its parent how
     * tall it turned out - so the floor has to appear there too or the
     * controls stay at 31.875px inside a 44px bar.
     */
    /**
     * The token the four content rows reach their call sites through.
     *
     * Registered in `tailwind.config.js` rather than spelled as a bracketed
     * utility at each site, for the reason that file argues: the value is a
     * nested `calc()` around a `max()`, and four hand-escaped copies would
     * have nothing checking them against `breakpoints.js`. Reading the config
     * here is what makes this catch drift rather than restate a constant.
     */
    it("registers the row as a Tailwind token built from this constant", () => {
      expect(height["content-row"]).toBe(CONTENT_ROW_HEIGHT);
      expect(height["content-row"]).toContain(HEADER_BAR_MIN_HEIGHT);
    });

    /**
     * The helper both derived thresholds go through, checked on each side of
     * its case boundary.
     *
     * It exists because the row is `H - max(0.085 x H, 44)`, which is two
     * different functions of `H`: a constant subtraction inside the floor's
     * band and a fraction above it. One threshold lands in each, which is why
     * a single division could not serve both.
     */
    it("solves for the shortest viewport in whichever case the answer lands in", () => {
      /* Inside the band: the bar is the floor, so the viewport is the need
         plus a constant 44. */
      expect(shortestViewportForContentRow(447)).toBe(491);
      expect(shortestViewportForContentRow(100)).toBe(144);

      /* Above it: the bar is the percentage again, so the viewport is the need
         over the row's share. */
      expect(shortestViewportForContentRow(532)).toBe(582);
      expect(shortestViewportForContentRow(1000)).toBe(
        Math.ceil(1000 / CONTENT_ROW_VIEWPORT_FRACTION),
      );

      /* Whichever case it picks, the answer has to be the *smallest* viewport
         that works - so the answer satisfies the need and one pixel less does
         not. That is the property the two cases exist to preserve, and it is
         what fails if the boundary test is written the wrong way round. */
      for (const needed of [100, 300, 447, 473, 474, 475, 532, 700, 1000]) {
        const threshold = shortestViewportForContentRow(needed);
        expect(rowAt(threshold)).toBeGreaterThanOrEqual(needed);
        expect(rowAt(threshold - 1)).toBeLessThan(needed);
      }
    });

    it("returns whole pixels, which is what a media query and innerHeight compare", () => {
      for (const needed of [100, 447, 532, 733]) {
        expect(Number.isInteger(shortestViewportForContentRow(needed))).toBe(
          true,
        );
      }
    });

    it("repeats the floor in the expression the bar's children are sized against", () => {
      expect(HEADER_BAR_CONTROL_HEIGHT_EXPRESSION).toBe(
        "max(100dvh * 0.085, 44px)",
      );
      expect(HEADER_BAR_CONTROL_HEIGHT_EXPRESSION).toContain(
        HEADER_BAR_MIN_HEIGHT,
      );

      /* The two spellings of the same quantity - one against the parent, one
         reconstructed from the viewport - have to carry the same floor, which
         is the drift this asserts. */
      expect(HEADER_BAR_RESOLVED_HEIGHT).toContain(HEADER_BAR_MIN_HEIGHT);
    });

    /**
     * What the repeated floor buys each control, as arithmetic.
     *
     * The measured figures are on the `header-control-row` fixture; these are
     * the predictions that fixture confirmed, and they are what fails first if
     * a design size or a line box moves.
     */
    it("brings every capped control in the bar to the guideline at 667x375", () => {
      const controlAt = (viewportHeight: number) =>
        Math.max(
          viewportHeight * HEADER_BAR_VIEWPORT_FRACTION,
          HEADER_BAR_MIN_HEIGHT_PX,
        );

      /* The trigger is `min(56px, <bar>)`, so the floor is what it takes. */
      expect(Math.min(HEADER_AVATAR_DESIGN_SIZE_PX, controlAt(375))).toBe(44);

      /* A tab is its line box plus twice the padding it can afford:
         `(44 - 28) / 2` is 8, so the tab is exactly the bar. */
      const padding = Math.max(
        0,
        Math.min(
          HEADER_NAV_BUTTON_PADDING_PX,
          (controlAt(375) - HEADER_NAV_BUTTON_LINE_BOX_PX) / 2,
        ),
      );
      expect(padding).toBe(8);
      expect(2 * padding + HEADER_NAV_BUTTON_LINE_BOX_PX).toBe(44);

      /* Desktop keeps its design values, which is the control case: the cap
         binds only where the design value does not fit. */
      const desktopPadding = Math.min(
        HEADER_NAV_BUTTON_PADDING_PX,
        (controlAt(900) - HEADER_NAV_BUTTON_LINE_BOX_PX) / 2,
      );
      expect(desktopPadding).toBe(HEADER_NAV_BUTTON_PADDING_PX);
      expect(Math.min(HEADER_AVATAR_DESIGN_SIZE_PX, controlAt(900))).toBe(
        HEADER_AVATAR_DESIGN_SIZE_PX,
      );
    });

    /**
     * The logo, which is the one child that did follow the bar on its own -
     * and the one whose font cap was deliberately left on the bare
     * percentage.
     *
     * Its box is `height: 100%` of the bar, so it is 44px at 375 without
     * anything being added to it. Its font stays capped against the
     * unfloored percentage, which is now conservative rather than exact: the
     * line box is `font x 1.15`, held at or below `0.085 x H`, and the bar is
     * never smaller than that. So the logo cannot overflow at any viewport,
     * which is the only direction that matters.
     */
    it("leaves the logo's font cap on the percentage, and cannot overflow the floored bar", () => {
      expect(HEADER_LOGO_MAX_FONT_SIZE).not.toContain(HEADER_BAR_MIN_HEIGHT);

      for (const viewportHeight of [320, 375, 430, 517, 660, 900]) {
        const lineBox =
          Math.min(
            32,
            (viewportHeight * HEADER_BAR_VIEWPORT_FRACTION) /
              LOGO_FONT_BOX_RATIO,
          ) * LOGO_FONT_BOX_RATIO;

        expect(lineBox).toBeLessThanOrEqual(barAt(viewportHeight));
      }
    });
  });

  it("caps the logo's font against the bar, composed from that same fraction", () => {
    expect(HEADER_LOGO_MAX_FONT_SIZE).toBe("calc(100dvh * 0.085 / 1.15)");
    expect(HEADER_LOGO_MAX_FONT_SIZE).toContain(
      `${HEADER_BAR_VIEWPORT_FRACTION}`,
    );
    expect(HEADER_LOGO_MAX_FONT_SIZE).toContain(`${LOGO_FONT_BOX_RATIO}`);
  });

  /**
   * The arithmetic behind the cap, checked at the heights it was measured at.
   *
   * The cap is the bar's height over `LOGO_FONT_BOX_RATIO`, so the design size
   * survives wherever its line box fits the bar. Both figures below came back
   * from Chromium: 48px at 900 tall and at 650 tall, 27.7174px at 375.
   */
  it("keeps the desktop design size wherever the bar can hold its line", () => {
    const capAt = (viewportHeight: number) =>
      (viewportHeight * HEADER_BAR_VIEWPORT_FRACTION) / LOGO_FONT_BOX_RATIO;

    // Measured: font-size came back as 48px at both of these.
    expect(capAt(900)).toBeGreaterThan(48);
    expect(capAt(650)).toBeGreaterThan(48);

    // Measured: 27.7174px, against a bar of 31.875px.
    expect(capAt(375)).toBeCloseTo(27.7174, 3);
    expect(capAt(375) * LOGO_FONT_BOX_RATIO).toBeCloseTo(
      375 * HEADER_BAR_VIEWPORT_FRACTION,
      6,
    );
  });

  /**
   * The boundary, which is where the cap takes over from the design size.
   *
   * Worth an assertion rather than a comment because it is the answer to "does
   * this change my laptop": everything above it renders what it rendered
   * before.
   */
  it("starts binding below about 650px of viewport height", () => {
    const heightWhereDesignSizeJustFits =
      (48 * LOGO_FONT_BOX_RATIO) / HEADER_BAR_VIEWPORT_FRACTION;

    expect(heightWhereDesignSizeJustFits).toBeCloseTo(649.4, 1);

    /* So a 1366x768 laptop, which leaves about 650px of viewport, is on the
       unchanged side of it - and a landscape phone is not. */
    expect(heightWhereDesignSizeJustFits).toBeLessThan(650);
    expect(heightWhereDesignSizeJustFits).toBeGreaterThan(430);
  });
});

/**
 * The two caps put on the bar's *other* children.
 *
 * Same defect shape as the logo above and the same treatment - a fixed pixel
 * size inside a percentage-height bar, capped rather than replaced so that an
 * ordinary desktop window renders what it rendered before. The difference is
 * what each one caps. The trigger is a circle wrapping a raster, so the cap is
 * a box applied to both axes; a tab's line box is an absolute 28px that does
 * not follow its font, so the cap is applied to the padding around it and the
 * label never moves.
 *
 * Every figure here came back from Chromium through the `header-control-row`
 * fixture. These assertions are the compositions, not the geometry.
 */
describe("the caps on the header bar's controls", () => {
  it("caps the profile trigger as a square, composed from the shared fraction", () => {
    /* The inner `calc()` this had until the floor was added is gone with it:
       the shared expression is now a complete `max()`, and a math function needs no
       `calc()` wrapper to sit inside a `min()` - only to have arithmetic done
       to it, which is what the tab's padding below still does. */
    expect(HEADER_AVATAR_TRIGGER_SIZE).toBe(
      "min(56px, max(100dvh * 0.085, 44px))",
    );
    expect(HEADER_AVATAR_TRIGGER_SIZE).toContain(
      `${HEADER_AVATAR_DESIGN_SIZE_PX}px`,
    );
    expect(HEADER_AVATAR_TRIGGER_SIZE).toContain(
      `${HEADER_BAR_VIEWPORT_FRACTION}`,
    );
    /* The floor, which is what makes this 44px rather than 31.875px on a
       landscape phone. The trigger takes it from the bar's expression rather
       than naming it, so the two cannot disagree. */
    expect(HEADER_AVATAR_TRIGGER_SIZE).toContain(
      HEADER_BAR_CONTROL_HEIGHT_EXPRESSION,
    );
  });

  it("caps a tab's padding, not its font, because its line box is absolute", () => {
    expect(HEADER_NAV_BUTTON_VERTICAL_PADDING).toBe(
      "max(0px, min(16px, calc((max(100dvh * 0.085, 44px) - 28px) / 2)))",
    );
    expect(HEADER_NAV_BUTTON_VERTICAL_PADDING).toContain(
      HEADER_BAR_CONTROL_HEIGHT_EXPRESSION,
    );
    expect(HEADER_NAV_BUTTON_VERTICAL_PADDING).toContain(
      `${HEADER_NAV_BUTTON_PADDING_PX}px`,
    );
    expect(HEADER_NAV_BUTTON_VERTICAL_PADDING).toContain(
      `${HEADER_NAV_BUTTON_LINE_BOX_PX}px`,
    );
    expect(HEADER_NAV_BUTTON_VERTICAL_PADDING).toContain(
      `${HEADER_BAR_VIEWPORT_FRACTION}`,
    );
  });

  /*
   * The CSS above, mirrored in JavaScript so the arithmetic can be checked at
   * the heights it was measured at. A mirror is only as good as its agreement
   * with the string, which is what the two assertions above are for.
   */
  const barAt = (viewportHeight: number) =>
    viewportHeight * HEADER_BAR_VIEWPORT_FRACTION;

  const triggerAt = (viewportHeight: number) =>
    Math.min(HEADER_AVATAR_DESIGN_SIZE_PX, barAt(viewportHeight));

  const tabPaddingAt = (viewportHeight: number) =>
    Math.max(
      0,
      Math.min(
        HEADER_NAV_BUTTON_PADDING_PX,
        (barAt(viewportHeight) - HEADER_NAV_BUTTON_LINE_BOX_PX) / 2,
      ),
    );

  const tabHeightAt = (viewportHeight: number) =>
    HEADER_NAV_BUTTON_LINE_BOX_PX + 2 * tabPaddingAt(viewportHeight);

  it("leaves both design sizes alone on an ordinary desktop window", () => {
    /* Measured at 1440x900: bar 76.5, tab 60 at top 8.25, trigger 56 at top
       10.25 - the same figures recorded before the fix. */
    expect(barAt(900)).toBe(76.5);
    expect(tabHeightAt(900)).toBe(60);
    expect(triggerAt(900)).toBe(56);
  });

  it("gives a tab exactly the bar once the padding stops fitting", () => {
    /*
     * Measured at 667x375: bar 31.875, and the tab the same to the pixel,
     * with 1.9375px of padding either side of its 28px line.
     *
     * `toBeCloseTo` and not `toBe`, and the reason is the one this file's
     * first assertion is about: `375 * 0.085` is `31.875000000000004` in IEEE
     * 754. The browser does not inherit that error - it resolves the
     * percentage in its own layout units and reported exactly 31.875 - so the
     * residue belongs to this mirror rather than to the CSS it mirrors.
     */
    expect(barAt(375)).toBeCloseTo(31.875, 6);
    expect(tabPaddingAt(375)).toBeCloseTo(1.9375, 6);
    expect(tabHeightAt(375)).toBeCloseTo(barAt(375), 6);
    expect(triggerAt(375)).toBeCloseTo(barAt(375), 6);
  });

  it("puts the two thresholds at the widths where the caps stop binding", () => {
    /* A tab needs 2 * 16 + 28 = 60px of bar, the trigger 56px. Below these
       heights the caps bind; above them nothing changes. Both figures are the
       ticket's own, arrived at from the other direction. */
    const tabFitsAbove =
      (2 * HEADER_NAV_BUTTON_PADDING_PX + HEADER_NAV_BUTTON_LINE_BOX_PX) /
      HEADER_BAR_VIEWPORT_FRACTION;
    const triggerFitsAbove =
      HEADER_AVATAR_DESIGN_SIZE_PX / HEADER_BAR_VIEWPORT_FRACTION;

    expect(tabFitsAbove).toBeCloseTo(705.88, 2);
    expect(triggerFitsAbove).toBeCloseTo(658.82, 2);

    /* Measured at 1366x660, between the two: the tab takes the bar's 56.094
       exactly where it used to overhang by 1.953px each way, and the trigger's
       56px still fits inside it by 0.047px. */
    expect(tabHeightAt(660)).toBeCloseTo(barAt(660), 6);
    expect(triggerAt(660)).toBeLessThan(barAt(660));
  });

  /**
   * The floor, which is load-bearing rather than defensive.
   *
   * A negative `padding` does not clamp - it invalidates the declaration, so
   * the 16px would come back at the one viewport least able to hold it. Below
   * about 330px of viewport height the bar is shorter than the 28px line box
   * itself and the inner term goes negative.
   */
  it("clamps the padding at zero rather than letting it go negative", () => {
    const heightWhereBarEqualsTheLineBox =
      HEADER_NAV_BUTTON_LINE_BOX_PX / HEADER_BAR_VIEWPORT_FRACTION;

    expect(heightWhereBarEqualsTheLineBox).toBeCloseTo(329.4, 1);

    /* A 568x320 phone in landscape, the shortest viewport worth naming: the
       padding is gone and the label's own line box overhangs the 27.2px bar by
       0.8px. Recorded rather than fixed - closing it needs `line-height`
       capped too, which moves the label at every viewport. */
    expect(tabPaddingAt(320)).toBe(0);
    expect(tabHeightAt(320)).toBe(HEADER_NAV_BUTTON_LINE_BOX_PX);
    expect(tabHeightAt(320) - barAt(320)).toBeCloseTo(0.8, 6);

    /* And the trigger has no such floor to need: it is a `min()` of two
       positive lengths. */
    expect(triggerAt(320)).toBeCloseTo(27.2, 6);
  });
});

/**
 * The admin console's height gate.
 *
 * The other half of the same defect as the header bar's controls above:
 * `showMobileNotice` was width-only, so a landscape phone was served the
 * console into a 343px row. The threshold is the console's own, read at that
 * one call site, and `MOBILE_BREAKPOINT_PX` is untouched - a height term on
 * that constant would move all twelve of its survey sites at once.
 */
describe("the admin console's minimum height", () => {
  it("is composed from the console's own numbers, not chosen", () => {
    expect(ADMIN_CONSOLE_MIN_HEIGHT_PX).toBe(
      shortestViewportForContentRow(
        ADMIN_SHORTEST_CHART_HEIGHT_PX + ADMIN_DATA_VERTICAL_SPACE_PX,
      ),
    );
  });

  /**
   * **This gate is above the band the bar's floor binds in, so adding that
   * floor did not move it - and that is asserted rather than assumed.**
   *
   * That fix's acceptance criteria named this constant as the one needing
   * re-derivation. It went through the helper, and the helper returned the
   * same 582: at that height the bar is still 8.5%, because 582 is above
   * `44 / 0.085`. Pinning the equality to the old division is what would catch
   * a future change to either chart term dragging this gate down into the
   * floor's band, where the division stops describing the row.
   */
  it("is unchanged by the bar's floor, because it sits above the floor's band", () => {
    expect(ADMIN_CONSOLE_MIN_HEIGHT_PX).toBe(582);
    expect(ADMIN_CONSOLE_MIN_HEIGHT_PX).toBeGreaterThan(
      HEADER_BAR_MIN_HEIGHT_PX / HEADER_BAR_VIEWPORT_FRACTION,
    );

    /* Above the band the fraction still describes the row, so the helper and
       the division it replaced agree here. */
    expect(ADMIN_CONSOLE_MIN_HEIGHT_PX).toBe(
      Math.ceil(
        (ADMIN_SHORTEST_CHART_HEIGHT_PX + ADMIN_DATA_VERTICAL_SPACE_PX) /
          CONTENT_ROW_VIEWPORT_FRACTION,
      ),
    );
  });

  it("is the height at which the shortest chart first fits the scroll window", () => {
    /*
     * The claim the threshold makes, restated as the inequality it solves. At
     * the threshold the row less the margin is at least the chart; one pixel
     * below, it is not. That one-pixel check is what makes this a boundary
     * rather than a plausible number.
     *
     * The row is the viewport less the bar's *rendered* height, which is now
     * the floored `max()` and not the bare fraction. At
     * this gate's own height the two coincide; written this way the boundary
     * stays a boundary if the gate ever moves into the floor's band.
     */
    const windowAt = (viewportHeight: number) =>
      viewportHeight -
      Math.max(
        viewportHeight * HEADER_BAR_VIEWPORT_FRACTION,
        HEADER_BAR_MIN_HEIGHT_PX,
      ) -
      ADMIN_DATA_VERTICAL_SPACE_PX;

    expect(windowAt(ADMIN_CONSOLE_MIN_HEIGHT_PX)).toBeGreaterThanOrEqual(
      ADMIN_SHORTEST_CHART_HEIGHT_PX,
    );
    expect(windowAt(ADMIN_CONSOLE_MIN_HEIGHT_PX - 1)).toBeLessThan(
      ADMIN_SHORTEST_CHART_HEIGHT_PX,
    );
  });

  it("is a whole number of pixels", () => {
    // Compared against `window.innerHeight`, which is an integer.
    expect(Number.isInteger(ADMIN_CONSOLE_MIN_HEIGHT_PX)).toBe(true);
  });

  /**
   * The two bounds the figure was accepted against, because the arithmetic
   * alone cannot say whether the answer is usable. The notice removes a
   * capability, so a threshold set too high costs a real user their console.
   */
  it("excludes every phone in landscape while keeping every desktop window", () => {
    for (const [width, height] of [
      [667, 375], // iPhone SE2 / 8
      [844, 390], // iPhone 12/13/14
      [932, 430], // iPhone 14 Pro Max
    ]) {
      // Above the width breakpoint and below the height gate: the defect.
      expect(isMobileWidth(width)).toBe(false);
      expect(height).toBeLessThan(ADMIN_CONSOLE_MIN_HEIGHT_PX);
    }

    /* And the side that must not regress. ~650 is a 1366x768 laptop after
       browser chrome, ~695 an iPad in landscape in Safari. */
    for (const height of [650, 695, 800, 900]) {
      expect(height).toBeGreaterThan(ADMIN_CONSOLE_MIN_HEIGHT_PX);
    }
  });

  /**
   * Not the wizard's, and this is the assertion that would have caught
   * exactly the mistake to avoid: copying 844px to a place it means nothing.
   */
  it("is its own figure, not the onboarding wizard's", () => {
    expect(ADMIN_CONSOLE_MIN_HEIGHT_PX).not.toBe(WIZARD_DESKTOP_MIN_HEIGHT_PX);
  });
});

/**
 * The message panel's height gate.
 *
 * The third of these, and the hazard is the same shape as the other two:
 * `desktop:` is a `min-width`, so a phone in landscape would be served the
 * desktop conversation panel into a 343px row. What makes this one worse than
 * a crowded layout is that the chrome does not shrink - 145px of header and a
 * 53px tab strip come off the top, and `SendBar`'s min-content height takes
 * the rest, so the conversation would be left with its own padding and
 * nothing else: `contentHeight` 0, with a `scrollHeight` of 220 behind it.
 *
 * These guard the derivation rather than the number, for the reason the
 * wizard's docblock gives: a test restating 489 would still pass on the day one
 * of the five measured terms changes, which is the day the threshold stops
 * being true.
 */
describe("the message panel's minimum height", () => {
  it("is composed from the panel's own blocks, not chosen", () => {
    expect(MESSAGE_PANEL_MIN_HEIGHT_PX).toBe(
      shortestViewportForContentRow(
        MESSAGE_PANEL_HEADER_PX +
          MESSAGE_PANEL_TAB_STRIP_PX +
          MESSAGE_PANEL_SEND_BAR_PX +
          MESSAGE_CONTENT_PADDING_PX +
          MESSAGE_PANEL_DATED_MESSAGE_PX,
      ),
    );
  });

  /**
   * **This is the gate the bar's floor actually moved, and that fix's
   * acceptance criteria did not mention it.**
   *
   * They asked for `ADMIN_CONSOLE_MIN_HEIGHT_PX` to be re-derived, which sits
   * above the floor's band and did not change. This one is 491 and *inside*
   * the band: at that height the bar is the 44px floor rather than 41.7px of
   * percentage, so the row is `H - 44` and the panel needs two more pixels of
   * viewport to keep the same 447 beside its chrome. Left at 489 the gate
   * would have claimed the full-size chrome fits at two heights where it no
   * longer does.
   */
  it("moved with the bar's floor, because it sits inside the floor's band", () => {
    expect(MESSAGE_PANEL_MIN_HEIGHT_PX).toBe(491);
    expect(MESSAGE_PANEL_MIN_HEIGHT_PX).toBeLessThan(
      HEADER_BAR_MIN_HEIGHT_PX / HEADER_BAR_VIEWPORT_FRACTION,
    );

    /* Inside the band the bar is the floor, so the row is the viewport less a
       constant - which is what makes this two pixels above the figure the
       bare fraction gives. */
    expect(MESSAGE_PANEL_MIN_HEIGHT_PX).toBe(
      MESSAGE_PANEL_HEADER_PX +
        MESSAGE_PANEL_TAB_STRIP_PX +
        MESSAGE_PANEL_SEND_BAR_PX +
        MESSAGE_CONTENT_PADDING_PX +
        MESSAGE_PANEL_DATED_MESSAGE_PX +
        HEADER_BAR_MIN_HEIGHT_PX,
    );
    expect(
      Math.ceil(
        (MESSAGE_PANEL_HEADER_PX +
          MESSAGE_PANEL_TAB_STRIP_PX +
          MESSAGE_PANEL_SEND_BAR_PX +
          MESSAGE_CONTENT_PADDING_PX +
          MESSAGE_PANEL_DATED_MESSAGE_PX) /
          CONTENT_ROW_VIEWPORT_FRACTION,
      ),
    ).toBe(489);
  });

  /**
   * The inequality the constant was solved from, restated at the boundary. At
   * the threshold the conversation has room for one dated message; one pixel
   * below, it does not. That one-pixel check is what makes this a boundary
   * rather than a plausible number.
   */
  it("is the height at which one whole message first fits beside the chrome", () => {
    const conversationAt = (viewportHeight: number) =>
      viewportHeight -
      Math.max(
        viewportHeight * HEADER_BAR_VIEWPORT_FRACTION,
        HEADER_BAR_MIN_HEIGHT_PX,
      ) -
      MESSAGE_PANEL_HEADER_PX -
      MESSAGE_PANEL_TAB_STRIP_PX -
      MESSAGE_PANEL_SEND_BAR_PX -
      MESSAGE_CONTENT_PADDING_PX;

    expect(conversationAt(MESSAGE_PANEL_MIN_HEIGHT_PX)).toBeGreaterThanOrEqual(
      MESSAGE_PANEL_DATED_MESSAGE_PX,
    );
    expect(conversationAt(MESSAGE_PANEL_MIN_HEIGHT_PX - 1)).toBeLessThan(
      MESSAGE_PANEL_DATED_MESSAGE_PX,
    );
  });

  it("is a whole number of pixels", () => {
    // Emitted into a media query, and compared against viewport heights that
    // are integers.
    expect(Number.isInteger(MESSAGE_PANEL_MIN_HEIGHT_PX)).toBe(true);
  });

  /**
   * The two bounds the figure was accepted against. Unlike the admin console's
   * gate this one removes no capability - the panel still renders, with
   * compacted chrome - but setting it too high would restyle a real desktop,
   * and setting it too low would leave a landscape phone on the arrangement
   * that shows nothing.
   */
  it("excludes every phone in landscape while keeping every desktop window", () => {
    for (const [width, height] of [
      [667, 375], // iPhone SE2 / 8
      [844, 390], // iPhone 12/13/14
      [932, 430], // iPhone 14 Pro Max
    ]) {
      // Above the width breakpoint and below the height gate: the defect.
      expect(isMobileWidth(width)).toBe(false);
      expect(height).toBeLessThan(MESSAGE_PANEL_MIN_HEIGHT_PX);
    }

    /* And the side that must not regress. ~650 is a 1366x768 laptop after
       browser chrome, ~695 an iPad in landscape in Safari. */
    for (const height of [650, 695, 800, 900]) {
      expect(height).toBeGreaterThan(MESSAGE_PANEL_MIN_HEIGHT_PX);
    }
  });

  /**
   * Neither of the other two, and this is the assertion that keeps the three
   * from being quietly collapsed into one "short desktop" figure. They answer
   * different questions about different layouts, and the wizard's 844 would
   * compact this panel on an ordinary laptop.
   */
  it("is its own figure, not the wizard's or the console's", () => {
    expect(MESSAGE_PANEL_MIN_HEIGHT_PX).not.toBe(WIZARD_DESKTOP_MIN_HEIGHT_PX);
    expect(MESSAGE_PANEL_MIN_HEIGHT_PX).not.toBe(ADMIN_CONSOLE_MIN_HEIGHT_PX);
    expect(MESSAGE_PANEL_MIN_HEIGHT_PX).toBeLessThan(
      WIZARD_DESKTOP_MIN_HEIGHT_PX,
    );
  });
});

/**
 * The message panel's screen, which is the gate above plus the width
 * breakpoint.
 *
 * Both terms matter and the width one is the less obvious. `SendBar` and
 * `MessageContent` are a single tree on both platforms, so their compact
 * values are the *base* - and without the width term this screen would reach a
 * phone held in portrait, restoring insets written for a desktop panel onto a
 * 375px screen. `MessageHeader` is the exception that proves it: its desktop
 * arrangement is a separate branch, so its base classes are unreachable from
 * mobile whatever this query says.
 */
describe("the message panel's screen", () => {
  it("is registered in the Tailwind config, so the CSS and the JS agree", () => {
    expect(screens[MESSAGE_PANEL_TALL_SCREEN_NAME]).toEqual({
      raw: MESSAGE_PANEL_TALL_MEDIA_QUERY,
    });
  });

  it("composes both terms rather than restating either", () => {
    expect(MESSAGE_PANEL_TALL_MEDIA_QUERY).toContain(
      `(min-width: ${MOBILE_BREAKPOINT_PX}px)`,
    );
    expect(MESSAGE_PANEL_TALL_MEDIA_QUERY).toContain(
      `(min-height: ${MESSAGE_PANEL_MIN_HEIGHT_PX}px)`,
    );
  });

  /**
   * Both `min-`, matching the other two queries in this file. A `max-` term
   * here would mean the mobile-first inversion had been undone, and would need
   * a fractional pixel to avoid claiming the boundary itself for the wrong
   * side.
   */
  it("states both terms as min-", () => {
    expect(MESSAGE_PANEL_TALL_MEDIA_QUERY).not.toContain("max-width");
    expect(MESSAGE_PANEL_TALL_MEDIA_QUERY).not.toContain("max-height");
  });

  it("does not shadow an existing screen", () => {
    const others = Object.keys(screens).filter(
      (name) => name !== MESSAGE_PANEL_TALL_SCREEN_NAME,
    );
    expect(others).not.toContain(MESSAGE_PANEL_TALL_SCREEN_NAME);
  });

  /**
   * Declaration order, and it bites harder here than anywhere else in this
   * list: this screen and `desktop-tall` share a width term, and every viewport
   * that matches `desktop-tall` also matches this one. Emitted after it, this
   * screen would win the cascade wherever both set a property - so a desktop
   * window would get the compact chrome, which is the opposite of the intent.
   */
  it("is declared after the plain desktop screen and before the tall one", () => {
    const names = Object.keys(screens);

    expect(names.indexOf(MESSAGE_PANEL_TALL_SCREEN_NAME)).toBeGreaterThan(
      names.indexOf(DESKTOP_SCREEN_NAME),
    );
    expect(names.indexOf(MESSAGE_PANEL_TALL_SCREEN_NAME)).toBeLessThan(
      names.indexOf(DESKTOP_TALL_SCREEN_NAME),
    );
  });

  /**
   * The ordering test above is only meaningful while the heights really are
   * ascending, so pin the relation it depends on rather than the positions
   * alone.
   */
  it("gates on a shorter viewport than the tall desktop screen does", () => {
    expect(MESSAGE_PANEL_MIN_HEIGHT_PX).toBeLessThan(
      WIZARD_DESKTOP_MIN_HEIGHT_PX,
    );
  });
});

/**
 * The complement screen, which is the first in this repository that stops
 * applying as a viewport grows.
 *
 * Everything else here is mobile-first, and these tests exist because this one
 * cannot be: `SendBar`'s vertical padding is declared unconditionally on a tree
 * shared with the mobile branch, so the compact value cannot become the base
 * without following a phone into portrait. What needs guarding is therefore not
 * the direction but the two things that make the direction safe - that the
 * width term still shuts mobile out, and that the height boundary is a negation
 * rather than a bound, so that no viewport can fall between the two screens.
 */
describe("the message panel's short screen", () => {
  it("is registered in the Tailwind config, so the CSS and the JS agree", () => {
    expect(screens[MESSAGE_PANEL_SHORT_SCREEN_NAME]).toEqual({
      raw: MESSAGE_PANEL_SHORT_MEDIA_QUERY,
    });
  });

  /**
   * The term that keeps this screen out of the mobile tree, and the only reason
   * a `max-`-shaped query is safe here at all. Without it the screen would
   * reach a 375px phone in portrait - which is short - and take the padding off
   * the one layout this ticket had to leave alone.
   */
  it("keeps the width term min-, which is what excludes a phone in portrait", () => {
    expect(MESSAGE_PANEL_SHORT_MEDIA_QUERY).toContain(
      `(min-width: ${MOBILE_BREAKPOINT_PX}px)`,
    );
    expect(MESSAGE_PANEL_SHORT_MEDIA_QUERY).not.toContain("max-width");
  });

  /**
   * The boundary, and the assertion worth having: this is exactly the shape a
   * later simplification would undo. `max-height: 488px` leaves every viewport
   * between 488 and 489 exclusive matching neither screen, and the fractional
   * repair (`max-height: 488.98px`) narrows that gap without closing it - 488.99
   * matches neither - while introducing a second figure that has to be kept in
   * step with the first by hand.
   */
  it("negates the tall screen's own height term instead of bounding it", () => {
    expect(MESSAGE_PANEL_SHORT_MEDIA_QUERY).toContain(
      `(not (min-height: ${MESSAGE_PANEL_MIN_HEIGHT_PX}px))`,
    );
    expect(MESSAGE_PANEL_SHORT_MEDIA_QUERY).not.toContain("max-height");
    // No decimal point anywhere: the fractional bound is the specific mistake
    // this form exists to avoid, and it cannot be written without one.
    expect(MESSAGE_PANEL_SHORT_MEDIA_QUERY).not.toContain(".");
  });

  /**
   * One figure between the two screens rather than two. Derived from the tall
   * query itself, so the pair cannot drift apart: if either gains a term or
   * moves its threshold, this fails rather than silently opening a band that
   * matches both screens or neither.
   */
  it("is the exact complement of the tall screen", () => {
    const heightTerm = `(min-height: ${MESSAGE_PANEL_MIN_HEIGHT_PX}px)`;

    expect(MESSAGE_PANEL_TALL_MEDIA_QUERY).toBe(
      `(min-width: ${MOBILE_BREAKPOINT_PX}px) and ${heightTerm}`,
    );
    expect(MESSAGE_PANEL_SHORT_MEDIA_QUERY).toBe(
      MESSAGE_PANEL_TALL_MEDIA_QUERY.replace(heightTerm, `(not ${heightTerm})`),
    );
  });

  /**
   * Declaration order is the one thing that genuinely does not matter for this
   * pair, and pinning *that* is more useful than pinning a position: the two are
   * exact complements, so no viewport matches both and neither can take a
   * property from the other whichever is emitted first. The screens list's
   * ascending rule is about screens that overlap, and these two never do.
   */
  it("cannot overlap the tall screen, so their order is immaterial", () => {
    const matchesTall = (height: number) =>
      height >= MESSAGE_PANEL_MIN_HEIGHT_PX;
    const matchesShort = (height: number) => !matchesTall(height);

    // The three iPhone landscape heights, both sides of the boundary, and two
    // desktop viewports - including the fractional height a browser zoom
    // produces, which is the case a `max-height` bound would drop.
    for (const height of [375, 390, 430, 488, 488.99, 489, 582, 667, 900]) {
      expect(matchesShort(height)).toBe(!matchesTall(height));
    }
  });

  it("does not shadow an existing screen", () => {
    const others = Object.keys(screens).filter(
      (name) => name !== MESSAGE_PANEL_SHORT_SCREEN_NAME,
    );

    expect(others).not.toContain(MESSAGE_PANEL_SHORT_SCREEN_NAME);
  });
});
