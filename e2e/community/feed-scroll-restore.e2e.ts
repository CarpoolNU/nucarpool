/**
 * Back from a post deep in the feed returns to where the reader was, and the
 * chrome's "Community" link starts at the top (SCRUM-798, asked of this
 * journey on SCRUM-782).
 *
 * **Why this needs a browser.** The feed scrolls the shell's column, not the
 * window, so Next's own scroll restoration never applied and `scrollMemory.ts`
 * does it instead. jsdom has no layout, so the Jest suites can prove the
 * bookkeeping but not that a real `scrollTop` comes back after real paging and
 * a real history entry.
 *
 * **Measured against the column, in rows.** The tolerance is one row's height
 * rather than exact equality: the restore runs once the cached pages have
 * rendered, and a row whose relative time ticked over in between can be a
 * line taller or shorter than it was.
 */

import { expect, test } from "../support/fixtures";
import {
  communityColumn,
  feedSettled,
  openCommunityPage,
  postRow,
  seedCategory,
  seedMember,
  seedPosts,
  uniqueTag,
} from "../support/community";

// Three pages at the feed's default page size of twenty, so the target sits on
// the third and both "Load more" presses are needed to reach it.
const POSTS = 60;
const TARGET = 45;

test.describe("The Community feed keeps its place", () => {
  test("Back from a deep post restores the column's scroll, and the Community link starts at the top", async ({
    page,
    prisma,
    signInAs,
  }) => {
    const category = await seedCategory(prisma);
    const author = await seedMember(prisma, "poster");
    const tag = uniqueTag();
    const title = (index: number) => `Ride share ${tag} number ${index}`;
    await seedPosts(prisma, {
      authorId: author.user.id,
      categoryId: category.id,
      count: POSTS,
      title,
    });

    // A reader with no handle: reading, paging and Back need none.
    await signInAs({ termsAccepted: true });
    await openCommunityPage(page, `/community?category=${category.slug}`);
    await feedSettled(page);

    // Page by page, each press waited out on the last row it should bring.
    const target = postRow(page, title(TARGET));
    const loadMore = page.getByRole("button", { name: "Load more" });
    await expect(postRow(page, title(20))).toBeVisible();
    await expect(postRow(page, title(21))).toHaveCount(0);
    await loadMore.click();
    await expect(postRow(page, title(40))).toBeVisible();
    await loadMore.click();
    await expect(target).toBeVisible();

    // Put the target at the top of the column, and record where that is.
    const column = communityColumn(page);
    await target.evaluate((row) => row.scrollIntoView({ block: "start" }));
    const before = await column.evaluate((element) => element.scrollTop);
    const rowHeight = (await target.boundingBox())?.height ?? 0;
    expect(before).toBeGreaterThan(rowHeight * 10);
    expect(rowHeight).toBeGreaterThan(0);

    // Into the post, and Back.
    await target.getByRole("link", { name: title(TARGET) }).click();
    await expect(
      page.getByRole("heading", { level: 1, name: title(TARGET) }),
    ).toBeVisible();
    await page.goBack();
    await expect(target).toBeVisible();
    await expect
      .poll(() => column.evaluate((element) => element.scrollTop))
      .toBeGreaterThanOrEqual(before - rowHeight);
    expect(
      await column.evaluate((element) => element.scrollTop),
    ).toBeLessThanOrEqual(before + rowHeight);

    // A deliberate navigation to the feed is not a return to it.
    await target.getByRole("link", { name: title(TARGET) }).click();
    await expect(
      page.getByRole("heading", { level: 1, name: title(TARGET) }),
    ).toBeVisible();
    await column.getByRole("link", { name: "Community", exact: true }).click();
    await expect(page).toHaveURL(/\/community$/);
    await feedSettled(page);
    await expect
      .poll(() => column.evaluate((element) => element.scrollTop))
      .toBe(0);
  });
});
