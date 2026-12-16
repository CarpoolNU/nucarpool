/**
 * Regression for SCRUM-868: a journey that does nothing about Pusher still
 * connects nothing to Pusher.
 *
 * On the map page (`/`), `Header` subscribes to the signed-in user's private
 * notification channel, and on a developer's machine `.env` holds the real
 * Pusher key. Before SCRUM-868 nothing in `e2e/` intercepted the socket, so
 * the welcome-tour journey, the first to render `/`, opened a real WebSocket:
 * in CI to a placeholder host that failed, and locally to the production
 * Pusher app.
 *
 * Only `/` opens one. The Header reads its user from `UserContext`, and only
 * `pages/index.tsx` provides it; on `/profile`, `/admin` and the Community
 * pages the Header has no user id and subscribes to nothing. `MessageContent`,
 * the other caller, is also only on `/`. Measured, not assumed: a probe of
 * `/profile` counted no `WebSocket` constructed in eight seconds.
 *
 * This test deliberately sets nothing up beyond a signed-in user who has
 * finished the welcome tour, so the tour does not take the page. It relies on
 * the automatic `pusher` fixture, which it names only to read what that
 * fixture caught:
 *
 *   1. the page really did open a Pusher socket and subscribe to the user's
 *      notification channel, so the route was exercised rather than trivially
 *      idle. `pusher-js` sends that subscribe only after `/api/pusher/auth`
 *      signed it, so this also shows the app's auth endpoint works under the
 *      pinned secret;
 *   2. no real Pusher socket was opened (checked by the fixture after the
 *      test, as it is for every test);
 *   3. the socket carries the e2e placeholder key and cluster, so the build
 *      under test was made with them pinned and not with whatever the
 *      environment held: `.env` locally, the env contract's placeholder in CI.
 *
 * Point 3 fails when Playwright reuses a server on the e2e port that was
 * built some other way. Nothing leaks in that case, because the route still
 * answers the socket, but the build is not the one this suite pins, so stop
 * that server and let the suite build its own.
 *
 * **Nothing here names a Tailwind class.** See `e2e/support/environment.ts`.
 */

import { notificationChannel } from "../../src/utils/pusherChannels";
import { E2E_PUSHER } from "../support/environment";
import { expect, test } from "../support/fixtures";

test.describe("Pusher traffic from a journey that does not ask for it", () => {
  test("is answered locally, and carries the placeholder key", async ({
    page,
    prisma,
    pusher,
    signInAs,
  }) => {
    const user = await signInAs({ role: "RIDER", termsAccepted: true });
    await prisma.user.update({
      where: { id: user.id },
      data: { tutorialCompleted: true },
    });
    await page.goto("/");

    await pusher.waitForSubscription(notificationChannel(user.id));

    expect(pusher.sockets.length).toBeGreaterThan(0);
    for (const socket of pusher.sockets) {
      const url = new URL(socket);
      expect(url.hostname).toBe(`ws-${E2E_PUSHER.cluster}.pusher.com`);
      expect(url.pathname).toBe(`/app/${E2E_PUSHER.key}`);
    }
    // Checked again by the fixture after the test; asserted here too so the
    // regression this file exists for fails in its own name.
    await pusher.expectNothingEscaped();
  });
});
