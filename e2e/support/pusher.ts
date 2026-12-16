/**
 * Every Pusher socket a journey's browser opens is answered here, locally,
 * and never reaches Pusher (SCRUM-868).
 *
 * `Header` calls `useUnreadNotifications`, which acquires the shared
 * `pusher-js` client and subscribes to the signed-in user's private
 * notification channel. **Only on the map page (`/`)**: the Header reads its
 * user from `UserContext`, which only `pages/index.tsx` provides, so elsewhere
 * it has no user id and subscribes to nothing. `MessageContent`, the other
 * caller, is on `/` too. So any journey that renders `/` as a signed-in user
 * opens a Pusher WebSocket, and on a developer's machine the build reads
 * `.env`, whose key is real: a journey that did nothing about it would
 * connect seeded test users to the production Pusher app.
 *
 * The fixture is automatic anyway, as the Mapbox one is, so that a page that
 * starts providing `UserContext`, or a journey that reaches `/`, cannot forget
 * it.
 *
 * Two layers, as for Mixpanel (see `support/mixpanel.ts`):
 *
 *   - `appServerEnv` pins the key, cluster, app id and secret to the
 *     placeholders in `E2E_PUSHER`, so a fresh e2e build never inlines the
 *     real key and the server never signs with the real secret. That fails
 *     open when Playwright reuses a server already listening on the e2e port;
 *   - {@link PusherTraffic}, installed on **every** test's browser context by
 *     the auto fixture in `fixtures.ts`, routes each Pusher WebSocket with
 *     `routeWebSocket` and plays the server's half of the protocol itself.
 *     Nothing leaves, whatever key the build carries.
 *
 * ## What the browser is given
 *
 * Just enough of Pusher's protocol (version 7) for the client to behave as it
 * would against a healthy app:
 *
 *   - on connect, `pusher:connection_established`, with a `socket_id` in the
 *     `\d+\.\d+` shape `/api/pusher/auth` requires before it will sign;
 *   - for each `pusher:subscribe`, `pusher_internal:subscription_succeeded`.
 *     `pusher-js` sends a private-channel subscribe only after
 *     `/api/pusher/auth` has signed it, so a subscription recorded here also
 *     shows the app's own auth endpoint answered;
 *   - `pusher:pong` for each `pusher:ping`.
 *
 * No event is ever published, so nothing that listens for `sendNotification`
 * or `newMessage` fires. Answering rather than refusing is deliberate:
 * a refused socket makes `pusher-js` retry, and after two seconds without a
 * connection it falls back to HTTP streaming against `sockjs-<cluster>.pusher.com`,
 * which is more traffic, not less.
 *
 * ## How an escape is detected
 *
 * `routeWebSocket` works by replacing the page's `WebSocket`, so a routed
 * socket never touches the network and Playwright never reports it as one. A
 * `websocket` event for a Pusher host is therefore, by construction, a real
 * socket the route did not intercept. {@link PusherTraffic.expectNothingEscaped}
 * fails on any. It also routes plain HTTP to Pusher hosts, where the
 * streaming and polling fallbacks would go, and requires every such request
 * the browser issued to have been intercepted, exactly as the Mapbox and
 * Mixpanel fixtures do.
 *
 * **Nothing here may name a Tailwind class.** Tailwind v4 scans this file;
 * see the header of `environment.ts`.
 */

import type {
  BrowserContext,
  Page,
  Route,
  WebSocketRoute,
} from "@playwright/test";
import { expect } from "@playwright/test";

/**
 * `ws-<cluster>.pusher.com` for the socket, `sockjs-<cluster>.pusher.com` for
 * the HTTP fallbacks, `stats.pusher.com` for stats (off by default in
 * `pusher-js` 8). `pusherapp.com` is the older domain, matched in case a
 * default ever reverts to it.
 */
export const isPusherHost = (url: URL): boolean =>
  /(^|\.)(pusher\.com|pusherapp\.com)$/.test(url.hostname);

/** One frame of Pusher's protocol, as JSON on the wire. */
type PusherFrame = {
  event?: unknown;
  channel?: unknown;
  data?: unknown;
};

const parseFrame = (message: string | Buffer): PusherFrame | null => {
  try {
    const parsed: unknown = JSON.parse(message.toString());
    return typeof parsed === "object" && parsed !== null
      ? (parsed as PusherFrame)
      : null;
  } catch {
    return null;
  }
};

/**
 * `pusher-js` sends `data` as an object; the server sends it as a JSON string.
 * Accept either, so a client change in one direction does not silently stop
 * subscriptions being recorded.
 */
const channelOf = (frame: PusherFrame): string | null => {
  let data = frame.data;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (typeof data !== "object" || data === null) return null;
  const channel = (data as { channel?: unknown }).channel;
  return typeof channel === "string" ? channel : null;
};

/**
 * Every Pusher socket and request one browser context made, answered or
 * intercepted locally.
 *
 * On the context rather than a page, for the reason `MixpanelTraffic` gives:
 * it then covers every page the context opens.
 */
export class PusherTraffic {
  /** The URL of each socket answered locally, in the order they opened. */
  readonly sockets: string[] = [];
  /** Each channel a socket asked to join, in order. */
  readonly subscriptions: string[] = [];
  /** Real Pusher WebSockets the browser opened: always a failure. */
  readonly escapedSockets: string[] = [];
  /** HTTP requests to a Pusher host the browser issued, and that the route intercepted. */
  httpIssued = 0;
  httpIntercepted = 0;

  async install(context: BrowserContext): Promise<void> {
    await context.routeWebSocket(isPusherHost, (socket) => this.answer(socket));

    const watch = (page: Page) => {
      page.on("websocket", (socket) => {
        if (isPusherHost(new URL(socket.url()))) {
          this.escapedSockets.push(socket.url());
        }
      });
    };
    context.pages().forEach(watch);
    context.on("page", watch);

    context.on("request", (request) => {
      if (isPusherHost(new URL(request.url()))) this.httpIssued += 1;
    });
    await context.route(isPusherHost, (route) => this.intercept(route));
  }

  private answer(socket: WebSocketRoute): void {
    this.sockets.push(socket.url());
    // Distinct per socket, in the `\d+\.\d+` shape `authorizeChannel`
    // validates before it signs.
    const socketId = `${this.sockets.length}.${this.sockets.length}`;

    const send = (frame: Record<string, unknown>) => {
      socket.send(JSON.stringify(frame));
    };

    socket.onMessage((message) => {
      const frame = parseFrame(message);
      if (frame === null) return;

      if (frame.event === "pusher:subscribe") {
        const channel = channelOf(frame);
        if (channel === null) return;
        this.subscriptions.push(channel);
        send({
          event: "pusher_internal:subscription_succeeded",
          channel,
          data: "{}",
        });
      } else if (frame.event === "pusher:ping") {
        send({ event: "pusher:pong", data: "{}" });
      }
    });

    // `activity_timeout` is in seconds and is required: `pusher-js` rejects a
    // handshake without one. 120 is Pusher's own default.
    send({
      event: "pusher:connection_established",
      data: JSON.stringify({ socket_id: socketId, activity_timeout: 120 }),
    });
  }

  /**
   * Plain HTTP to a Pusher host is aborted: nothing in the app expects an
   * answer to it, and an aborted request never leaves the browser. Counted
   * only once the abort succeeds, for the reason `MixpanelTraffic.answer`
   * counts only after its `fulfill`.
   */
  private async intercept(route: Route): Promise<void> {
    try {
      await route.abort("blockedbyclient");
    } catch {
      // The page closed first. An intercepted request nobody answers is
      // cancelled, not sent on, so nothing has leaked.
      return;
    }
    this.httpIntercepted += 1;
  }

  /** Polls until a socket has asked to join `channel`. */
  async waitForSubscription(channel: string): Promise<void> {
    await expect
      .poll(() => this.subscriptions.includes(channel), {
        message: `no Pusher socket subscribed to ${channel}; saw ${JSON.stringify(
          this.subscriptions,
        )} on ${this.sockets.length} socket(s)`,
      })
      .toBe(true);
  }

  /**
   * No real Pusher socket was opened, and every HTTP request to a Pusher host
   * was intercepted. The HTTP count is polled briefly, because a request is
   * counted as issued when it starts and as intercepted only once its abort
   * has gone back.
   */
  async expectNothingEscaped(): Promise<void> {
    expect(
      this.escapedSockets,
      "the browser opened a Pusher WebSocket the e2e route did not intercept; " +
        "it may have reached the real Pusher app",
    ).toEqual([]);
    await expect
      .poll(() => this.httpIssued - this.httpIntercepted, {
        message: `${this.httpIssued} HTTP request(s) to Pusher issued, ${this.httpIntercepted} intercepted`,
        timeout: 5_000,
      })
      .toBe(0);
  }
}
