/**
 * Journey: a campaign link's `utm_*` tags survive the page guards, reach
 * Mixpanel on `/sign-in`, persist onto later events, and are merged into the
 * account when the student is identified (SCRUM-823).
 *
 * The unit tests prove what the guards write into `Location` and what
 * `utils/mixpanel` hands to `mixpanel.init`. Neither can prove what the
 * library then does with it, because Jest maps `mixpanel-browser` to a stub.
 * This drives the **real** library, in the production build, and reads what it
 * actually puts on the wire:
 *
 *   1. signed out, `/?utm_source=verify&utm_campaign=e2e` is redirected to
 *      `/sign-in` with both tags still at the top level;
 *   2. the first-touch pageview sent from `/sign-in` carries them;
 *   3. once a session exists, the page the student lands on identifies them:
 *      `$identify` names the account and, as `$anon_distinct_id`, the exact
 *      anonymous id `/sign-in` used, which is what merges the two in Mixpanel;
 *   4. a later event, on a URL with no tags at all, carries the account's id
 *      and still says `utm_source: verify`, which only the persisted super
 *      properties `store_google` and `stop_utm_persistence` pin can explain.
 *
 * ## Nothing reaches Mixpanel
 *
 * Every request to a Mixpanel host is answered locally by the automatic
 * `mixpanel` fixture (`support/mixpanel.ts`, SCRUM-826), which every journey
 * gets; this one names it to read the decoded events. The fixture also fails
 * the test if the browser issued a Mixpanel request its route did not
 * answer, so a request that slipped past the route fails rather than leaves.
 *
 * ## Waiting on batching, without sleeping
 *
 * `mixpanel-browser` 2.86 batches by default: events are queued in
 * `localStorage` and flushed every `batch_flush_interval_ms` (5000ms), as
 * `POST /track/` with a form body `data=<base64 JSON array>`. A queue that has
 * not flushed when the page navigates is flushed when the next page loads,
 * from the same storage. So an event reaches the route within about one flush
 * interval of being tracked, from whichever page is open by then, and the
 * assertions poll the decoded traffic for the event they need with
 * `expect.poll` rather than sleeping for a guessed interval. Duplicates are possible by
 * design (an unload flush is retried on the next page, and the server dedupes
 * on `$insert_id`), so the traffic is de-duplicated on that id too.
 *
 * **Selectors and strings here never name a Tailwind class.** Tailwind v4
 * scans this file. See the header of `e2e/support/environment.ts`.
 */

import { E2E_BASE_URL } from "../support/environment";
import { expect, test } from "../support/fixtures";
import { PAGEVIEW } from "../support/mixpanel";

/** What `getServerSideProps` returns for `redirect: { permanent: false }`. */
const TEMPORARY_REDIRECT = 307;

/** The tags on the campaign link, and the query they should arrive as. */
const CAMPAIGN_QUERY = "utm_source=verify&utm_campaign=e2e";

/** `mixpanel-browser`'s anonymous ids, before anyone is identified. */
const DEVICE_ID_PREFIX = "$device:";

test.describe("a campaign link, through sign-in, into Mixpanel", () => {
  // Three flush intervals at worst, plus a build-served page load per step.
  test.describe.configure({ timeout: 90_000 });

  test("the signed-out redirect keeps the tags at the top level", async ({
    page,
  }) => {
    const response = await page.request.get(`/?${CAMPAIGN_QUERY}`, {
      maxRedirects: 0,
    });

    expect(response.status()).toBe(TEMPORARY_REDIRECT);
    expect(response.headers()["location"]).toBe(`/sign-in?${CAMPAIGN_QUERY}`);
  });

  test("attributes the visit, persists the tags, and merges the identity", async ({
    page,
    signInAs,
    mixpanel: traffic,
  }) => {
    // 1. The flyer link, signed out.
    await page.goto(`/?${CAMPAIGN_QUERY}`);
    await expect(page).toHaveURL(`${E2E_BASE_URL}/sign-in?${CAMPAIGN_QUERY}`);

    // 2. The first-touch pageview, from `/sign-in`, carrying the tags.
    const firstTouch = await traffic.waitFor(
      "the /sign-in pageview",
      ({ event, properties }) =>
        event === PAGEVIEW && properties["current_url_path"] === "/sign-in",
    );
    expect(firstTouch.properties).toMatchObject({
      utm_source: "verify",
      utm_campaign: "e2e",
    });
    const anonymousId = String(firstTouch.properties["distinct_id"]);
    expect(anonymousId.startsWith(DEVICE_ID_PREFIX)).toBe(true);

    // 3. Sign-in itself is Azure AD and out of reach, so the session NextAuth
    // would have created is seeded instead. NextAuth then returns the
    // student to the callback, `/`, which for a new account is setup: the URL
    // carries no tags from here on.
    const user = await signInAs({ isOnboarded: false });
    await page.goto("/");
    await expect(page).toHaveURL(`${E2E_BASE_URL}/profile/setup`);

    const identify = await traffic.waitFor(
      "the $identify for the seeded user",
      ({ event, properties }) =>
        event === "$identify" && properties["distinct_id"] === user.id,
    );
    expect(identify.properties["$anon_distinct_id"]).toBe(anonymousId);
    expect(identify.properties["utm_source"]).toBe("verify");

    // 4. A later event, on a URL with no tags: a fresh page load after the
    // identify, so its pageview is tracked under the account's id.
    await page.reload();
    const later = await traffic.waitFor(
      "a pageview under the account's id",
      ({ event, properties }) =>
        event === PAGEVIEW &&
        properties["distinct_id"] === user.id &&
        properties["current_url_path"] === "/profile/setup",
    );
    expect(String(later.properties["$current_url"])).not.toContain("utm_");
    expect(later.properties["current_url_search"]).toBeUndefined();
    // Not on the URL, so only the persisted super property can have put it
    // here.
    expect(later.properties).toMatchObject({
      utm_source: "verify",
      utm_campaign: "e2e",
    });

    // The route answered real traffic. That none escaped it is checked by
    // the fixture after every test, this one included.
    expect(traffic.fulfilled).toBeGreaterThan(0);
  });
});
