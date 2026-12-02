/**
 * The one place the app decides where "mobile" ends.
 *
 * CommonJS on purpose. `tailwind.config.js` has to `require` this, and Tailwind's
 * config is not run through the TypeScript pipeline - so the value cannot live in
 * a `.ts` file if the CSS and the JavaScript are to share a single definition
 * rather than two numbers that happen to match.
 *
 * Before this existed there were two thresholds: `useIsMobile` used 640 and
 * `Header` used 768, so every viewport between them rendered the desktop layout
 * and the mobile bottom navigation at the same time, leaving no usable header.
 *
 * 640 is the value the pages already used, so adopting it changes nothing except
 * the band that was broken. It is deliberately *not* one of the `sm`/`md`/`lg`
 * sizes: `tailwind.config.js` overrides Tailwind's defaults (`sm` is 576px here,
 * `md` is 834px), so 640 was never a Tailwind breakpoint in this project. It is
 * registered as its own screen instead.
 *
 * Caveat worth knowing when comparing against CSS: `window.innerWidth` counts the
 * scrollbar and a CSS media query does not, so the two can disagree by a scrollbar
 * width within a few pixels of the boundary. Kept as-is because that is the
 * existing behaviour and the alternative changes which side of the line some
 * viewports fall on.
 */
const MOBILE_BREAKPOINT_PX = 640;

/**
 * Tailwind screens are `min-width`, so the screen is named for the side of the
 * boundary it turns on: `desktop:flex` applies at `MOBILE_BREAKPOINT_PX` and up.
 * Naming it `mobile:` would read backwards - it would apply everywhere except
 * mobile.
 */
const DESKTOP_SCREEN_NAME = "desktop";

/**
 * The same boundary as a media query, for CSS that cannot reach the `desktop:`
 * screen - a styled-components template.
 *
 * `Header` held three hand-written `@media (max-width: 768px)` blocks after the
 * JavaScript was unified on 640, so viewports between the two got the desktop
 * header wearing mobile padding and a mobile logo. This exists so that a
 * template states the boundary by reading it rather than by restating a number.
 *
 * A `min-width` query, and that direction is deliberate rather than a style
 * preference. It matches `isMobileWidth`, which is strictly below the
 * breakpoint, and the `desktop:` screen, which turns on at it - so a template
 * declares its mobile values as the base and overrides them in here. Inverting
 * a `max-width` block instead would need `max-width: 639.98px`, because a CSS
 * range is inclusive at both ends and `max-width: 640px` would claim the
 * breakpoint itself for mobile, disagreeing with the JavaScript by exactly one
 * pixel - the fractional value is the tell that the query is fighting the
 * constant's semantics.
 */
const DESKTOP_MEDIA_QUERY = `(min-width: ${MOBILE_BREAKPOINT_PX}px)`;

/**
 * The second width boundary, 834px - an iPad 14 - and the one `tailwind.config.js`
 * has always registered as `md`.
 *
 * It is hoisted here, rather than left as a literal in that config, for the
 * reason this file exists at all: the profile page's role row now decides its
 * *arrangement* on this boundary, and that decision is split across two
 * languages. `UserSection` picks the row's direction with `md:` utilities,
 * while `Radio`'s type scale is a `styled-components` template that cannot
 * reach a Tailwind screen and needs the query as a string. Those are the two
 * halves of one switch: below it the row is a block and the buttons divide it
 * at 18px, at and above it the row is a content-sized flex row and the buttons
 * are 24px. A number typed separately into each half is the two-threshold
 * defect described above - `Header` at 768 against `useIsMobile` at 640 - with
 * a narrower band and a subtler symptom, because a viewport caught between
 * them gets a stacked row wearing the desktop type scale rather than an
 * obviously broken header.
 *
 * `md` keeps its existing name here. Renaming it to something semantic would
 * touch every call site that already uses the prefix, for no gain this ticket
 * needs; what it gains is a single definition.
 */
const MD_BREAKPOINT_PX = 834;

const MD_SCREEN_NAME = "md";

/**
 * The same boundary as a media query, for the `styled-components` template in
 * `Radio.tsx`.
 *
 * `min-width`, matching `DESKTOP_MEDIA_QUERY`'s direction and for the reason
 * given there: the narrower arrangement is the base and this overrides it, so
 * the boundary pixel belongs to the wider side and no fractional
 * `max-width: 833.98px` is needed to say so. 834 is therefore the first width
 * at which the desktop row appears, and `md:` utilities turn on at exactly the
 * same pixel.
 */
const MD_MEDIA_QUERY = `(min-width: ${MD_BREAKPOINT_PX}px)`;

/**
 * The name of the screen that means "wide enough for the desktop layout *and*
 * tall enough to lay it out", used by the onboarding wizard.
 *
 * `desktop:` is a `min-width` and nothing else, which is the defect this
 * exists to fix: a phone held in landscape is 667px wide, so it is above the
 * breakpoint and takes every desktop branch - into a viewport 375px tall.
 *
 * Deliberately a *second* screen rather than a height term added to
 * `MOBILE_BREAKPOINT_PX`. That constant is read by `useIsMobile`, by the
 * `desktop:` screen and by `DESKTOP_MEDIA_QUERY`, so giving it a height would
 * move every page across the line at once - a far larger change than the defect
 * justifies, and one that needs its own survey. This adds a variant the wizard
 * opts into and changes no existing one.
 */
const DESKTOP_TALL_SCREEN_NAME = "desktop-tall";

/**
 * The onboarding card's desktop height, in pixels - the `h-[500px]` that
 * `SetupContainer` declares.
 *
 * Restated here only so the threshold below can be *composed* from it rather
 * than from a number typed twice. `setupNavigationPlacement.test.tsx` asserts
 * the component really does request this height, so the two cannot drift apart
 * without a test failing.
 */
const WIZARD_CARD_HEIGHT_PX = 500;

/**
 * The vertical space the `Previous`/`Continue` strip occupies at the bottom of
 * the desktop arrangement: the strip itself, plus the 40px it is raised off the
 * bottom edge by.
 *
 * The offset is written as a number rather than as the utility that sets it,
 * deliberately. Tailwind v4 scans this file like any other, so naming a bare
 * utility in prose emits it as real CSS - the effect `tailwind.config.js`
 * describes at length.
 *
 * **132 of this is measured, not declared** - it is two buttons and a `gap-6`
 * at the desktop type scale, so it follows the font and the padding rather than
 * any constant. Measured in Chromium against the compiled stylesheet, on the
 * steps that draw both buttons; step 1 draws only `Continue` and is 56px, so
 * this is the worst case and therefore the right one to reserve.
 */
const WIZARD_NAV_STRIP_SPACE_PX = 132 + 40;

/**
 * The shortest viewport the onboarding wizard's *desktop* arrangement actually
 * fits in, in pixels.
 *
 * **Derived, not chosen**, and this is the arithmetic. On desktop the wizard
 * centres the card in the viewport and pins the navigation strip to the bottom,
 * out of flow, so the two are placed by rules that know nothing about each
 * other:
 *
 *   card bottom = (H + CARD) / 2
 *   strip top   = H - STRIP
 *
 * They clear each other only while `(H + CARD) / 2 <= H - STRIP`, which solves
 * to `H >= CARD + 2 * STRIP`. The doubling is the part worth reading twice: the
 * card is *centred*, so every pixel the strip takes at the bottom costs the card
 * two.
 *
 * Verified by measurement rather than trusted - in Chromium, against the
 * compiled stylesheet, reproducing the real ancestor chain. At 900px tall the
 * card and the strip clear each other by 28px; at 844px by exactly 0; at 800px
 * the strip covers the card's last 22px; and at 375px it covers 132px of a card
 * that is itself clipped 62px off the top of the screen and 63px off the
 * bottom.
 *
 * Because the strip's share is measured, this is a floor that has to be
 * rechecked if the strip's contents change, and that is what the composition
 * above is for: the pieces are named, so the recheck is arithmetic rather than
 * archaeology. The geometry itself is not assertable in jsdom and belongs in
 * the layout-fixture Playwright suite.
 */
const WIZARD_DESKTOP_MIN_HEIGHT_PX =
  WIZARD_CARD_HEIGHT_PX + 2 * WIZARD_NAV_STRIP_SPACE_PX;

/**
 * The same pair of conditions as a media query, which is what
 * `tailwind.config.js` registers as a screen.
 *
 * Both terms are `min-`, matching `DESKTOP_MEDIA_QUERY`'s direction and for the
 * same reason: the mobile-first arrangement is the base and this overrides it,
 * so no `max-width: 639.98px` fractional value is needed to avoid claiming the
 * boundary pixel for the wrong side.
 */
const DESKTOP_TALL_MEDIA_QUERY =
  `(min-width: ${MOBILE_BREAKPOINT_PX}px) and ` +
  `(min-height: ${WIZARD_DESKTOP_MIN_HEIGHT_PX}px)`;

/**
 * Split out from the hook so the boundary itself is testable without a DOM.
 * That was originally the only way to test it at all; the hook
 * has its own suite in `useIsMobile.test.tsx`, and this stays split because
 * `tailwind.config.js` has to `require` it and Tailwind's config is not run
 * through the TypeScript pipeline.
 *
 * Strictly below the breakpoint, matching `min-width` CSS semantics - at exactly
 * `MOBILE_BREAKPOINT_PX` the `desktop:` utilities apply, so this must be false.
 */
const isMobileWidth = (width) => width < MOBILE_BREAKPOINT_PX;

/**
 * The share of the viewport the header bar takes, as the percentage
 * `HeaderDiv` declares and as the fraction the arithmetic below needs.
 *
 * Hoisted out of `Header.tsx` because it needs the same figure three
 * times: the bar declares it, the logo's font cap is derived from it, and the
 * admin console's height gate is derived from its complement. It was one
 * number in one template before that, and nothing else could read it.
 *
 * **The percentage is the definition and the fraction is derived from it**,
 * rather than the reverse. `0.085 * 100` is `8.500000000000001` in IEEE 754,
 * so composing the CSS string from a fraction would emit a `height` no one
 * wrote; `8.5 / 100` is exactly `0.085`.
 *
 * Worth knowing before reusing these: **the bar is 8.5% of its containing
 * block, which is only the viewport on the pages that give it one.** On `/`,
 * `/profile` and `/admin` the bar's parent is `100dvh`, so 8.5% is 8.5% of the
 * viewport and the content row beside it is the remainder - a remainder that
 * is now `CONTENT_ROW_HEIGHT` rather than a second percentage,
 * because the bar has a pixel floor under it below 517.65px of height. On
 * `/sign-in` the bar sits inside a `w-fit` card in an auto-height flex column
 * (`sign-in.tsx:68`), so the percentage has no definite height to resolve
 * against and falls back to `auto` - measured in Chromium at 667x375, where
 * the bar computes to 111px and takes its height *from* its logo rather than
 * giving one to it. Anything derived from these constants therefore describes
 * the in-page bar and not the sign-in card.
 */
const HEADER_BAR_VIEWPORT_PERCENT = 8.5;

const HEADER_BAR_VIEWPORT_FRACTION = HEADER_BAR_VIEWPORT_PERCENT / 100;

/** The bar's own `height`, which is what `HeaderDiv` declares. */
const HEADER_BAR_HEIGHT = `${HEADER_BAR_VIEWPORT_PERCENT}%`;

/**
 * The shortest the header bar is allowed to be, in pixels - the floor that is
 * the reason every other constant in this section grew a `max()`.
 *
 * 44px is what Apple's HIG and WCAG 2.5.5 ask of a touch control, and it is the
 * figure the rest of the mobile UI was brought up to elsewhere. **The bar
 * needs it because its children cannot have it otherwise.** Every control in
 * the bar is a child of it, so the bar's height is a ceiling on all of them:
 * at 667x375 - a landscape phone, which `useIsMobile` treats as desktop
 * because the breakpoint is width-only - 8.5% is 31.875px, and capping the
 * tabs and the trigger to *fit* that could not make any of them exceed it.
 *
 * **The band this binds in is the whole reason it is safe.** The floor wins
 * only while `8.5% × H < 44`, which is below `44 / 0.085` = **517.65px** of
 * viewport height. Every phone in landscape is inside that band - 375, 390 and
 * 430 for the three iPhones `breakpoints.test.ts` names - and every desktop
 * viewport worth serving is above it, including the ~650px a 1366x768 laptop
 * leaves. So desktop renders the percentage it has always rendered, and that is
 * a property of the arithmetic rather than something the screenshots happened
 * to show.
 */
const HEADER_BAR_MIN_HEIGHT_PX = 44;

/**
 * The floor as a CSS length, which is what `HeaderDiv` declares as its
 * `min-height`.
 *
 * **`min-height` rather than `max()` folded into the `height`, and the two are
 * equivalent here - which is worth stating plainly, because the obvious reason
 * to prefer this spelling turns out to be wrong.** The worry was `/sign-in`:
 * the bar sits in an auto-height flex column there, so its 8.5% has no
 * definite containing block, and a `max()` cannot contain `auto`. The
 * expectation was that the percentage would resolve against zero and collapse
 * the whole expression to this floor, cutting that bar from 111px to 44px.
 *
 * **Measured in Chromium, that is not what happens.** Given an *empty* child
 * of an auto-height parent - no content to take a height from, so the answer is
 * the declaration and nothing else - `height: 8.5%`, `height: max(8.5%, 44px)`
 * and `height: calc(100% - 10px)` all compute to `0px`, while `height: 44px`
 * computes to 44. So Chromium treats a math function whose percentage cannot
 * be resolved as `auto` for the whole function, rather than substituting zero
 * into it. Reproducing `/sign-in`'s real chain confirms it end to end: the bar
 * is 111px with its logo's box ending exactly on its bottom edge, and it is
 * 111px unchanged under this `min-height` *and* under the `max()` spelling.
 *
 * This spelling is kept anyway, for two smaller reasons that do not pretend to
 * be the first one. It leaves `height` a plain percentage, so the `auto`
 * fallback on `/sign-in` is the ordinary well-known percentage rule rather than
 * the subtler one above; and a floor that is declared as a floor cannot be
 * misread as the bar's height. **Do not reintroduce the claim that `max()`
 * breaks `/sign-in` - it was checked and it does not.**
 *
 * On the three pages that give the bar a definite height the pair composes to
 * exactly `HEADER_BAR_RESOLVED_HEIGHT`, which is what `CONTENT_ROW_HEIGHT`
 * subtracts.
 */
const HEADER_BAR_MIN_HEIGHT = `${HEADER_BAR_MIN_HEIGHT_PX}px`;

/**
 * The bar's rendered height on a page that gives it a definite one, as a CSS
 * length: the percentage and the floor composed into one expression.
 *
 * This is what `HeaderDiv`'s `height` and `min-height` amount to together, and
 * naming it is what lets the content row below subtract the bar rather than
 * subtract a second guess at it.
 */
const HEADER_BAR_RESOLVED_HEIGHT = `max(${HEADER_BAR_VIEWPORT_PERCENT}%, ${HEADER_BAR_MIN_HEIGHT})`;

/**
 * The share of the viewport left for a page's content row.
 *
 * **This is no longer the row's height and is kept because it is still the
 * row's *share above the floor's band*.** Until the floor was added the bar
 * and the row were two fractions summing to 1, and 91.5% was what the three
 * desktop rows declared. Now the bar has a pixel floor, so the row is the
 * bar's complement as a length (`CONTENT_ROW_HEIGHT`) and this fraction
 * describes it only where the percentage wins - at or above
 * `HEADER_BAR_MIN_HEIGHT_PX / 0.085`, which is 517.65px of viewport height.
 *
 * That is not a technicality for the two thresholds derived from it below:
 * `shortestViewportForContentRow` exists because one of them sits inside the
 * band and one above it, and using this fraction for both would put the inner
 * one two pixels early.
 */
const CONTENT_ROW_VIEWPORT_FRACTION = 1 - HEADER_BAR_VIEWPORT_FRACTION;

/**
 * A page's desktop content row: the viewport, less however tall the bar
 * actually turned out.
 *
 * Reaches the four call sites as the `h-content-row` token registered in
 * `tailwind.config.js` - `index.tsx`, `admin.tsx`, `profile/index.tsx` and
 * `AdminMobileNotice.tsx`, which each spelled `91.5%` before this was
 * introduced. A token rather than an arbitrary value for the reason the
 * `spacing` block in that file gives at length: the value is composed here in
 * JavaScript, and Tailwind emits
 * a bracketed utility only if the finished class name appears literally in the
 * source, so four call sites would mean four hand-copied nested expressions
 * with nothing checking them against this one.
 *
 * **`100%` and not `100dvh`.** The row's containing block is the same element
 * as the bar's - `#__next` is `100dvh` and the wrapper between is `h-full` -
 * so `100%` is the same quantity the bar's percentage resolves against. Writing
 * `dvh` here would be correct by accident on those three pages and wrong for
 * any future caller nested anywhere else, and it is the subtraction that has to
 * match the bar, not the unit.
 */
const CONTENT_ROW_HEIGHT = `calc(100% - ${HEADER_BAR_RESOLVED_HEIGHT})`;

/**
 * The shortest viewport whose content row still has `neededPx` of height in it.
 *
 * **Two cases, because the bar's height is a `max()` and the row is what is
 * left of the viewport after it.** The row is `H - max(0.085 × H, 44)`, so:
 *
 *  - inside the floor's band the bar is a constant 44px and the row is
 *    `H - 44`, giving `H = neededPx + 44`;
 *  - above the band the bar is a fraction and the row is `0.915 × H`, giving
 *    `H = neededPx / 0.915`.
 *
 * Which case applies depends on the answer, so the candidate is tested rather
 * than assumed: if `neededPx + 44` is itself inside the band, the floor is what
 * that viewport's bar is made of and the first case is the real one.
 *
 * **Both callers below need this and they land in different cases**, which is
 * the whole reason it is a function. `MESSAGE_PANEL_MIN_HEIGHT_PX` is 491 and
 * inside the band; `ADMIN_CONSOLE_MIN_HEIGHT_PX` is 582 and above it, so the
 * floor does not reach it and its figure is unchanged by that addition. A single
 * `ceil(needed / 0.915)` for both - which is what this replaced - would have
 * left the message panel gating its compact chrome two pixels before the space
 * it is measuring actually runs out.
 */
const shortestViewportForContentRow = (neededPx) => {
  const flooredCandidate = neededPx + HEADER_BAR_MIN_HEIGHT_PX;

  return flooredCandidate * HEADER_BAR_VIEWPORT_FRACTION <=
    HEADER_BAR_MIN_HEIGHT_PX
    ? Math.ceil(flooredCandidate)
    : Math.ceil(neededPx / CONTENT_ROW_VIEWPORT_FRACTION);
};

/**
 * The vertical space Chromium reserves for one line of the logo's font, per
 * `1em`.
 *
 * **Measured, not declared**, and the distinction is the same one
 * `WIZARD_NAV_STRIP_SPACE_PX` makes. Read out of
 * `TextMetrics.fontBoundingBoxAscent + fontBoundingBoxDescent` for
 * `700 100px Lato, sans-serif` in Chromium, which came to 115 - and confirmed
 * against the rendered element, whose text box a `Range` measured at 55px for
 * a 48px font. Both the Lato the app loads and the sans-serif it falls back to
 * give 115, so the figure does not depend on whether the webfont has arrived.
 *
 * This is the *font* box and not the glyph ink, which is smaller: the actual
 * inked height of "CarpoolNU" is about 0.94em. Reserving the font box is the
 * conservative choice and the right one, because it is what the browser
 * actually lays out and therefore what decides whether a line overflows its
 * container.
 */
const LOGO_FONT_BOX_RATIO = 1.15;

/**
 * The largest font size the header logo can take and still have its line fit
 * inside the bar.
 *
 * **This is a fix, and the shape of the defect it addresses is worth
 * stating.** The bar's height is a *percentage* and the logo's was a fixed
 * `111px`, so the two were unrelated: the logo fit only above
 * `111 * 1.15 / 0.085` of viewport height, which is past 1500px and therefore
 * never. Measured at 667x375 the bar is 31.88px around a 111px logo, whose box
 * is clipped 39.56px off the top of the screen and paints the other 39.56px
 * over the content row; at 1440x900 - an ordinary desktop window, not a short
 * one - the bar is 76.5px and the same 111px box still overhangs by 17.25px
 * each way. The visible clipping is landscape-only, but the overflow is not.
 *
 * `100dvh` reconstructs the bar's own basis rather than reading it, and that
 * is a real limitation: a CSS length cannot ask its parent how tall it turned
 * out. It is composed from the same fraction the bar declares, so the two
 * cannot drift; `Header.console.test.tsx`'s sibling
 * `headerLogoFontCap.test.ts` pins the composition. Container query units
 * (`cqh`, against `container-type: size` on the bar) would read the real
 * height and were deliberately not used: sizing containment on the header of
 * every authenticated page is a larger behavioural change than this defect
 * justifies.
 *
 * Used inside `min()` against the design size, so it binds only where the
 * design size does not fit. At 900px tall it computes to 66.5px and 48px wins,
 * which is why desktop is untouched; 48px stops fitting below about 649px of
 * viewport height, and from there down the logo tracks the bar.
 *
 * **Deliberately left on the bare percentage, while
 * `HEADER_BAR_CONTROL_HEIGHT_EXPRESSION` below took the 44px floor.** The two
 * look like they should move together and should not. This one caps a *font* so
 * its line box fits the bar, and a floor makes the bar taller - so the cap is
 * now conservative rather than exact, which is safe in the only direction that
 * matters: the line box is `font × 1.15`, which this holds at or below
 * `0.085 × H`, and the bar is `max(0.085 × H, 44)`, which is never smaller. The
 * logo cannot overflow at any viewport.
 *
 * Flooring it too would raise the landscape logo's type from 27.7px to the full
 * 32px design size, and that is a visible change to the brand mark bought for
 * no accessibility gain: `Logo` declares `height: 100%`, so its *box* - which
 * is the tap target - already follows the bar to 44px regardless of what the
 * text inside it measures. Left alone on purpose, not overlooked.
 */
const HEADER_LOGO_MAX_FONT_SIZE = `calc(100dvh * ${HEADER_BAR_VIEWPORT_FRACTION} / ${LOGO_FONT_BOX_RATIO})`;

/**
 * The bar's own height, as an expression a *child* can be sized against.
 *
 * **Deliberately not wrapped in `calc()`.** The two constants below need it in
 * different positions - one inside a `min()`, one inside a larger `calc()` -
 * and a bare expression composes into both. Wrapping it here would nest a
 * `calc()` inside a `calc()`, which is valid CSS and reads like an accident.
 *
 * This is now a `max()` rather than a bare product, which changes nothing
 * about that rule and does remove one `calc()` at the call site below:
 * a complete math function needs no `calc()` wrapper to sit inside a `min()`,
 * only to have arithmetic done *to* it. The nav padding still wraps it,
 * because it subtracts and divides; the avatar no longer does.
 *
 * It carries `HEADER_LOGO_MAX_FONT_SIZE`'s limitation exactly, and for exactly
 * the same reason: **`100dvh` reconstructs the bar's basis rather than reading
 * it,** because a CSS length cannot ask its parent how tall it turned out. So
 * everything derived from this is true on the pages where the bar's containing
 * block is the viewport - `/`, `/profile` and `/admin` - and is not a
 * statement about `/sign-in`, where the bar has no definite height at all.
 * That page renders neither of the controls below, which is what keeps the
 * distinction academic here; `Header.test.tsx` pins that.
 *
 * **The floor has to be repeated here, and that is the least obvious line in
 * that fix.** The bar's height was filed as fixable on its own on the
 * grounds that the bar's children are "capped against the bar rather than
 * against a constant, so they would follow it up automatically". That is true
 * of `Logo`, which declares `height: 100%` and is therefore the bar. It is
 * false of everything derived from *this*, for the reason the paragraph above
 * gives: the reconstruction is what a child gets instead of reading its parent,
 * so raising the bar alone would have left the trigger at `min(56px, 31.875px)`
 * and each tab at its 1.94px of padding inside a bar that had grown to 44px -
 * reinstating the mismatch a prior fix closed, with the slack now *inside* the
 * bar instead of hanging out of it. The floor appears twice because the
 * relationship is a reconstruction and not a reference; `breakpoints.test.ts`
 * asserts the two stay equal.
 */
const HEADER_BAR_CONTROL_HEIGHT_EXPRESSION = `max(100dvh * ${HEADER_BAR_VIEWPORT_FRACTION}, ${HEADER_BAR_MIN_HEIGHT})`;

/**
 * The avatar trigger's design size - the 56px `h-14 w-14` that
 * `DropDownMenu`'s `Menu.Button` declared.
 */
const HEADER_AVATAR_DESIGN_SIZE_PX = 56;

/**
 * The largest square the profile trigger can be and still sit inside the bar.
 *
 * **This is the fix for the avatar, and it takes the logo cap's shape with
 * one difference worth stating.** The logo needed a *font* capped; this needs a
 * box, because the trigger is a circle wrapping a raster and both of its axes
 * have to move together or it stops being round. So the cap is applied to
 * `height` and `width` from one token, and the image inside takes `h-full
 * w-full` rather than a second copy of the 56.
 *
 * Measured at 667x375 the bar is 31.875px and the trigger was 56px, centred -
 * so its top 12.06px was above the screen and its bottom 12.06px hung into the
 * content row. That lower band was *clickable*, which is the part that made
 * this a defect rather than a cosmetic overlap: `DropDownMenu`'s wrapper
 * carries a `z-index` and is a flex item, and per the Flexbox spec a flex
 * item's `z-index` creates a stacking context even at `position: static`, so
 * the trigger hit-tested above the content row beneath it. A tap aimed at the
 * top of the page opened the profile menu.
 *
 * **Capped and not replaced**, like the logo: `min()` picks 56px wherever it
 * fits, so an ordinary desktop window renders exactly what it rendered before
 * - measured identical at 1440x900 - and only a bar too short to hold the
 * circle scales it down. 56px stops fitting below 659px of viewport height,
 * which is where the overflow began.
 */
const HEADER_AVATAR_TRIGGER_SIZE = `min(${HEADER_AVATAR_DESIGN_SIZE_PX}px, ${HEADER_BAR_CONTROL_HEIGHT_EXPRESSION})`;

/**
 * The line box one desktop navigation tab's label occupies, in pixels.
 *
 * **Measured, not declared, and it does not follow the font size.** The tabs
 * are `text-xl`, which in Tailwind v4 is `font-size: 1.25rem` with
 * `line-height: 1.75rem` - an *absolute* 28px rather than a ratio. Confirmed
 * as the button's own `contentHeight` in Chromium against the compiled
 * stylesheet.
 *
 * The absoluteness is the reason the cap below is applied to the padding and
 * not to the font, and it is the one thing to check before reusing any of
 * this: shrinking `font-size` alone would leave the 28px line box exactly
 * where it was, so it would buy nothing.
 */
const HEADER_NAV_BUTTON_LINE_BOX_PX = 28;

/**
 * The vertical padding one desktop navigation tab asks for - the 16px half of
 * the `p-4` those buttons declared.
 */
const HEADER_NAV_BUTTON_PADDING_PX = 16;

/**
 * The vertical padding a desktop navigation tab can actually afford inside the
 * bar.
 *
 * **This is the fix for the tabs, and the defect it closes is worse
 * than the avatar's.** `rounded-xl p-4 text-xl` is 16 + 28 + 16 = 60px, so at
 * 667x375 each tab was 60px in a 31.875px bar, centred, with 14.06px above the
 * screen and 14.06px below the bar. Unlike the trigger, the tab group's
 * wrapper has no `z-index` and therefore no stacking context, so the
 * positioned content row painted *and hit-tested* above that lower band: the
 * button looked 45.94px tall and 31.875px of it responded. Measured by
 * sweeping `elementFromPoint` down the button's centre line - it answered the
 * button from y 0 to y 31.25 and the content row's background from there on.
 * A tap on the visible bottom third of `Explore` reached whatever the page had
 * put at the top of its content row.
 *
 * **The padding absorbs it and the label does not move**, which is the whole
 * choice here. The label's line box is 28px and the bar at a landscape phone
 * is 31.875px, so the line still fits - it is only the 32px of padding around
 * it that does not. Solving `2p + 28 <= 0.085 * H` for the padding gives the
 * expression below, and `min()` against the design value means the cap binds
 * only where the design value does not fit: at 900px tall it computes to
 * 24.25px and 16px wins, which is why desktop is untouched, and 16px stops
 * fitting below 706px of viewport height. At 375px tall it is 1.94px and the
 * tab measures exactly the bar's 31.875.
 *
 * **The `max(0px, ...)` is load-bearing rather than defensive.** Below about
 * 330px of viewport height the bar is shorter than the 28px line box itself,
 * the inner term goes negative, and a negative `padding` is not merely ignored
 * - it makes the declaration invalid, so the whole thing would fall back to
 * the stylesheet's previous value and the 16px would return at the one
 * viewport least able to hold it. Clamped at zero the tab is 28px against a
 * 27.2px bar on a 568x320 phone, an overhang of 0.8px. That is recorded rather
 * than fixed: closing it needs `line-height` capped as well, which changes
 * where the label sits at every viewport, and 0.8px does not justify it.
 */
const HEADER_NAV_BUTTON_VERTICAL_PADDING = `max(0px, min(${HEADER_NAV_BUTTON_PADDING_PX}px, calc((${HEADER_BAR_CONTROL_HEIGHT_EXPRESSION} - ${HEADER_NAV_BUTTON_LINE_BOX_PX}px) / 2)))`;

/**
 * The shortest chart the admin console draws, in pixels - the `h-[500px]` on
 * `BarChartDaysFrequency`. The other two chart blocks are `min-h-[600px]`.
 *
 * **This said "declares" until a later fix, and the distinction was a real one
 * rather than a pedantic one.** This is the only one of the three written as a
 * fixed `h-` rather than a `min-h-` floor, and all three are flex items of
 * `AdminData`'s `flex-col` - which always overflows, because its children sum
 * to more than the row at every viewport. `flex-shrink` defaults to 1 and
 * `min-height: auto` does not stop it, so the chart was shrunk to whatever was
 * left: measured at 151.5px at 1440x900 and 24px at 667x582, against a class
 * string that said 500. The `min-h-[600px]` pair resisted, because a minimum
 * is a floor a shrink cannot cross.
 *
 * The gate was derived from the 500 anyway, on the grounds that a gate
 * is a judgement about the layout as designed and one derived from a defect
 * would have to move when the defect was fixed. `shrink-0` was then added
 * to that chart, so the figure below is now measured at both
 * viewports rather than merely intended - the derivation did not move, the
 * page came to meet it.
 */
const ADMIN_SHORTEST_CHART_HEIGHT_PX = 500;

/**
 * The vertical space `AdminData`'s `py-4` takes out of the content row: 16px
 * at each end.
 *
 * Named for the space rather than for the utility. It was
 * `ADMIN_DATA_VERTICAL_MARGIN_PX` until a later fix changed which box the 16px
 * is charged to, and a constant that has to be renamed whenever that changes
 * is naming the wrong thing.
 *
 * The only part of the console's chrome that a scroll cannot reach past.
 * Everything else inside the scroll port - the Download button, the quick
 * stats, the gaps - can be scrolled off, so none of it belongs in a floor.
 *
 * **It was `my-4` when this constant was first written, and the name is the
 * whole story of what changed since.** A margin on a `h-full` box inside an
 * `overflow-hidden` parent does not take space out of the row at all - it
 * pushes a full-height port past the row's bottom edge, putting the port's
 * last 16px outside the clip at any scroll position. As padding the 32px is
 * charged to the port's own border box, which is both what this constant
 * always claimed and what the arithmetic below needs: the usable content
 * height at the gate measures 501 against the 500 it solves for.
 */
const ADMIN_DATA_VERTICAL_SPACE_PX = 32;

/**
 * The shortest viewport the admin console is served into, in pixels. Below
 * this, `/admin` renders `AdminMobileNotice` instead.
 *
 * **Derived, and the derivation is a claim about what makes the console
 * unusable rather than merely cramped.** The console scrolls, so no height
 * makes a chart unreachable. What a height does decide is whether any chart
 * can be seen *whole*: the scroll port is the content row less the margin
 * above, and a chart taller than that can never be fully on screen at any
 * scroll position. So the floor is the shortest chart plus that margin, over
 * the row's share of the viewport - below it, not one of the four charts in
 * the console is ever fully visible.
 *
 *   0.915 * H - 32 >= 500   solves to   H >= 581.4
 *
 * **Deliberately not derived from the tallest chart.** `min-h-[600px]` would
 * put the floor at 691px, and the notice is a removal of a capability rather
 * than a cosmetic downgrade - so the cost of setting it too high is that a
 * manager on a 1366x768 laptop, whose browser viewport is around 650px, loses
 * a console that works for them today by scrolling. That is a worse outcome
 * than the cropping this ticket is about.
 *
 * 582 clears both bounds with room: the tallest phone in landscape is 430px
 * (a 932x430 iPhone), and the shortest desktop viewport worth serving is that
 * ~650px laptop. It is not a device figure, it is the layout's - but it was
 * checked against both before being accepted, because a threshold that is
 * derived and also wrong is still wrong.
 *
 * Opt-in at one call site, which is `admin.tsx`. `MOBILE_BREAKPOINT_PX` is
 * untouched: giving that constant a height term would move all twelve of its
 * survey sites across the line at once, and this follows the same opt-in
 * pattern used elsewhere instead.
 *
 * **Re-derived through `shortestViewportForContentRow` once the floor was
 * added, and the figure did not move.** The acceptance criteria for that
 * change asked for this constant to be re-derived rather than "left reading a
 * fraction that no longer describes the row", which was the right
 * instruction aimed at the wrong
 * threshold. 582 is *above* the 517.65px band the bar's floor binds in, so at
 * that height the bar is still 8.5% and the row is still 0.915 - the division
 * this used to do by hand is what the helper returns anyway. Going through the
 * helper is what makes that a checked property instead of a coincidence: if
 * either chart term ever shrinks enough to pull this gate under 517.65px, the
 * helper switches cases on its own. `MESSAGE_PANEL_MIN_HEIGHT_PX` is the
 * threshold that was actually inside the band, and it moved.
 */
const ADMIN_CONSOLE_MIN_HEIGHT_PX = shortestViewportForContentRow(
  ADMIN_SHORTEST_CHART_HEIGHT_PX + ADMIN_DATA_VERTICAL_SPACE_PX,
);

/**
 * The name of the screen that means "wide enough for the desktop message panel
 * *and* tall enough to lay its full-size chrome out".
 *
 * A third screen rather than a height term on `MOBILE_BREAKPOINT_PX`, for the
 * reason `DESKTOP_TALL_SCREEN_NAME` gives: that constant is read by
 * `useIsMobile`, by the `desktop:` screen and by
 * `DESKTOP_MEDIA_QUERY`, so giving it a height would move every page at once.
 * And not `desktop-tall` either - 844px is the onboarding card's figure and
 * means nothing here, so reusing it would hand the compact chrome to a 1366x768
 * laptop as well.
 */
const MESSAGE_PANEL_TALL_SCREEN_NAME = "message-panel-tall";

/**
 * The desktop conversation header's height, in pixels - `p-8` around an
 * `h-20 w-20` avatar, plus its `border-b`.
 *
 * **Measured, not declared**, like `WIZARD_NAV_STRIP_SPACE_PX`: 64 of padding
 * and an 80px avatar predict 144, and Chromium reports 145. The extra pixel is
 * the border, and it is the kind of term that is easier to measure than to
 * remember to add.
 */
const MESSAGE_PANEL_HEADER_PX = 145;

/**
 * The `Message`/`Map` tab strip's height - `py-3` around one line of `text-lg`,
 * plus its own `border-b`. Measured at 53.
 */
const MESSAGE_PANEL_TAB_STRIP_PX = 53;

/**
 * The send bar's height with its composer on one line, in pixels.
 *
 * **Measured at a wide panel, and that qualifier is load-bearing.** The bar is
 * 24px of padding either side of a row whose height is the send button's 46px
 * plus 2px of border - 97 in total - but only while the composer fits that row.
 * The composer is `flex-1`, so its width is the panel's, and a composer
 * narrower than 160.77px wraps the `.placeholder:empty:before` hint in
 * `globals.css` onto a second line: at 667x489, where the row's 40px side
 * margins leave it 78px, the hint takes three lines and the bar measures 131.5.
 *
 * That band is the only place the figure is still width-dependent. Below the
 * threshold the compact chrome drops both the margins and 12px of the padding,
 * which leaves the composer 174px at the same 267px panel - one
 * line of hint, and a 73px bar.
 *
 * So this figure describes the panel the full-size chrome was designed for,
 * which is the panel a viewport above the threshold below has - and it is the
 * only chrome that threshold is about. (Named as a length rather than as the
 * utility that sets it, here and in the paragraph above: Tailwind v4 scans this
 * file, so writing either class out would emit it as real CSS with nothing
 * using it - the effect `tailwind.config.js` describes at length, and one a
 * selector-set diff caught here.)
 */
const MESSAGE_PANEL_SEND_BAR_PX = 97;

/**
 * The conversation list's own `p-4`, top and bottom.
 *
 * Declared rather than measured, and it is the whole of the box at a landscape
 * phone today: `message-content` measures 32px tall with `contentHeight` 0.
 */
const MESSAGE_CONTENT_PADDING_PX = 32;

/**
 * The vertical space one message needs to be seen whole, in pixels - the date
 * separator every group carries, plus one message block.
 *
 * **Measured in Chromium at 1440x900**, because none of it is declared
 * anywhere: the separator is `text-md my-2` (24 + 16 of margin = 40), and a
 * block is a `text-xs` timestamp with `mb-1` (20) plus a one-line bubble at
 * `px-4 py-2` (44) plus the block's own `mb-4` (16). 120 together.
 *
 * Width-dependent, like the send bar above, and for a sharper reason: the
 * bubble is capped at half the width of the conversation column, so a narrow
 * panel wraps it rather than widening it. The same 26-character message
 * measures 44px tall at a 1040px panel and **112px** at a 267px one. 120 is
 * therefore the wide-panel figure, which is the right one for a threshold that
 * decides whether the *full-size* chrome still fits.
 */
const MESSAGE_PANEL_DATED_MESSAGE_PX = 120;

/**
 * The shortest viewport the desktop message panel's full-size chrome is served
 * into, in pixels. Below this, the panel takes the compact chrome instead.
 *
 * **Derived, and the derivation is a claim about being able to read a message
 * rather than about the layout looking tidy.** The panel fills the content row,
 * and its header and tab strip come off the top before the conversation and the
 * send bar divide what is left:
 *
 *   ROW(H) - HEADER - TABS - SEND_BAR >= PADDING + DATED_MESSAGE
 *
 * **`ROW(H)` and no longer `0.915 * H`, which is what moved this figure from
 * 489 to 491 when the floor was added.** This is the threshold that fix's
 * acceptance criteria missed - they named `ADMIN_CONSOLE_MIN_HEIGHT_PX`, which
 * sits above the band the bar's new floor binds in and therefore did not move
 * at all.
 * This one sits *inside* it: a 491px viewport gets a 44px bar rather than a
 * 41.7px one, so the row is `H - 44` and not `0.915 × H`, and it needs two more
 * pixels of viewport to leave the same 447 in the row. Derived through
 * `shortestViewportForContentRow`, which picks that case on its own.
 *
 * Left at 489 the gate would have been two pixels optimistic - claiming the
 * full-size chrome fits at 489 and 490, where after the floor it no longer
 * does. That is the small end of a real class of bug: the compact chrome exists
 * because the newest message cannot otherwise be seen whole, and a gate that
 * fires late is a gate that does not fire in the band it was written for.
 *
 * Below it the newest message cannot be seen whole at any scroll position;
 * below about 395 - the figure a prior defect was measured at - the
 * conversation has no content height at all and the send bar leaves the
 * screen, which was the defect filed against.
 *
 * Verified at the threshold and at the width it was derived for: at 1440x489
 * the conversation measured exactly 120px of content height against a dated
 * message of exactly 120, so the inequality was tight rather than
 * approximately right. That measurement predates the floor and its viewport is
 * now two pixels short of the gate; the arithmetic it confirmed is the term
 * structure above, which the floor changes only in `ROW(H)`. One pixel below
 * the gate, wherever the gate is, the compact chrome takes over.
 *
 * **Two of the five terms are width-dependent** (see `MESSAGE_PANEL_SEND_BAR_PX`
 * and `MESSAGE_PANEL_DATED_MESSAGE_PX`), so this is the threshold for a panel
 * wide enough to hold a one-line composer and an unwrapped bubble, and a
 * narrow desktop window crosses the same line higher. Measured at 667x489,
 * where the send bar is 131.5 rather than 97 because the row's side margins
 * are restored alongside it: the conversation gets 86px, not the 120 the
 * inequality
 * promises. Nothing overflows and the send bar stays on screen, so that band
 * is cramped rather than broken - and the alternative, stacking each term's
 * worst case, walks the threshold up past a real laptop, which costs a desktop
 * user their layout to buy a landscape phone nothing it can measure.
 *
 * Checked against both bounds before being accepted, because a derived figure
 * can still be the wrong one:
 *
 *  - every phone in landscape is below it - 375, 390 and 430 for the three
 *    iPhones `breakpoints.test.ts` names - so all of them get the compact
 *    chrome, which is the band the defect was measured in;
 *  - every desktop viewport worth serving is above it, including the ~650px a
 *    1366x768 laptop leaves and the ~695px an iPad in landscape leaves. So the
 *    full-size chrome is what desktop keeps rendering.
 *
 * Opt-in at its own call sites, which are `MessageHeader`, `SendBar` and
 * `MessageContent`; this follows the same opt-in pattern used elsewhere.
 */
const MESSAGE_PANEL_MIN_HEIGHT_PX = shortestViewportForContentRow(
  MESSAGE_PANEL_HEADER_PX +
    MESSAGE_PANEL_TAB_STRIP_PX +
    MESSAGE_PANEL_SEND_BAR_PX +
    MESSAGE_CONTENT_PADDING_PX +
    MESSAGE_PANEL_DATED_MESSAGE_PX,
);

/**
 * The same pair of conditions as a media query, which is what
 * `tailwind.config.js` registers as a screen.
 *
 * Both terms `min-`, matching the other two queries in this file. That
 * direction is what keeps the compact chrome out of the mobile tree: the
 * conversation's insets are declared compact as the base and restored inside
 * here, and the base is also what a phone in portrait gets - so `SendBar` and
 * `MessageContent`, which are one tree on both platforms, can only be reached
 * by this screen where they are already above the width breakpoint.
 */
const MESSAGE_PANEL_TALL_MEDIA_QUERY =
  `(min-width: ${MOBILE_BREAKPOINT_PX}px) and ` +
  `(min-height: ${MESSAGE_PANEL_MIN_HEIGHT_PX}px)`;

/**
 * The name of the screen that means "wide enough for the desktop message panel
 * but too *short* for its full-size chrome" - the complement of
 * `message-panel-tall` inside the same width band.
 *
 * **The first `max-`-shaped screen in this repository, and a deliberate
 * precedent rather than a convenience.** Every other screen here is
 * mobile-first: a compact base, restored inside a `min-` query. That direction
 * works whenever the compact value can also be the base, which is what
 * `MESSAGE_PANEL_TALL_MEDIA_QUERY` describes above - and it is exactly what
 * `SendBar`'s vertical padding cannot do. The padding is declared
 * unconditionally on a tree shared with the mobile branch, so reducing the base
 * to reach a landscape phone would reduce it on a phone in portrait too, where
 * the vertical budget is not tight and where most of the traffic is. A screen
 * that can say "short" is the only way to reach one without the other.
 *
 * So the two screens are not alternatives: `message-panel-tall` restores what a
 * compact base gave away, and this one takes away what an unconditional base
 * insists on. Reach for this one only when the value cannot move to the base,
 * because it is the direction that does not compose.
 */
const MESSAGE_PANEL_SHORT_SCREEN_NAME = "message-panel-short";

/**
 * The same band as a media query: at or above the width breakpoint, below the
 * height the full-size chrome needs.
 *
 * **`not (min-height:)` rather than `max-height:`, and the boundary is the
 * whole reason.** A `max-height: 488px` term leaves every viewport taller than
 * 488 and shorter than 489 matching *neither* screen, and fractional viewport
 * heights are routine rather than hypothetical - a browser zoom or a fractional
 * device pixel ratio produces them. The usual answer is a fractional bound,
 * `max-height: 488.98px`, which narrows the gap without closing it (488.99
 * still matches neither) and writes a magic number next to the constant it was
 * derived from. Negating the tall screen's own term closes it exactly: every
 * viewport is on one side or the other by construction, and the two screens
 * cannot drift apart because there is one figure between them rather than two.
 *
 * Valid Media Queries Level 4, and inside Tailwind v4's browser baseline -
 * Safari 16.4+, Chrome 111+ and Firefox 128+ all support `not` in a media
 * condition. **Measured rather than assumed**, because a media query a browser
 * fails to parse is dropped silently and would present as the padding simply
 * not changing: it was confirmed in Chromium that the query survives
 * `matchMedia` verbatim rather than collapsing to `not all`, that it matches at
 * 667x375 while the tall screen does not, and that the layout it gates really
 * does change at 488 and not at 489.
 *
 * The width term stays `min-`, and that is what keeps this screen out of the
 * mobile tree: a phone in portrait is 375px wide, so it cannot match this
 * screen however short it is.
 */
const MESSAGE_PANEL_SHORT_MEDIA_QUERY =
  `(min-width: ${MOBILE_BREAKPOINT_PX}px) and ` +
  `(not (min-height: ${MESSAGE_PANEL_MIN_HEIGHT_PX}px))`;

/**
 * The height of the mobile bottom navigation, in pixels.
 *
 * **Declared, not measured.** `MobileNav` used to set no height at all, so its
 * height was whatever its children summed to - about 59px, from 8px of padding
 * either side of a 24px icon and a 12px label, plus a 4px active underline and
 * a 1px top border. Three files then guessed at that number independently and
 * none of them agreed with it or with each other: the explore sheet sat 48px
 * from the bottom, the profile content 64px, and floating buttons 64px.
 *
 * 60 is the nearest round number to what the nav already rendered at, so
 * adopting it changes the layout by about a pixel. The point is not the value
 * but that `MobileNav` now takes its height *from here*, which makes the
 * declared number true by construction rather than by arithmetic that has to be
 * redone whenever a child's padding changes.
 *
 * Same reasoning as `MOBILE_BREAKPOINT_PX` above, and the same reason this file
 * is CommonJS: `tailwind.config.js` has to `require` it.
 */
const MOBILE_NAV_HEIGHT_PX = 60;

/**
 * How much room the mobile navigation actually occupies - its height plus
 * whatever the device reserves for a home indicator.
 *
 * This is the value a caller wants nine times out of ten. Anything positioned
 * against the bottom of a mobile viewport has to clear the inset as well as the
 * bar, and before this existed nothing in the repository referenced
 * `env(safe-area-inset-*)` at all, so on a home-bar iPhone the last ~34px of
 * the nav sat under the indicator.
 *
 * **The `0px` fallback is load-bearing.** `env()` with no fallback resolves to
 * nothing on a browser that does not know the variable, which makes the whole
 * `calc()` invalid and drops the declaration - so the fallback is what keeps
 * this from silently collapsing to no offset rather than to no inset. Note the
 * inset only becomes non-zero once `viewport-fit=cover` is set, which `_app.tsx`
 * owns.
 */
const MOBILE_NAV_SPACE = `calc(${MOBILE_NAV_HEIGHT_PX}px + env(safe-area-inset-bottom, 0px))`;

/**
 * How many items the mobile bottom navigation holds. `MobileNavItem` is
 * `width: 20%`, one fifth of the bar each, and `Header.test.tsx` counts the
 * rendered items against this so the two cannot silently disagree.
 */
const MOBILE_NAV_ITEM_COUNT = 5;

/** The bottom-bar label's design size, which every viewport 345px and wider renders. */
const MOBILE_NAV_LABEL_DESIGN_SIZE_PX = 12;

/**
 * The widest bottom-bar label's width, in em of its own font size.
 *
 * **Measured, then rounded up.** "Community" is the widest of the five. It
 * measured 66.05px at 12px, which is 5.50em, in SF at weight 500. SF is the
 * font the label actually renders in on Apple devices: nothing in the app gives
 * the bar a webfont, so it inherits Tailwind preflight's system stack, and
 * `-apple-system` resolves to SF. Chromium and WebKit agreed to 0.01px. The
 * other two fonts the bar ships in are narrower. Lato, which the Community
 * pages' shell sets on an ancestor, measured 61.64px. Roboto, the Android end
 * of the same system stack, measured 61.84px.
 *
 * 5.75 leaves about 4.5% headroom over SF, for the sub-pixel differences
 * between a desktop engine's SF and a phone's.
 */
const MOBILE_NAV_WIDEST_LABEL_EM = 5.75;

/**
 * The bottom-bar label's font size: the design size wherever the widest label
 * fits its item, and smaller only where it does not. SCRUM-764.
 *
 * **The defect.** At 320px wide each item is 64px, and "Community" at 12px is
 * 66.05px, so it overhangs its item by about 1px on each side. 320px is an
 * iPhone SE (1st generation) or a narrow split-screen window.
 *
 * **The same shape as `HEADER_LOGO_MAX_FONT_SIZE`.** A viewport-derived cap
 * inside `min()` against the design size binds only where the design size
 * does not fit. The cap is the item's width divided by the widest label's em
 * width, so it equals 12px at 345px wide (`5 * 5.75 * 12`). Every viewport
 * from 345px up, including every 375px and wider phone, renders exactly the
 * 12px it did before. Below that, the label tracks its item: 11.13px at 320px,
 * where "Community" measures 61.26px in its 64px item.
 *
 * **`100vw`, not the bar's own width.** The item is a fifth of the bar's
 * content box, which is the viewport less the horizontal safe-area insets. Those
 * insets are nonzero only in landscape, and no phone is under 345px wide in
 * landscape, so wherever the cap binds the insets are zero and the two widths
 * agree. Container query units would read the real width, but would need
 * `container-type` on the bar, a larger change than this defect justifies, for
 * the same reason the logo's cap gives.
 *
 * **It shrinks every label below 345px, not just Community's.** That is
 * deliberate: one size across the bar reads as one bar, where shrinking only the
 * long label would make it look like a mistake.
 */
const MOBILE_NAV_LABEL_FONT_SIZE = `min(${MOBILE_NAV_LABEL_DESIGN_SIZE_PX}px, calc(100vw / ${MOBILE_NAV_ITEM_COUNT} / ${MOBILE_NAV_WIDEST_LABEL_EM}))`;

/**
 * The strip of map left visible above the expanded explore sheet, in rem.
 *
 * It lived in `tailwind.config.js` and moved here because the drag gesture now
 * needs it as a *number*: `useSheetDrag` derives the sheet's expanded height
 * from the sheet's own bottom edge minus this strip, so that the range is known
 * in every detent rather than only after an expanded render.
 *
 * The rem figure is the definition and the CSS string below is derived from it,
 * rather than the other way round, because parsing `"5.5rem"` back into a
 * number at the point of use is the step that would silently produce `NaN` if
 * anyone ever wrote the value in another unit.
 *
 * **This is the only layout constant the drag reads, and that is the point.**
 * The sheet's other two - the navigation's height and the home-indicator inset
 * - cancel out of the arithmetic: both sit below the sheet's bottom edge, and
 * that edge is measured. `env(safe-area-inset-bottom)` cannot be evaluated in
 * JavaScript at all, so a derivation that needed it would be wrong on exactly
 * the devices that have one.
 */
const MOBILE_SHEET_MAP_STRIP_REM = 5.5;

/** The same strip as a CSS length, which is what `tailwind.config.js` composes. */
const MOBILE_SHEET_MAP_STRIP = `${MOBILE_SHEET_MAP_STRIP_REM}rem`;

/**
 * How far the drag handle's pill rests above the top edge of the sheet it
 * belongs to, in rem.
 *
 * Lived only in `tailwind.config.js` until `useSheetDrag` needed the same
 * figure as a number. That hook writes the handle's `bottom` on every pointer
 * move, and without this term the pill sat exactly on the sheet's edge for the
 * whole gesture and corrected by this distance the instant the finger lifted -
 * dropping 8px at `half` and `expanded`, and jumping up 8px at `collapsed`.
 * See `handleBottomPx` in `sheetDetents.ts` for why the drag
 * floors at `collapsed`'s clearance rather than applying this uniformly.
 */
const MOBILE_SHEET_HANDLE_LIFT_REM = 0.5;

/** The same lift as a CSS length, which is what `tailwind.config.js` composes. */
const MOBILE_SHEET_HANDLE_LIFT = `${MOBILE_SHEET_HANDLE_LIFT_REM}rem`;

module.exports = {
  MOBILE_BREAKPOINT_PX,
  DESKTOP_SCREEN_NAME,
  DESKTOP_MEDIA_QUERY,
  MD_BREAKPOINT_PX,
  MD_SCREEN_NAME,
  MD_MEDIA_QUERY,
  DESKTOP_TALL_SCREEN_NAME,
  DESKTOP_TALL_MEDIA_QUERY,
  WIZARD_CARD_HEIGHT_PX,
  WIZARD_NAV_STRIP_SPACE_PX,
  WIZARD_DESKTOP_MIN_HEIGHT_PX,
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
  HEADER_BAR_CONTROL_HEIGHT_EXPRESSION,
  HEADER_AVATAR_DESIGN_SIZE_PX,
  HEADER_AVATAR_TRIGGER_SIZE,
  HEADER_NAV_BUTTON_LINE_BOX_PX,
  HEADER_NAV_BUTTON_PADDING_PX,
  HEADER_NAV_BUTTON_VERTICAL_PADDING,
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
  isMobileWidth,
  MOBILE_NAV_HEIGHT_PX,
  MOBILE_NAV_SPACE,
  MOBILE_NAV_ITEM_COUNT,
  MOBILE_NAV_LABEL_DESIGN_SIZE_PX,
  MOBILE_NAV_WIDEST_LABEL_EM,
  MOBILE_NAV_LABEL_FONT_SIZE,
  MOBILE_SHEET_MAP_STRIP_REM,
  MOBILE_SHEET_MAP_STRIP,
  MOBILE_SHEET_HANDLE_LIFT_REM,
  MOBILE_SHEET_HANDLE_LIFT,
};
