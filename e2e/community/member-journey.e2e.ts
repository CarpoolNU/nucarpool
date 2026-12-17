/**
 * A student's first visit to Community, end to end against a flag-on build
 * (SCRUM-782): claim a handle from the feed, write a post, reply to it, vote
 * on it, find it back on the feed with the reply and the vote counted, then
 * delete it and find it gone.
 *
 * **The order is what makes this catch the stale-feed defect (SCRUM-779).**
 * The feed is opened first, so its first page is in the cache from before the
 * post existed. Every write after that happens on another page, and the way
 * back to the feed is an in-app link, not `page.goto`: a full load would build
 * a fresh cache and prove nothing. With the app-wide `refetchOnMount: false`
 * back in force for Community, that return paints the cached page, and the
 * "row is there, with 1 comment and 1 vote" assertions fail. That is the
 * regression this journey exists to fail on. The vote and the reply are both
 * written from the thread, which invalidates only `posts.byId`, so they also
 * catch a fix that went back to invalidating from the write side.
 *
 * **The delete is not that check.** The thread's delete `reset()`s the feed
 * before it navigates, independently of `communityQueryOptions`, so the
 * "gone" assertion would pass with SCRUM-779 reverted. It is here because the
 * ticket's journey includes it and because a delete that left the row up is
 * its own failure.
 *
 * **The unfiltered feed, not a category of its own.** The cached query has to
 * be the one the thread's "Back to the community" link returns to, and that
 * link is the bare `/community`. Other journeys write into the same feed in
 * parallel, so the row is found by a title only this test uses, and the
 * scroll journey dates its sixty posts a day back so none of them can push
 * this one off the first page.
 */

import { expect, test } from "../support/fixtures";
import {
  feedSettled,
  openCommunityPage,
  postRow,
  seedCategory,
  uniqueTag,
} from "../support/community";

test.describe("Community, as a student", () => {
  test("claims a handle, posts, replies and votes, finds all of it on the feed, then deletes the post", async ({
    page,
    prisma,
    signInAs,
  }) => {
    const category = await seedCategory(prisma);
    const user = await signInAs({ termsAccepted: true });
    const tag = uniqueTag();
    const title = `Parking near Ruggles ${tag}`;
    const body = `Is the Columbus garage still the cheapest option? ${tag}`;
    const reply = `The Renaissance garage was cheaper last term. ${tag}`;

    // 1. The feed, first, so its cache predates everything below.
    await openCommunityPage(page, "/community");
    await feedSettled(page);
    await expect(postRow(page, title)).toHaveCount(0);

    // 2. The handle, from the feed's own prompt (SCRUM-797): the pseudonym
    // the server offers (SCRUM-867). Read off the gate, because the server
    // draws it at random; the moderator journey takes the first name.
    await page.getByRole("button", { name: "Choose a handle" }).click();
    await page.getByRole("radio", { name: /^Use a pseudonym: / }).check();
    const handle =
      (await page.getByTestId("pseudonym-preview").textContent())?.trim() ?? "";
    expect(handle).toMatch(/^[A-Z][a-z]+[A-Z][a-z]+[1-9][0-9]$/);
    await page.getByRole("button", { name: "Claim handle" }).click();
    // Filtered: the feed's "That's every post." footer is a status too.
    await expect(
      page.getByRole("status").filter({ hasText: `You're in as ${handle}.` }),
    ).toBeVisible();

    // 3. The post, through the composer, which lands on the new thread.
    await page.getByRole("link", { name: "Write a post" }).click();
    await expect(
      page.getByRole("heading", { level: 1, name: "Write a post" }),
    ).toBeVisible();
    await expect(page.getByText(`Posting as ${handle}.`)).toBeVisible();
    await page
      .getByRole("combobox", { name: "Category" })
      .selectOption({ label: category.name });
    await page.getByRole("textbox", { name: "Title" }).fill(title);
    await page.getByRole("textbox", { name: "Body" }).fill(body);
    await page.getByRole("button", { name: "Post", exact: true }).click();

    // A level, because the feed row carries the same title as an `h2`, and a
    // wait without one could resolve before the navigation finished.
    await expect(
      page.getByRole("heading", { level: 1, name: title }),
    ).toBeVisible();
    await expect(page).toHaveURL(/\/community\/[^/?]+$/);
    const postId = new URL(page.url()).pathname.split("/").pop() as string;

    // 4. A reply, and the thread's count moving with it.
    await page.getByRole("textbox", { name: "Add a reply" }).fill(reply);
    await page.getByRole("button", { name: "Post reply" }).click();
    await expect(page.getByText(reply)).toBeVisible();
    await expect(
      page.getByRole("heading", { level: 2, name: "1 reply" }),
    ).toBeVisible();

    // 5. A vote. Its name carries the count (SCRUM-795).
    await page.getByRole("button", { name: "Upvote, 0 votes" }).click();
    const voted = page.getByRole("button", { name: "Upvote, 1 vote" });
    await expect(voted).toBeVisible();
    await expect(voted).toHaveAttribute("aria-pressed", "true");

    // 6. Back to the feed, in-app. This is the SCRUM-779 assertion: the
    // cached first page from step 1 has none of this.
    await page
      .getByRole("main")
      .getByRole("link", { name: "Back to the community" })
      .click();
    await expect(page).toHaveURL(/\/community$/);
    const row = postRow(page, title);
    await expect(row).toBeVisible();
    await expect(row.getByRole("link", { name: "1 comment" })).toBeVisible();
    await expect(
      row.getByRole("button", { name: "Upvote, 1 vote" }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(row.getByText(handle)).toBeVisible();
    await expect(row.getByText(category.name)).toBeVisible();

    // 7. Delete it from its thread, and find it gone from the feed.
    await row.getByRole("link", { name: title }).click();
    await expect(
      page.getByRole("heading", { level: 1, name: title }),
    ).toBeVisible();
    // The post's controls, inside its `article`: the reply has a Delete too.
    const post = page.getByRole("article");
    await post.getByRole("button", { name: "Delete" }).click();
    await post.getByRole("button", { name: "Yes, delete" }).click();
    await expect(page).toHaveURL(/\/community$/);
    await feedSettled(page);
    await expect(postRow(page, title)).toHaveCount(0);

    // And on the server, as a soft delete: the reply and the vote are still
    // attached to a row a moderator could find, not cascaded away.
    const stored = await prisma.communityPost.findUniqueOrThrow({
      where: { id: postId },
      select: {
        authorId: true,
        deletedAt: true,
        voteCount: true,
        commentCount: true,
      },
    });
    expect(stored.authorId).toBe(user.id);
    expect(stored.deletedAt).not.toBeNull();
    expect(stored.voteCount).toBe(1);
    expect(stored.commentCount).toBe(1);
  });
});
