/**
 * Regression for SCRUM-826: a journey that does nothing about Mixpanel still
 * sends nothing to Mixpanel.
 *
 * Every page loads `mixpanel-browser` through `MixpanelIdentity` in
 * `_app.tsx`, and on a developer's machine `.env` holds the real project
 * token. Before SCRUM-826 only the campaign-attribution journey intercepted
 * the library's traffic, so a local `yarn test:e2e` sent the other journeys'
 * pageviews to the production project, the one the flyer campaign is
 * measured by.
 *
 * This test deliberately sets nothing up. It loads `/sign-in` exactly the way
 * the smoke journey does, and relies on the automatic `mixpanel` fixture,
 * which it names only to read what that fixture caught:
 *
 *   1. the page really did talk to Mixpanel, so the route was exercised rather
 *      than trivially idle;
 *   2. every one of those requests was answered locally (checked by the
 *      fixture after the test, as it is for every test);
 *   3. what the page sent carries the e2e placeholder token, so the build
 *      under test was made with the token pinned and not with `.env`'s.
 *
 * Point 3 fails when Playwright reuses a server on the e2e port that was
 * built some other way. Nothing leaks in that case, because the route still
 * answers everything, but the build is not the one this suite pins, so stop
 * that server and let the suite build its own.
 *
 * **Nothing here names a Tailwind class.** See `e2e/support/environment.ts`.
 */

import { E2E_MIXPANEL_TOKEN } from "../support/environment";
import { expect, test } from "../support/fixtures";
import { PAGEVIEW } from "../support/mixpanel";

test.describe("Mixpanel traffic from a journey that does not ask for it", () => {
  test("is answered locally, and carries the placeholder token", async ({
    page,
    mixpanel,
  }) => {
    await page.goto("/sign-in");

    const pageview = await mixpanel.waitFor(
      "the /sign-in pageview",
      ({ event, properties }) =>
        event === PAGEVIEW && properties["current_url_path"] === "/sign-in",
    );

    expect(mixpanel.fulfilled).toBeGreaterThan(0);
    expect(pageview.properties["token"]).toBe(E2E_MIXPANEL_TOKEN);
    // Checked again by the fixture after the test; asserted here too so the
    // regression this file exists for fails in its own name.
    await mixpanel.expectNothingEscaped();
  });
});
