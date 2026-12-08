/**
 * Seeding for the Community journeys (SCRUM-782), and the few page reads they
 * share.
 *
 * **Every name here is random, and every journey works inside a category of
 * its own.** The suite runs fully parallel and nothing truncates between
 * tests, so the desktop and mobile copies of a journey, and every other
 * journey, are writing into one feed at the same time. A category per test is
 * what lets a journey read "the feed" and see only its own posts. The one
 * journey that has to read the unfiltered feed, because the stale-feed defect
 * lives in the cache key it uses, finds its post by a title nobody else has.
 *
 * **Not `src/server/community/testing/dbFixtures.ts`.** That module numbers
 * its rows from a counter in module scope, which is safe for the database
 * suite because it runs one worker and truncates before every test. Here two
 * Playwright workers would each start the counter at one and collide on the
 * unique slug and handle columns.
 *
 * **What is seeded and what is driven.** Rows a journey is not about are
 * written here directly: the other member whose post gets reported, the sixty
 * posts the scroll journey pages through. Everything a journey is *about* is
 * driven through the page, including the handle claims, because the claim is
 * the first thing every student and every moderator does.
 */

import { randomUUID } from "crypto";
import { expect, type Page, type Response } from "@playwright/test";
import type {
  CommunityCategory,
  CommunityPost,
  PrismaClient,
} from "@prisma/client";
import { parseHandle } from "../../src/server/community/identity/domain/handle";
import { seedSessionUser, type SeededUser } from "./session";

/**
 * Eight hex characters, which is enough that two parallel workers never draw
 * the same one in a run, and short enough to fit a slug (32), a category name
 * (48) and a handle (24) with a prefix in front.
 *
 * Hex cannot spell any of the handle domain's reserved or role words, so a
 * handle built from it is never refused for reading as staff.
 */
export const uniqueTag = (): string =>
  randomUUID().replace(/-/g, "").slice(0, 8);

/**
 * A handle no other journey holds, in the shape `parseHandle` accepts. Checked
 * through `parseHandle` here so a prefix that ever broke the rules would fail
 * in the fixture with the domain's own message, not as a refused claim three
 * steps into a journey.
 */
export const uniqueHandle = (prefix: string): string => {
  const handle = `${prefix}_${uniqueTag()}`;
  parseHandle(handle);
  return handle;
};

export const seedCategory = async (
  prisma: PrismaClient,
): Promise<CommunityCategory> => {
  const tag = uniqueTag();
  return prisma.communityCategory.create({
    data: {
      slug: `e2e-${tag}`,
      name: `E2E ${tag}`,
      description: "A category one end-to-end journey created for itself.",
    },
  });
};

/**
 * A user with a claimed handle, who is not the one signed in. The author of
 * the post a journey reports, or of the posts it scrolls through.
 */
export const seedMember = async (
  prisma: PrismaClient,
  handlePrefix: string,
): Promise<{ user: SeededUser; handle: string }> => {
  const user = await seedSessionUser(prisma, { termsAccepted: true });
  const handle = await claimHandleDirectly(prisma, user.id, handlePrefix);
  return { user, handle };
};

/**
 * Writes the profile row a claim would have written, for a user whose claim
 * is not what the journey is testing.
 */
export const claimHandleDirectly = async (
  prisma: PrismaClient,
  userId: string,
  handlePrefix: string,
): Promise<string> => {
  const { display, normalized } = parseHandle(uniqueHandle(handlePrefix));
  await prisma.communityProfile.create({
    data: { userId, handle: display, handleNormalized: normalized },
  });
  return display;
};

/**
 * `count` posts, newest first in the order given, all dated in the past.
 *
 * **In the past on purpose.** The unfiltered feed's default sort is newest
 * first, and the author journey looks for its own just-created post on the
 * first page of it. Rows dated now would race it for that page; rows dated a
 * day ago never can.
 */
export const seedPosts = async (
  prisma: PrismaClient,
  {
    authorId,
    categoryId,
    count,
    title,
  }: {
    authorId: string;
    categoryId: string;
    count: number;
    title: (index: number) => string;
  },
): Promise<CommunityPost[]> => {
  const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
  const posts: CommunityPost[] = [];
  // Sequential rather than `Promise.all`: the order of `dateCreated` is the
  // order of the feed, and one second apart keeps it unambiguous.
  for (let index = 1; index <= count; index += 1) {
    posts.push(
      await prisma.communityPost.create({
        data: {
          authorId,
          categoryId,
          title: title(index),
          content: `Body of ${title(index)}.`,
          dateCreated: new Date(dayAgo - index * 1000),
        },
      }),
    );
  }
  return posts;
};

/**
 * Opens a Community page and fails with a message that names the likely cause
 * if the build has Community off.
 *
 * `reuseExistingServer` is on outside CI, so a developer with a flag-off
 * server already listening on the e2e port would otherwise see every journey
 * here fail on a missing heading, with the real reason, a 404 from the
 * flag-first page guard, nowhere in the output.
 */
export const openCommunityPage = async (
  page: Page,
  path: string,
): Promise<Response> => {
  const response = await page.goto(path);
  expect(
    response?.status(),
    `${path} did not render. A 404 here means the server was built with ` +
      "NEXT_PUBLIC_COMMUNITY_ENABLED off - most likely a flag-off server " +
      "already listening on the e2e port, which Playwright reused.",
  ).toBe(200);
  // Nothing on a Community page is usable behind the terms dialog, and every
  // negative assertion would pass vacuously under it.
  await expect(page.getByRole("dialog")).toHaveCount(0);
  return response as Response;
};

/**
 * The element that scrolls a Community page: the shell's column, which is the
 * parent of `main`. Not the window, which never scrolls in this app, and which
 * is why Next's own scroll restoration never applied (SCRUM-798).
 */
export const communityColumn = (page: Page) =>
  page.locator("main").locator("..");

/** The feed's loading line has gone, so whatever the feed shows is its answer. */
export const feedSettled = async (page: Page): Promise<void> => {
  await expect(page.getByText("Loading posts…")).toHaveCount(0);
};

/**
 * One post's row in a list, found by its title link. A row is a list item
 * holding a level-2 heading, so a title that also appears as a thread's `h1`
 * cannot match it.
 */
export const postRow = (page: Page, title: string) =>
  page
    .getByRole("listitem")
    .filter({ has: page.getByRole("heading", { level: 2, name: title }) });
