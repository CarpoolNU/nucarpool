/**
 * Every Mapbox request a journey's browser makes is answered here, locally,
 * and never reaches Mapbox (SCRUM-863).
 *
 * The map page (`/`) builds a `mapbox-gl` map as soon as `user.me` resolves,
 * and the library then fetches its style, tiles and telemetry from
 * `*.mapbox.com`. The env contract's Mapbox token is syntactically valid and
 * non-functional, so letting those requests through would only collect 401s,
 * and on a developer's machine the build reads `.env`, whose token is real and
 * whose quota is not the suite's to spend. `playwright.config.ts` records
 * route-level stubbing as the decided approach for the first journey that
 * loads the map; this is that stub.
 *
 * What the browser is given:
 *
 *   - **the style** (`/styles/v1/...`): an empty one, with a single
 *     background layer. It is named `waterway-label` because the page's own
 *     layers are inserted before a layer of that name, and `addLayer` throws
 *     when the `beforeId` does not exist. It has no `sprite` and no `glyphs`,
 *     so the library asks for neither;
 *   - **everything else** (telemetry, and anything a later change to the
 *     page starts asking for): an empty `204`. Nothing a journey here asserts
 *     reads a tile.
 *
 * A journey that loads the map therefore gets a real `mapbox-gl` map with a
 * real canvas, laid out where the page puts it, showing a plain background.
 * Nothing about Mapbox's own rendering is proven, which is fine: no journey
 * claims it.
 *
 * {@link MapboxTraffic.expectNothingEscaped} then requires that every Mapbox
 * request the browser issued was one this route answered, exactly as the
 * Mixpanel fixture does, so a transport the route cannot see fails the test
 * that used it.
 *
 * **Nothing here may name a Tailwind class.** Tailwind v4 scans this file;
 * see the header of `environment.ts`.
 */

import { expect, type BrowserContext, type Route } from "@playwright/test";

/** `api.mapbox.com` (styles, tiles) and `events.mapbox.com` (telemetry). */
export const isMapboxHost = (url: URL): boolean =>
  /(^|\.)mapbox\.com$/.test(url.hostname);

/**
 * The smallest style `mapbox-gl` accepts that the page can also build on. See
 * the header for why the one layer has the name it has.
 */
const EMPTY_STYLE = {
  version: 8,
  name: "e2e",
  sources: {},
  layers: [
    {
      id: "waterway-label",
      type: "background",
      paint: { "background-color": "#f2f2f2" },
    },
  ],
};

/**
 * Every Mapbox request one browser context made, answered locally.
 *
 * On the context rather than a page, for the reason `MixpanelTraffic` gives:
 * it then covers every page the context opens. `mapbox-gl` fetches from a
 * worker as well as from the page, and Chromium routes both through the
 * context, which is what the issued-against-answered count below confirms on
 * every run rather than assumes.
 */
export class MapboxTraffic {
  /** Requests the route answered, and requests the browser issued at all. */
  fulfilled = 0;
  issued = 0;

  async install(context: BrowserContext): Promise<void> {
    context.on("request", (request) => {
      if (isMapboxHost(new URL(request.url()))) this.issued += 1;
    });
    await context.route(isMapboxHost, (route) => this.answer(route));
  }

  private async answer(route: Route): Promise<void> {
    const request = route.request();
    const isStyle = new URL(request.url()).pathname.startsWith("/styles/");
    // Cross-origin from the page, so the answer has to allow it or the
    // browser discards it and the library reports a network error instead.
    const headers = {
      "access-control-allow-origin": request.headers()["origin"] ?? "*",
    };

    try {
      await route.fulfill(
        isStyle
          ? {
              status: 200,
              contentType: "application/json",
              headers,
              body: JSON.stringify(EMPTY_STYLE),
            }
          : { status: 204, headers },
      );
    } catch {
      // The page closed while this was being answered. An intercepted request
      // nobody answers is cancelled, not sent on, so nothing has leaked; it is
      // simply not counted, and `expectNothingEscaped` sees the difference if
      // it happened while a test was still watching.
      return;
    }
    this.fulfilled += 1;
  }

  /**
   * Fails unless every Mapbox request the browser issued was answered here.
   * Polled briefly, because a request is counted as issued when it starts and
   * as fulfilled only once its answer has gone back.
   */
  async expectNothingEscaped(): Promise<void> {
    await expect
      .poll(() => this.issued - this.fulfilled, {
        message: `${this.issued} Mapbox request(s) issued, ${this.fulfilled} answered locally`,
        timeout: 5_000,
      })
      .toBe(0);
  }
}
