/**
 * Every Mixpanel request a journey's browser makes is answered here, locally,
 * and never reaches Mixpanel (SCRUM-826).
 *
 * `MixpanelIdentity` is mounted in `_app.tsx`, so **every page of the app
 * loads `mixpanel-browser`** and sends a pageview the moment it renders. On a
 * developer's machine the build reads `.env`, whose project token is real, so
 * a journey that did nothing about it would put seeded test users into the
 * production analytics the flyer campaign is measured by (SCRUM-825).
 *
 * Two layers, each sufficient on its own for the common case:
 *
 *   - `appServerEnv` pins the project token to `E2E_MIXPANEL_TOKEN` for
 *     the build and the server, so a fresh e2e build never inlines the real
 *     one. That fails open when Playwright reuses a server already listening
 *     on the e2e port, which is why it is not the only layer;
 *   - {@link MixpanelTraffic}, installed on **every** test's browser context
 *     by the auto fixture in `fixtures.ts`, answers each request to a Mixpanel
 *     host itself. Nothing leaves, whatever token the build carries.
 *
 * The fixture then checks that the browser issued no Mixpanel request the
 * route did not answer, so a transport the route cannot see fails the test
 * that used it instead of leaking quietly.
 *
 * Moved here from SCRUM-823's `campaign-attribution.e2e.ts`, which now reads
 * the traffic through the fixture rather than installing its own copy.
 *
 * **Nothing here may name a Tailwind class.** Tailwind v4 scans this file;
 * see the header of `environment.ts`.
 */

import {
  expect,
  type BrowserContext,
  type Request,
  type Route,
} from "@playwright/test";
import { E2E_BASE_URL } from "./environment";

/**
 * Comfortably more than one flush interval plus a page load. Polls return as
 * soon as their condition holds, so this is a ceiling, not a wait.
 */
export const FLUSH_TIMEOUT_MS = 20_000;

/** The library's API hosts (`api-js.mixpanel.com` by default) and its CDN. */
export const isMixpanelHost = (url: URL): boolean =>
  /(^|\.)(mixpanel\.com|mxpnl\.com)$/.test(url.hostname);

/** The event `track_pageview: true` sends for each page load. */
export const PAGEVIEW = "$mp_web_page_view";

export type MixpanelEvent = {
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
 * Every Mixpanel request one browser context made, answered locally and
 * decoded.
 *
 * The route is on the context rather than a page, so it covers every page the
 * context opens and every request each of them makes. A `request` listener
 * beside it counts every Mixpanel request the browser issued at all;
 * {@link expectNothingEscaped} requires the two counts to agree.
 */
export class MixpanelTraffic {
  /**
   * Tracked events from requests the route answered, de-duplicated on
   * `$insert_id`, in arrival order.
   */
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
    const items = new URL(request.url()).pathname.startsWith("/track")
      ? decodePayload(request)
      : [];

    // The library sends with `withCredentials`, so a cross-origin answer has
    // to name the page's origin and allow credentials, or the browser drops
    // it and the library retries. The body is what `verbose=1` expects:
    // success.
    try {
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
    } catch {
      // The page closed while this was being answered: a flush sent on
      // unload, after the fixture's check has already run. An intercepted
      // request nobody answers is cancelled, not sent on, so nothing has
      // leaked. Counted only on success, so a failure that happens while a
      // test is still watching shows up in `expectNothingEscaped` instead of
      // being swallowed here.
      return;
    }

    // Counted and recorded together, with no await between them, and only
    // once the answer has gone back (SCRUM-834). Recording before the
    // `fulfill` let `waitFor` return on an event whose request was not yet
    // counted, so a test reading `fulfilled` straight after it saw 0. A batch
    // whose answer never arrived is not lost: the library's request batcher
    // removes a batch from its `localStorage` queue only in the response
    // callback, which an unloading flush skips and a page that has gone
    // never runs, so the next page load resends it and `$insert_id`
    // de-duplicates.
    this.fulfilled += 1;
    for (const item of items) {
      this.record(item);
    }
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

  /**
   * Polls until an event matches, and returns it.
   *
   * `mixpanel-browser` 2.86 batches: events queue in `localStorage` and are
   * flushed every 5000ms, or on the next page load if a navigation got there
   * first. So an event reaches the route within about one flush interval of
   * being tracked, and this polls rather than sleeping a guessed interval.
   */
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

  /**
   * Every Mixpanel request the browser issued was one the route answered.
   *
   * Polled, because a flush can be in flight at the moment this is called:
   * counted as issued and not yet answered. A count that never closes means a
   * request went somewhere the route did not see.
   */
  async expectNothingEscaped(): Promise<void> {
    await expect
      .poll(() => this.issued - this.fulfilled, {
        message:
          "the browser issued a Mixpanel request the e2e route did not answer " +
          `(issued ${this.issued}, answered ${this.fulfilled}); ` +
          "it may have reached the real Mixpanel project",
      })
      .toBe(0);
  }
}
