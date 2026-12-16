/**
 * Journey: the welcome tour, in a real browser, through its Community step to
 * the end (SCRUM-863). With it, the one-time Community introduction that a
 * student who finished the tour earlier is shown instead (SCRUM-862).
 *
 * `WelcomeTutorial.test.tsx` and `CommunityIntro.test.tsx` replace driver.js
 * with a stand-in, so they can show which selector a step names and nothing
 * about what happens to it. Whether that element is on screen, whether the
 * popover lands beside it, and whether the student can reach the end are
 * layout questions, and jsdom does no layout. That gap is how SCRUM-528
 * shipped: on mobile the tour highlighted a zero-height sheet and a map hidden
 * behind it. This journey drives the real driver.js in the production build
 * and measures what it does.
 *
 * ## Both builds, one file
 *
 * The Community step's copy follows `NEXT_PUBLIC_COMMUNITY_ENABLED`, which is
 * compiled in, so each CI job asserts the copy of the build it booted. That
 * is why this file lives outside `e2e/community/`. The flag-off job collects
 * it by default, and `e2e.yml` names this directory for the flag-on job as
 * well. The introduction tests run in both builds for the same reason: with
 * the flag on, the introduction must appear; with it off, it must not.
 *
 * ## No existing journey meets the tour
 *
 * `seedSessionUser` leaves `tutorialCompleted` at its schema default, `false`,
 * so any onboarded seeded user who loads `/` gets the tour. Before this file,
 * no journey did. The onboarded journeys load `/profile`, `/admin` and
 * `/community`, and the tour mounts on the map page only. `auth-redirect`
 * requests `/` without rendering it, and `campaign-attribution` lands there as
 * an un-onboarded user, who is redirected to setup. No fixture change was
 * needed to keep the tour out of other journeys' way. A future journey that
 * renders `/` as an onboarded user will meet it, and has to set
 * `tutorialCompleted` the way the introduction tests below do.
 *
 * ## The map loads, against a stub
 *
 * This is the first journey that renders `/`, so it is the first to build a
 * `mapbox-gl` map. The automatic `mapbox` fixture answers every Mapbox request
 * locally (`support/mapbox.ts`). The map's canvas also tells these tests when
 * the page has decided whether to show the tour, which makes the "it does not
 * come back" assertions mean something. See {@link mapPageSettled}.
 *
 * **Selectors are roles, accessible names, `data-testid` and ARIA attributes,
 * never classes.** Tailwind v4 scans this file. driver.js's own popover
 * classes are not Tailwind utilities, but they are not needed either: the
 * popover is a `role="dialog"` named by its title, and driver.js marks the
 * element it highlights with `aria-controls="driver-popover-content"`.
 */

import type { Page, TestInfo } from "@playwright/test";
import type { PrismaClient } from "@prisma/client";
import { e2eCommunityEnabled } from "../support/environment";
import { expect, test } from "../support/fixtures";

/**
 * The Community step's title and the part of each description that tells the
 * two builds apart. Written out literally, not imported from
 * `WelcomeTutorial.tsx`, for two reasons. That module pulls driver.js's
 * stylesheet into Node, which Playwright cannot load. And this suite asserts
 * what a student reads, so a copy change should have to change this file too.
 * The jsdom suites cover which constant each step uses.
 */
const COMMUNITY_TITLE = "This is Community";
const COMING_SOON_COPY = "Community is coming soon. Check back later!";
const HANDLE_COPY = "you'll pick a handle to go by here";

const WELCOME_TITLE = /^Welcome to Carpool, /;
const FINAL_TITLE = "You're all set!";

/**
 * The tour has seven steps on both layouts. This only bounds the loop that
 * walks to the Community step, so a tour that lost that step fails instead
 * of clicking forever.
 */
const MAX_STEPS = 7;

/**
 * driver.js's progress line for step `n` ("n of 7"). Matched without the
 * total, so adding a step elsewhere in the tour does not break this journey.
 */
const progressText = (n: number): RegExp => new RegExp(`(^|\\D)${n} of \\d+`);

/**
 * Where the Community step and the introduction anchor, per layout. These are
 * the same two selectors `COMMUNITY_INTRO_ANCHORS` holds. The desktop entry
 * sits in the Header's tab group, and the mobile one in the bottom navigation.
 */
const communityEntryTestId = (testInfo: TestInfo): string =>
  testInfo.project.name === "mobile"
    ? "community-sidebar"
    : "community-desktop";

/**
 * How far the popover may sit from its anchor and still count as placed
 * against it. driver.js's default offset is 10px. The extra room absorbs the
 * arrow and the highlight's padding without letting through a popover that
 * landed somewhere else on the page.
 */
const MAX_ANCHOR_GAP_PX = 32;

const communityEnabled = e2eCommunityEnabled();

/**
 * Resolves once the map page has rendered with `user.me` in hand. That is the
 * moment both the tour and the introduction decide whether to appear.
 *
 * The map is built in an effect that waits for `user.me`, and the effect that
 * mounts the tour or the introduction waits for the same data. driver.js
 * builds its popover synchronously in `drive()`. So by the time the map's
 * canvas exists, a popover that is going to appear has already appeared, and
 * a "no dialog" assertion after this is not vacuous. Before it, the same
 * assertion would pass on a page that simply had not loaded yet.
 *
 * Also asserts the Terms dialog is not up. Seeded users here accept the
 * terms, and a modal over the page would make every other assertion pass or
 * fail for the wrong reason.
 */
const mapPageSettled = async (page: Page): Promise<void> => {
  await expect(page.locator("#map canvas")).toBeAttached();
  await expect(
    page.getByRole("dialog", { name: /terms and conditions/i }),
  ).toHaveCount(0);
};

/** The element driver.js is highlighting right now. */
const highlighted = (page: Page) =>
  page.locator(
    '[aria-controls="driver-popover-content"][aria-expanded="true"]',
  );

/**
 * The popover's and the anchor's boxes, and the viewport they were measured
 * in. All three are returned together so a failure prints all of them.
 */
const measure = async (
  page: Page,
  popoverName: string,
  anchorTestId: string,
) => {
  const popover = await page
    .getByRole("dialog", { name: popoverName })
    .boundingBox();
  const anchor = await page.getByTestId(anchorTestId).boundingBox();
  if (popover === null || anchor === null) {
    throw new Error(
      `no box for the ${popover === null ? "popover" : "anchor"}: it is not rendered, or it is detached`,
    );
  }
  const viewport = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    height: document.documentElement.clientHeight,
  }));
  return { popover, anchor, viewport };
};

/**
 * That the popover named `popoverName` is on screen and placed against the
 * Community entry. On desktop it sits below the entry, and on mobile above it,
 * because the mobile entry is in the bottom navigation. This is the assertion
 * jsdom cannot make.
 *
 * "Placed against" means four things: the popover is inside the viewport,
 * it does not cover the entry, it sits on the side its step asks for within
 * {@link MAX_ANCHOR_GAP_PX}, and its horizontal span contains the entry's
 * centre. A popover that fell back to the middle of the screen fails the gap
 * check. A popover anchored to a zero-size or off-screen element fails the
 * visibility check on the entry before this runs.
 */
const expectPlacedAgainstCommunityEntry = async (
  page: Page,
  testInfo: TestInfo,
  popoverName: string,
): Promise<void> => {
  const anchorTestId = communityEntryTestId(testInfo);
  const entry = page.getByTestId(anchorTestId);

  await expect(entry).toBeVisible();
  await expect(entry).toBeInViewport({ ratio: 1 });
  // driver.js highlighted this element, not some other match for the step's
  // selector. A hidden duplicate in the other layout's markup is exactly what
  // a stale selector would anchor to.
  await expect(highlighted(page)).toHaveAttribute("data-testid", anchorTestId);

  const { popover, anchor, viewport } = await measure(
    page,
    popoverName,
    anchorTestId,
  );
  const above = testInfo.project.name === "mobile";
  const gap = above
    ? anchor.y - (popover.y + popover.height)
    : popover.y - (anchor.y + anchor.height);
  const anchorCentreX = anchor.x + anchor.width / 2;

  expect({
    insideViewport:
      popover.x >= 0 &&
      popover.y >= 0 &&
      popover.x + popover.width <= viewport.width &&
      popover.y + popover.height <= viewport.height,
    onExpectedSide: gap >= 0,
    closeToAnchor: gap <= MAX_ANCHOR_GAP_PX,
    spansAnchorCentre:
      popover.x <= anchorCentreX && anchorCentreX <= popover.x + popover.width,
    side: above ? "above" : "below",
    gap,
    popover,
    anchor,
    viewport,
  }).toMatchObject({
    insideViewport: true,
    onExpectedSide: true,
    closeToAnchor: true,
    spansAnchorCentre: true,
  });
};

/** The Community copy this build should show, in the tour and the intro. */
const expectCommunityCopy = async (page: Page): Promise<void> => {
  const dialog = page.getByRole("dialog", { name: COMMUNITY_TITLE });
  if (communityEnabled) {
    await expect(dialog).toContainText(HANDLE_COPY);
    await expect(dialog).not.toContainText(COMING_SOON_COPY);
  } else {
    await expect(dialog).toContainText(COMING_SOON_COPY);
    await expect(dialog).not.toContainText(HANDLE_COPY);
  }
};

/** Polls the stored user's two tour fields until they match `expected`. */
const expectStoredUser = async (
  prisma: PrismaClient,
  id: string,
  expected: { tutorialCompleted: boolean; communityIntroSeen: boolean },
): Promise<void> => {
  await expect
    .poll(async () => {
      const row = await prisma.user.findUniqueOrThrow({
        where: { id },
        select: { tutorialCompleted: true, communityIntroSeenAt: true },
      });
      return {
        tutorialCompleted: row.tutorialCompleted,
        communityIntroSeen: row.communityIntroSeenAt !== null,
      };
    })
    .toEqual(expected);
};

test.describe("the welcome tour, for a new student", () => {
  test("walks to the Community step, finds it placed against the Community entry, and finishes for good", async ({
    page,
    prisma,
    signInAs,
    mapbox,
  }, testInfo) => {
    // A RIDER, whose opening sheet detent on mobile is `expanded`, so the
    // map step has to collapse it and the Community step must still find the
    // bottom navigation uncovered.
    const user = await signInAs({ role: "RIDER", termsAccepted: true });

    await page.goto("/");
    await mapPageSettled(page);
    // The stub was exercised: the page asked Mapbox for its style and was
    // answered here. That none of its requests escaped is checked by the
    // fixture after every test.
    // Polled, because the canvas exists from the map's construction and the
    // style request is still in flight then.
    await expect.poll(() => mapbox.fulfilled).toBeGreaterThan(0);

    // 1. The welcome popover, unanchored.
    const welcome = page.getByRole("dialog", { name: WELCOME_TITLE });
    await expect(welcome).toBeVisible();
    await welcome.getByRole("button", { name: "Show Me Around" }).click();

    // 2. Forward through the tour until the Community step. Every anchored
    // step on the way must highlight an element that is actually on screen
    // with a size. That is the SCRUM-528 check, made for every step rather
    // than only the one this ticket added.
    //
    // Each step is identified by the popover's own progress text ("3 of 7")
    // before anything is read from it. driver.js reuses one popover element
    // and re-renders it after a short transition, so checking its title
    // straight after a click can read the step being left, and a loop that
    // did that walked straight past the Community step.
    const current = page.getByRole("dialog");
    const community = page.getByRole("dialog", { name: COMMUNITY_TITLE });
    let step = 2;
    for (; step <= MAX_STEPS; step += 1) {
      await expect(current).toContainText(progressText(step));
      if ((await community.count()) > 0) break;

      if ((await highlighted(page).count()) > 0) {
        await expect(highlighted(page)).toBeVisible();
        await expect(highlighted(page)).toBeInViewport();
      }
      await current.getByRole("button", { name: /^Next/ }).click();
    }

    // 3. The Community step: this build's copy, placed against the entry.
    await expect(community).toBeVisible();
    await expectCommunityCopy(page);
    await expectPlacedAgainstCommunityEntry(page, testInfo, COMMUNITY_TITLE);

    // 4. On to the end, and finish with Done, not the ✕. Done is the
    // tour's real ending and asks for no confirmation.
    await community.getByRole("button", { name: /^Next/ }).click();
    await expect(current).toContainText(progressText(step + 1));
    const final = page.getByRole("dialog", { name: FINAL_TITLE });
    await expect(final).toBeVisible();
    await final.getByRole("button", { name: "Done" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // 5. Recorded. With the flag on, finishing the tour also records the
    // Community introduction, because the tour just gave it.
    await expectStoredUser(prisma, user.id, {
      tutorialCompleted: true,
      communityIntroSeen: communityEnabled,
    });

    // 6. And it stays finished. With the flag on, the introduction does not
    // take the tour's place either.
    await page.reload();
    await mapPageSettled(page);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });
});

test.describe("the one-time Community introduction, for a student who already finished the tour", () => {
  test(
    communityEnabled
      ? "is shown once, placed against the Community entry, and not again"
      : "is not shown while Community is off",
    async ({ page, prisma, signInAs }, testInfo) => {
      const user = await signInAs({ role: "RIDER", termsAccepted: true });
      // Finished before the tour had a Community step: `tutorialCompleted`
      // set, `communityIntroSeenAt` still null. `seedSessionUser` has no
      // option for it, because this is the only journey that needs one.
      await prisma.user.update({
        where: { id: user.id },
        data: { tutorialCompleted: true },
      });

      await page.goto("/");
      await mapPageSettled(page);

      // No tour, in either build.
      await expect(
        page.getByRole("dialog", { name: WELCOME_TITLE }),
      ).toHaveCount(0);

      if (!communityEnabled) {
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await expectStoredUser(prisma, user.id, {
          tutorialCompleted: true,
          communityIntroSeen: false,
        });
        return;
      }

      const intro = page.getByRole("dialog", { name: COMMUNITY_TITLE });
      await expect(intro).toBeVisible();
      await expectCommunityCopy(page);
      await expectPlacedAgainstCommunityEntry(page, testInfo, COMMUNITY_TITLE);

      await intro.getByRole("button", { name: "Done" }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expectStoredUser(prisma, user.id, {
        tutorialCompleted: true,
        communityIntroSeen: true,
      });

      await page.reload();
      await mapPageSettled(page);
      await expect(page.getByRole("dialog")).toHaveCount(0);
    },
  );
});
