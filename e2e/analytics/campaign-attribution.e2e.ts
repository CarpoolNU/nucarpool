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
 * Every request to a Mixpanel host is answered here by `context.route` with
 * the response the library expects, and decoded into {@link MixpanelTraffic}.
 * The route is on the context rather than the page so it covers every page and
 * every request the context makes. A `request` listener beside it records
 * every Mixpanel request the browser issued at all, and the test ends by
 * requiring the two counts to match: a request that slipped past the route
 * (a transport the route did not see) fails the test instead of leaving.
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

import type { BrowserContext, Request, Route } from "@playwright/test";
import { E2E_BASE_URL } from "../support/environment";
import { expect, test } from "../support/fixtures";

/** What `getServerSideProps` returns for `redirect: { permanent: false }`. */
const TEMPORARY_REDIRECT = 307;

/** The tags on the campaign link, and the query they should arrive as. */
const CAMPAIGN_QUERY = "utm_source=verify&utm_campaign=e2e";

/**
 * Comfortably more than one flush interval plus a page load. The poll returns
 * as soon as the event is there, so this is a ceiling, not a wait.
 */
const FLUSH_TIMEOUT_MS = 20_000;

/** `mixpanel-browser`'s anonymous ids, before anyone is identified. */
const DEVICE_ID_PREFIX = "$device:";

/** The library's API hosts and its CDN. */
const isMixpanelHost = (url: URL): boolean =>
  /(^|\.)(mixpanel\.com|mxpnl\.com)$/.test(url.hostname);

type MixpanelEvent = {
  event: string;
  properties: Record<string, unknown>;
};

/**
 * Decodes one request body the way the library encodes it: a form field
 * `data`, base64 of a UTF-8 JSON array by default (`api_payload_format`), or
 * plain JSON if that default ever changes. For an XHR the field is in the POST
 * body; the GET fallback puts it in the query string.
 */
const decodePayload = (request: Request): unknown[] => {
  const body = request.postData();
  const data =
    (body === null ? null : new URLSearchParams(body).get("data")) ??
    new URL(request.url()).searchParams.get("data");
  if (data === null) return [];

  const text = data.trimStart().startsWith("[")
    ? data
    : Buffer.from(data, "base64").toString("utf8");
  const parsed: unknown = JSON.parse(text);
  return Array.isArray(parsed) ? parsed : [parsed];
};

/**
 * Every Mixpanel request the context made, answered locally and decoded.
 */
class MixpanelTraffic {
  /** Tracked events, de-duplicated on `$insert_id`, in arrival order. */
  readonly events: MixpanelEvent[] = [];
  private readonly insertIds = new Set<string>();
  /** Requests the route answered, and requests the browser issued at all. */
  fulfilled = 0;
  issued = 0;

  async install(context: BrowserContext): Promise<void> {
    context.on("request", (request) => {
      if (isMixpanelHost(new URL(request.url()))) this.issued += 1;
    });
    await context.route(isMixpanelHost, (route) => this.answer(route));
  }

  private async answer(route: Route): Promise<void> {
    const request = route.request();
    this.fulfilled += 1;

    if (new URL(request.url()).pathname.startsWith("/track")) {
      for (const item of decodePayload(request)) {
        this.record(item);
      }
    }

    // The library sends with `withCredentials`, so a cross-origin answer has
    // to name the page's origin and allow credentials or the browser hides it
    // and the library retries. The body is what `verbose=1` expects: success.
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: {
        "access-control-allow-origin":
          request.headers()["origin"] ?? E2E_BASE_URL,
        "access-control-allow-credentials": "true",
      },
      body: JSON.stringify({ status: 1, error: null }),
    });
  }

  private record(item: unknown): void {
    if (typeof item !== "object" || item === null) return;
    const { event, properties } = item as Partial<MixpanelEvent>;
    if (typeof event !== "string" || typeof properties !== "object") return;

    const insertId = properties["$insert_id"];
    if (typeof insertId === "string") {
      if (this.insertIds.has(insertId)) return;
      this.insertIds.add(insertId);
    }
    this.events.push({ event, properties });
  }

  /** The first event matching `predicate`, or `undefined` while there is none. */
  find(
    predicate: (event: MixpanelEvent) => boolean,
  ): MixpanelEvent | undefined {
    return this.events.find(predicate);
  }

  /** Polls until an event matches, and returns it. */
  async waitFor(
    description: string,
    predicate: (event: MixpanelEvent) => boolean,
  ): Promise<MixpanelEvent> {
    await expect
      .poll(() => this.find(predicate) !== undefined, {
        message: `Mixpanel never received ${description}; saw ${JSON.stringify(
          this.events.map(({ event, properties }) => [
            event,
            properties["current_url_path"],
            properties["distinct_id"],
          ]),
        )}`,
        timeout: FLUSH_TIMEOUT_MS,
      })
      .toBe(true);
    return this.find(predicate) as MixpanelEvent;
  }
}

const PAGEVIEW = "$mp_web_page_view";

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
    context,
    signInAs,
  }) => {
    const traffic = new MixpanelTraffic();
    await traffic.install(context);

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

    // Every Mixpanel request the browser made was one the route answered.
    // Polled, because a flush can be in flight at this moment: counted as
    // issued, not yet answered.
    expect(traffic.fulfilled).toBeGreaterThan(0);
    await expect.poll(() => traffic.issued - traffic.fulfilled).toBe(0);
  });
});
