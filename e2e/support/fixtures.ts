/**
 * The `test` object every end-to-end file imports, in place of Playwright's.
 *
 * Five things are added. The first two exist so that a test never opens a
 * database connection itself:
 *
 *   - `prisma`, worker-scoped, so one connection pool serves every test a
 *     worker runs rather than one per test;
 *   - `signInAs`, which seeds a user and leaves the browser context
 *     authenticated as them;
 *   - `mixpanel`, which is **automatic**: every test's browser context has
 *     its Mixpanel traffic answered locally, whether the test asks for the
 *     fixture or not, and fails if any request escaped (SCRUM-826). A test
 *     that wants to read the events names it; see `support/mixpanel.ts`;
 *   - `mapbox`, automatic for the same reason and in the same way: the map
 *     page's style, tile and telemetry requests are answered locally, and a
 *     test fails if one escaped (SCRUM-863). Only `/` loads the map today, so
 *     on every other journey it answers nothing and checks nothing; it is
 *     automatic so that the next journey to reach the map cannot forget it.
 *     See `support/mapbox.ts`;
 *   - `pusher`, automatic for the same reason: every Pusher socket is routed
 *     and answered locally, and a test fails if the browser opened a real one
 *     (SCRUM-868). Only `/` opens one today, so like `mapbox` it is idle on
 *     every other journey. See `support/pusher.ts`.
 *
 * `expect` is re-exported from here as well, so a test file has one import and
 * cannot accidentally take Playwright's bare `test` — which would have no
 * database and would fail in a way that reads like a Prisma problem.
 */

import { test as base, expect } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { e2eDatabaseTarget } from "./environment";
import { MapboxTraffic } from "./mapbox";
import { MixpanelTraffic } from "./mixpanel";
import { PusherTraffic } from "./pusher";
import {
  attachSessionCookie,
  seedSessionUser,
  type SeedSessionOptions,
  type SeededUser,
} from "./session";

type E2EWorkerFixtures = {
  prisma: PrismaClient;
};

type E2ETestFixtures = {
  signInAs: (options?: SeedSessionOptions) => Promise<SeededUser>;
  mixpanel: MixpanelTraffic;
  mapbox: MapboxTraffic;
  pusher: PusherTraffic;
};

export const test = base.extend<E2ETestFixtures, E2EWorkerFixtures>({
  prisma: [
    async ({}, use) => {
      // Bound explicitly to the approved target rather than resolved from the
      // ambient `DATABASE_URL`, for the same reason `integrationPrisma()` is:
      // a client taking its URL from the datasource block would write into
      // whatever the developer's `.env` points at. `e2eDatabaseTarget()` has
      // already been through the guard.
      const client = new PrismaClient({
        datasources: { db: { url: e2eDatabaseTarget().url } },
        log: ["warn", "error"],
      });

      await use(client);

      await client.$disconnect();
    },
    { scope: "worker" },
  ],

  signInAs: async ({ prisma, context }, use) => {
    await use(async (options: SeedSessionOptions = {}) => {
      const seeded = await seedSessionUser(prisma, options);
      await attachSessionCookie(context, seeded.sessionToken);
      return seeded;
    });
  },

  mixpanel: [
    // Depends on `page` as well as `context` for its teardown order, not its
    // setup: a fixture is torn down before the fixtures it depends on, so the
    // check below runs while the page is still open and every flush it sent
    // can still be answered. The route itself is on the context and stays in
    // place until the context closes, so a flush sent as the page unloads
    // is intercepted too, after the check.
    async ({ context, page }, use) => {
      void page;
      const traffic = new MixpanelTraffic();
      await traffic.install(context);

      await use(traffic);

      await traffic.expectNothingEscaped();
    },
    { auto: true },
  ],

  mapbox: [
    // Ordered against `page` for the reason `mixpanel` is: torn down while
    // the page is still open, so every request it sent can still be answered.
    async ({ context, page }, use) => {
      void page;
      const traffic = new MapboxTraffic();
      await traffic.install(context);

      await use(traffic);

      await traffic.expectNothingEscaped();
    },
    { auto: true },
  ],

  pusher: [
    // Ordered against `page` for the reason `mixpanel` is: torn down while
    // the page is still open. The socket route is installed before the test
    // navigates anywhere, and only sockets created after it are routed.
    async ({ context, page }, use) => {
      void page;
      const traffic = new PusherTraffic();
      await traffic.install(context);

      await use(traffic);

      await traffic.expectNothingEscaped();
    },
    { auto: true },
  ],
});

export { expect };
