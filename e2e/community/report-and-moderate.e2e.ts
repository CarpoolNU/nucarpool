/**
 * A report, from the student who files it to the moderator who acts on it,
 * against a flag-on build (SCRUM-782).
 *
 * A member reports another member's post from the feed. A staff account opens
 * Admin -> Community for the first time, claims the handle moderation requires
 * (SCRUM-784, and the step `docs/deployment.md` makes every moderator take at
 * launch), finds the report, identifies the author, and hides the post. The
 * reporter's feed then no longer shows it.
 *
 * **The moderator is always at desktop size, in a context of their own.**
 * `/admin` serves a "use a larger screen" notice below the mobile breakpoint
 * by design, so in the mobile project the student files the report from a
 * phone and the moderator works from a desktop, which is how it happens. A
 * second context rather than a second cookie on the first, because the two
 * are different people and a shared context would let one's session leak into
 * the other's requests.
 *
 * **Mixpanel is answered on that context too.** The automatic fixture covers
 * the test's own context only; a context made here would otherwise send the
 * moderator's page views to Mixpanel's real hosts. See `support/mixpanel.ts`.
 *
 * **The queue is shared** by every journey running in parallel, the desktop
 * and mobile copies of this one included, so the report's card is found by a
 * body only this test wrote.
 */

import type { Browser, Page } from "@playwright/test";
import type { PrismaClient } from "@prisma/client";
import { expect, test } from "../support/fixtures";
import {
  claimHandleDirectly,
  feedSettled,
  openCommunityPage,
  postRow,
  seedCategory,
  seedMember,
  seedPosts,
  uniqueTag,
} from "../support/community";
import { DESKTOP_VIEWPORT, E2E_BASE_URL } from "../support/environment";
import { MixpanelTraffic } from "../support/mixpanel";
import { attachSessionCookie, seedSessionUser } from "../support/session";

/**
 * Runs `act` as a freshly seeded `ADMIN`, in a desktop context of its own,
 * and closes that context afterwards whatever happens.
 */
const asModerator = async (
  browser: Browser,
  prisma: PrismaClient,
  act: (page: Page) => Promise<void>,
): Promise<void> => {
  const context = await browser.newContext({
    baseURL: E2E_BASE_URL,
    viewport: DESKTOP_VIEWPORT,
  });
  const mixpanel = new MixpanelTraffic();
  await mixpanel.install(context);
  try {
    const moderator = await seedSessionUser(prisma, {
      permission: "ADMIN",
      termsAccepted: true,
      // The first word is what the gate's first-name option derives a handle
      // from (SCRUM-867). Parallel runs share it, and the server numbers
      // each claim past the others.
      name: "Warden Moderator",
    });
    await attachSessionCookie(context, moderator.sessionToken);
    const page = await context.newPage();
    await act(page);
    await mixpanel.expectNothingEscaped();
  } finally {
    await context.close();
  }
};

test.describe("Community reports, filed and moderated", () => {
  test("a member reports a post, and a moderator claims a handle, identifies the author and hides it", async ({
    browser,
    page,
    prisma,
    signInAs,
  }) => {
    const category = await seedCategory(prisma);
    const tag = uniqueTag();
    const author = await seedMember(prisma, "author");
    const [reported] = await seedPosts(prisma, {
      authorId: author.user.id,
      categoryId: category.id,
      count: 1,
      title: () => `Selling parking passes cheap ${tag}`,
    });

    const reporter = await signInAs({ termsAccepted: true });
    await claimHandleDirectly(prisma, reporter.id, "reporter");
    const reportMessage = `Same pitch in three categories this week. ${tag}`;

    // 1. The member files the report from the feed row.
    await openCommunityPage(page, `/community?category=${category.slug}`);
    const row = postRow(page, reported.title);
    await expect(row).toBeVisible();
    await row.getByRole("button", { name: "Report this post" }).click();

    const dialog = page.getByRole("dialog", { name: "Report this post" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("radio", { name: "Spam or advertising" }).check();
    await dialog
      .getByRole("textbox", { name: /Anything else a moderator should know/ })
      .fill(reportMessage);
    await dialog.getByRole("button", { name: "Send report" }).click();

    await expect(dialog).toBeHidden();
    await expect(
      row
        .getByRole("status")
        .filter({ hasText: "Report received. Thank you." }),
    ).toBeVisible();

    // 2. A moderator, on their first visit to the Community tab.
    await asModerator(browser, prisma, async (admin) => {
      await admin.goto("/admin");
      // The sidebar's tab, not the Header's "Community" button. The tabs are
      // the ones carrying `aria-pressed`; the `pressed` option cannot tell
      // them apart, because it reads a missing attribute as "not pressed".
      await admin
        .getByRole("button", { name: "Community", exact: true })
        .and(admin.locator("[aria-pressed]"))
        .click();
      await expect(
        admin.getByRole("heading", { level: 1, name: "Community reports" }),
      ).toBeVisible();

      // No staff account has a handle at launch, so the tab offers the claim
      // where the queue would be (SCRUM-784).
      await expect(
        admin.getByRole("heading", {
          name: "Choose a handle to moderate reports",
        }),
      ).toBeVisible();
      // The first-name option, so one journey drives each of the gate's two
      // choices; the member journey takes the pseudonym. The preview is the
      // derived name, numbered past any other run's claim of it.
      const firstName = admin.getByRole("radio", {
        name: /^Use my first name: Warden\d*$/,
      });
      await firstName.check();
      await admin.getByRole("button", { name: "Claim handle" }).click();

      const card = admin
        .getByRole("listitem")
        .filter({ hasText: reportMessage });
      await expect(card).toBeVisible();
      await expect(card.getByText("Spam or advertising")).toBeVisible();
      await expect(card.getByText(reported.content)).toBeVisible();
      await expect(
        card.getByRole("link", { name: author.handle }),
      ).toBeVisible();

      // Identify, before the decision: the card leaves the Open queue once it
      // is resolved.
      await card
        .getByRole("button", { name: `Identify ${author.handle}` })
        .click();
      await expect(
        card.getByText("Identified — this was logged"),
      ).toBeVisible();
      await expect(card.getByText(author.user.email)).toBeVisible();

      // Hide asks first (SCRUM-796).
      await card.getByRole("button", { name: "Hide", exact: true }).click();
      await card.getByRole("button", { name: "Yes, hide" }).click();
      await expect(
        admin.getByRole("status").filter({
          hasText: "Hidden. Every other open report on it is resolved too.",
        }),
      ).toBeVisible();
      await expect(card).toHaveCount(0);
    });

    // 3. The post is down for the member who reported it.
    await openCommunityPage(page, `/community?category=${category.slug}`);
    await feedSettled(page);
    await expect(postRow(page, reported.title)).toHaveCount(0);
    await expect(page.getByText("No posts here yet")).toBeVisible();

    // And the rows say so: hidden rather than deleted, and the report
    // resolved by the moderator's review rather than by the auto-hide.
    const stored = await prisma.communityPost.findUniqueOrThrow({
      where: { id: reported.id },
      select: { hiddenAt: true, deletedAt: true },
    });
    expect(stored.hiddenAt).not.toBeNull();
    expect(stored.deletedAt).toBeNull();

    const report = await prisma.communityReport.findFirstOrThrow({
      where: { reporterId: reporter.id, targetId: reported.id },
      select: { status: true, reason: true },
    });
    expect(report).toEqual({ status: "REVIEWED", reason: "SPAM" });
  });
});
