/**
 * Where the end-to-end suite points, and what the application it boots is told.
 *
 * ## The one thing to read before editing anything in `e2e/`
 *
 * **Tailwind v4 scans this whole repository for class names, minus what
 * `.gitignore` excludes — and `e2e/` is tracked.** So a Tailwind utility named
 * anywhere under this directory, in a selector, in a string, or in a comment,
 * is emitted into the production stylesheet. There is no configuration that
 * narrows the scan; `tailwind.config.js` cannot express it.
 *
 * The consequence for how these tests are written: **select by role, by
 * accessible name, or by `data-testid` — never by a Tailwind class.** A
 * `page.locator(".flex")` would ship `.flex` as CSS forever, and a negative
 * assertion about a class ships it too. `CLAUDE.md` carries the rule and
 * `docs/testing.md` carries the measurement behind it.
 *
 * ## Two databases, and why the guard is not being circumvented
 *
 * `testDatabaseGuard.ts` refuses a `TEST_DATABASE_URL` that addresses the same
 * database as `DATABASE_URL`. That rule exists because the harness `TRUNCATE`s
 * what it is pointed at, and the variable most likely to be pointed at by
 * accident is the application's own.
 *
 * An end-to-end run needs the opposite of isolation in one specific place: the
 * Next server has to read the rows the suite seeds, so *that server* must use
 * the disposable database. Both things are true at once because they are
 * different processes:
 *
 *   - **this process** keeps `TEST_DATABASE_URL` and `DATABASE_URL` distinct,
 *     so the guard passes on its own terms and the developer's real database
 *     is never the truncation target;
 *   - **the Next child process** is handed `DATABASE_URL` set to the approved
 *     disposable target, in its environment alone.
 *
 * That is not a new trick. `applyIntegrationMigrations` in
 * `src/testing/integrationDatabase.ts` already runs the Prisma CLI exactly this
 * way, and says why: the child needs the URL, and this process must not have
 * its own changed underneath it.
 */

import {
  approvedIntegrationTarget,
  type ApprovedTarget,
} from "../../src/testing/integrationDatabase";
import { MOBILE_BREAKPOINT_PX } from "../../src/utils/breakpoints";

/**
 * The port the suite boots the built app on.
 *
 * **Deliberately not 3000.** Port 3000 is `yarn dev`, and the README notes that
 * only one worktree at a time can hold it — this repository is routinely
 * checked out several times at once under `.claude/worktrees/`. An end-to-end
 * run that took 3000 would either fail or, worse, silently test whichever
 * branch's dev server happened to be listening.
 */
export const E2E_PORT = Number.parseInt(process.env.E2E_PORT ?? "3100", 10);

/**
 * `127.0.0.1` rather than `localhost`, so the origin cannot resolve through
 * IPv6 on one machine and IPv4 on another. Cookies are scoped by host, and a
 * cookie set on `127.0.0.1` is not sent to `localhost`.
 */
export const E2E_BASE_URL = `http://127.0.0.1:${E2E_PORT}`;

/**
 * The cookie NextAuth reads under the database-session strategy.
 *
 * **The name depends on the scheme**: NextAuth prefixes it `__Secure-` when it
 * believes it is serving HTTPS, which it decides from `NEXTAUTH_URL`. This
 * suite is HTTP, and {@link appServerEnv} pins `NEXTAUTH_URL` to
 * {@link E2E_BASE_URL} so that decision cannot drift from this constant.
 */
export const SESSION_COOKIE_NAME = "next-auth.session-token";

/**
 * The mobile viewport, pinned one pixel below the application's own boundary.
 *
 * `isMobileWidth` is `width < MOBILE_BREAKPOINT_PX`, so this is the widest
 * viewport that still counts as mobile. Taking it from `breakpoints.js` rather
 * than hard-coding 639 is what stops the suite and the app from drifting apart
 * when the breakpoint moves — the same reasoning, and the same source, as
 * `MOBILE_WIDTH` in `src/testing/viewport.ts`.
 *
 * The height is a plain tall-phone figure and is not derived from anything.
 * Nothing in this repository branches on viewport height below the `desktop`
 * boundary, so there is no value to pin it to.
 */
export const MOBILE_VIEWPORT = {
  width: MOBILE_BREAKPOINT_PX - 1,
  height: 844,
} as const;

/**
 * The desktop viewport.
 *
 * **Not pinned to the breakpoint, unlike the mobile one, and that asymmetry is
 * deliberate.** `src/testing/viewport.ts` sets `DESKTOP_WIDTH` to exactly
 * `MOBILE_BREAKPOINT_PX` so that an off-by-one in the comparison fails a test;
 * that check is worth having and it already exists, in jsdom, where it costs
 * nothing. Repeating it here would buy the same assertion a second time while
 * making every desktop assertion in this suite run at 640px — a width no
 * desktop user has, and one at which a genuine desktop layout problem would be
 * indistinguishable from the layout simply being cramped.
 *
 * So the two layers answer different questions: jsdom guards the boundary,
 * and this guards a representative desktop.
 */
export const DESKTOP_VIEWPORT = { width: 1280, height: 800 } as const;

/**
 * The approved disposable database, or a thrown `TestDatabaseGuardError`
 * explaining why there is not one.
 *
 * Re-exported rather than re-derived so there is exactly one implementation of
 * "which database may this be run against", shared with `yarn test:db`.
 */
export const e2eDatabaseTarget = (): ApprovedTarget =>
  approvedIntegrationTarget();

/**
 * The Mixpanel project token the e2e build and server are given in place of
 * `.env`'s real one (SCRUM-826). Not a Mixpanel token, so even a request that
 * did reach Mixpanel would be refused rather than recorded against a project.
 *
 * `NEXT_PUBLIC_*` values are inlined at build time, and the build is part of
 * the web server command, so setting it in {@link appServerEnv} covers both;
 * Next's own `.env` loading never overrides a variable already set. It cannot
 * cover a server Playwright reuses rather than builds, which is why
 * `support/mixpanel.ts` also answers every Mixpanel request locally.
 */
export const E2E_MIXPANEL_TOKEN = "e2e-placeholder-not-a-mixpanel-token";

/**
 * The Pusher app the e2e build and server are given in place of `.env`'s real
 * one (SCRUM-868), for the reason {@link E2E_MIXPANEL_TOKEN} exists.
 *
 * On the map page the Header subscribes to the signed-in user's notification
 * channel, so every journey that renders `/` signed in opens a Pusher socket.
 * The key and cluster are `NEXT_PUBLIC_*`, inlined into the client bundle, and the
 * cluster is also the socket's hostname: `pusher-js` connects to
 * `ws-<cluster>.pusher.com`. Neither value names a real Pusher app.
 *
 * The secret and app id are server-only, read at runtime rather than inlined,
 * and pinned so the real secret never signs a test user's subscription in
 * `/api/pusher/auth`, and so a server-side publish, which no journey makes
 * today, would be refused rather than delivered to the production app.
 *
 * Like the Mixpanel pin, this cannot reach a server Playwright reuses rather
 * than builds, which is why `support/pusher.ts` also answers every Pusher
 * socket locally.
 */
export const E2E_PUSHER = {
  key: "e2e-placeholder-not-a-pusher-key",
  cluster: "e2e-placeholder",
  appId: "e2e-placeholder-not-a-pusher-app",
  secret: "e2e-placeholder-not-a-pusher-secret",
} as const;

/**
 * Whether this run builds and boots the app with Community on (SCRUM-782).
 *
 * **One run is one build, and the flag is compiled into it.**
 * `NEXT_PUBLIC_COMMUNITY_ENABLED` is inlined at build time, into the server
 * bundle as well as the client one (SCRUM-781), so a Playwright project cannot
 * flip it per test. A run is either flag-off, which is what production serves
 * until launch, or flag-on, which is what it serves after. CI runs both.
 *
 * **Read from a variable of the suite's own, not from
 * `NEXT_PUBLIC_COMMUNITY_ENABLED` itself.** That one is set by `.env` on a
 * developer's machine and by the env contract's placeholders in CI, so
 * reading it would let whichever of those happened to be loaded decide what
 * the suite tested. {@link appServerEnv} pins the app's flag from this value
 * instead, so the build and the collected journeys cannot disagree.
 *
 * Anything other than `"true"`, `"false"` or unset is refused rather than
 * read as off: `E2E_COMMUNITY_ENABLED=1` meaning "off" would run the flag-off
 * suite under a name that says otherwise.
 */
export const e2eCommunityEnabled = (): boolean => {
  const raw = process.env.E2E_COMMUNITY_ENABLED;
  if (raw === undefined || raw === "" || raw === "false") return false;
  if (raw === "true") return true;
  throw new Error(
    `E2E_COMMUNITY_ENABLED must be "true" or "false", not ${JSON.stringify(raw)}.`,
  );
};

/**
 * The environment the Next server is started with.
 *
 * Only the values that must not be inherited are set. Everything else
 * reaches the child through `process.env`, which is `.env` on a developer's
 * machine and the env contract's placeholders in CI — so this cannot drift
 * from `scripts/check-env-contract.js`, and no end-to-end-only copy of the
 * variable list exists to rot.
 *
 * `NEXTAUTH_URL` is not one of the envsafe-validated variables, so setting it
 * is additive: NextAuth reads `process.env` directly for it. It is pinned
 * because NextAuth derives the session cookie's name from the scheme, and
 * {@link SESSION_COOKIE_NAME} has to be right or every seeded session is
 * silently anonymous.
 *
 * `NEXT_PUBLIC_MIXPANEL_PROJECT_TOKEN` is pinned so that a developer's real
 * token never reaches the build: see {@link E2E_MIXPANEL_TOKEN}. The four
 * Pusher values are pinned for the same reason: see {@link E2E_PUSHER}.
 *
 * `NEXT_PUBLIC_COMMUNITY_ENABLED` is pinned from {@link e2eCommunityEnabled},
 * so the build is the one the collected journeys were written for.
 */
export const appServerEnv = (
  target: ApprovedTarget,
  communityEnabled: boolean,
): Record<string, string> => ({
  DATABASE_URL: target.url,
  NEXTAUTH_URL: E2E_BASE_URL,
  NEXT_PUBLIC_MIXPANEL_PROJECT_TOKEN: E2E_MIXPANEL_TOKEN,
  NEXT_PUBLIC_PUSHER_KEY: E2E_PUSHER.key,
  NEXT_PUBLIC_PUSHER_CLUSTER: E2E_PUSHER.cluster,
  PUSHER_APP_ID: E2E_PUSHER.appId,
  PUSHER_SECRET: E2E_PUSHER.secret,
  NEXT_PUBLIC_COMMUNITY_ENABLED: communityEnabled ? "true" : "false",
});
