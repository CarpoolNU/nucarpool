import { BudgetService } from "../../community/budget/service";
import type { CommunityServices } from "../../community/composition";
import { CommentService, PostService } from "../../community/content/service";
import { SavedPostService } from "../../community/engagement/service";
import { FakeCommunityHost } from "../../community/host/fakeHost";
import {
  ProfileService,
  asProfileReader,
} from "../../community/identity/service";
import { FakeBudgetRepository } from "../../community/testing/fakeBudgetRepository";
import { FakeCommentRepository } from "../../community/testing/fakeCommentRepository";
import {
  FakeCategoryRepository,
  FakePostRepository,
} from "../../community/testing/fakeContentRepositories";
import { FakeProfileRepository } from "../../community/testing/fakeProfileRepository";
import { FakeSavedPostRepository } from "../../community/testing/fakeSavedPostRepository";
import { DEFAULT_PAGE_SIZE } from "../../community/shared/paging";
import { sendInfiniteQueryPages } from "../../../testing/infiniteQueryWire";
import type { Context } from "../context";
import { communityRouter } from "./index";

/**
 * What the client sends for each Community list (SCRUM-858).
 *
 * The feed, a search, a thread's replies, the saved list and a profile's posts
 * are all infinite queries, and `@trpc/tanstack-react-query` merges `cursor`
 * and `direction` into the input each page writes. Every schema here is a
 * plain `z.object`, which strips the `direction` it does not declare, so none
 * has to name it. That holds only while none is `.strict()`, and these are what
 * fail if one becomes so, with SCRUM-571's BAD_REQUEST. See
 * `infiniteQueryWire.ts` for why the input has to come from the integration
 * rather than from the test.
 *
 * Each `build` is written as its page writes the call, input and
 * `getNextPageParam` both, and each list holds one row past a default page so
 * a second page exists and its cursor is exercised.
 */

const VIEWER_ID = "nucarpool-user-id-viewer";
const AUTHOR_ID = "nucarpool-user-id-author";
const AUTHOR_HANDLE = "avery";
const ROWS = DEFAULT_PAGE_SIZE + 1;

/** As every Community page writes it. */
const nextPage = (last: { nextCursor: string | null }) =>
  last.nextCursor ?? undefined;

const build = async () => {
  const posts = new FakePostRepository();
  const comments = new FakeCommentRepository(posts);
  const saves = new FakeSavedPostRepository();
  const profileRepo = new FakeProfileRepository();
  const host = new FakeCommunityHost()
    .withAccount(VIEWER_ID)
    .withAccount(AUTHOR_ID);
  const profiles = asProfileReader(profileRepo);

  // The viewer has a handle, because the saved list and a profile are on the
  // member tier.
  for (const [userId, handle] of [
    [VIEWER_ID, "viewer"],
    [AUTHOR_ID, AUTHOR_HANDLE],
  ] as const) {
    await profileRepo.insert({
      userId,
      handle,
      handleNormalized: handle,
      dateCreated: new Date("2026-01-01T00:00:00.000Z"),
    });
  }

  // Distinct times, so the keyset order is total and the pages are exact.
  for (let index = 0; index < ROWS; index++) {
    const post = await posts.insert({
      authorId: AUTHOR_ID,
      categoryId: "cat-parking",
      title: `Parking deck rates, week ${index}`,
      content: "Anyone know what the deck costs now?",
      dateCreated: new Date(Date.UTC(2026, 1, 1, 0, index)),
    });
    await saves.insert({
      userId: VIEWER_ID,
      postId: post.id,
      dateCreated: new Date(Date.UTC(2026, 1, 2, 0, index)),
    });
  }
  const thread = posts.rows[0]!;
  for (let index = 0; index < ROWS; index++) {
    await comments.insert({
      postId: thread.id,
      authorId: AUTHOR_ID,
      content: `Reply ${index}`,
      dateCreated: new Date(Date.UTC(2026, 1, 3, 0, index)),
    });
  }

  const postService = new PostService(
    posts,
    FakeCategoryRepository.withDefaults(),
    profiles,
    host,
    undefined,
    saves,
  );
  const community: Pick<
    CommunityServices,
    "profiles" | "posts" | "comments" | "saved" | "budgets"
  > = {
    profiles: new ProfileService(profileRepo, host),
    posts: postService,
    comments: new CommentService(comments, posts, profiles, host),
    saved: new SavedPostService(saves, posts, postService, host),
    budgets: new BudgetService(new FakeBudgetRepository(), host),
  };
  const ctx = {
    session: { user: { id: VIEWER_ID, permission: "USER" } },
    community,
  } as unknown as Context;

  return { ctx, threadId: thread.id };
};

/** The rows on each page, whatever the list calls them. */
const rowCounts = (pages: unknown[], key: string) =>
  (pages as Record<string, unknown[]>[]).map((page) => page[key]!.length);

/**
 * Fetches two pages and asserts what was sent for each: the page's own input
 * and `direction` on both, `cursor` only on the second, as the integration
 * builds them today.
 */
const expectTwoPages = async (
  input: object,
  rowsKey: string,
  options: (
    trpc: Parameters<
      Parameters<
        typeof sendInfiniteQueryPages<typeof communityRouter>
      >[0]["build"]
    >[0],
  ) => object,
) => {
  const { ctx } = await build();
  const { sent, data } = await sendInfiniteQueryPages({
    router: communityRouter,
    ctx,
    build: options,
    pages: 2,
  });

  const firstPage = data.pages[0] as { nextCursor: string | null };
  expect(firstPage.nextCursor).toEqual(expect.any(String));
  expect(sent).toEqual([
    { ...input, direction: "forward" },
    { ...input, cursor: firstPage.nextCursor, direction: "forward" },
  ]);
  expect(rowCounts(data.pages, rowsKey)).toEqual([DEFAULT_PAGE_SIZE, 1]);
};

describe("posts.list's input on the wire", () => {
  // The feed sends a category only when one is chosen.
  it.each([
    ["the whole feed", { sort: "new" as const }],
    ["one category", { categorySlug: "parking", sort: "new" as const }],
  ])(
    "accepts both pages sent for the feed's call, for %s",
    async (_label, input) => {
      await expectTwoPages(input, "posts", (trpc) =>
        trpc.posts.list.infiniteQueryOptions(input, {
          getNextPageParam: nextPage,
        }),
      );
    },
  );

  it("accepts both pages sent for the search page's call", async () => {
    const input = { search: "parking", sort: "new" as const };
    await expectTwoPages(input, "posts", (trpc) =>
      trpc.posts.list.infiniteQueryOptions(input, {
        getNextPageParam: nextPage,
      }),
    );
  });
});

describe("comments.list's input on the wire", () => {
  it("accepts both pages sent for the thread's call", async () => {
    const { threadId } = await build();
    const input = { postId: threadId };
    await expectTwoPages(input, "comments", (trpc) =>
      trpc.comments.list.infiniteQueryOptions(input, {
        getNextPageParam: nextPage,
      }),
    );
  });
});

describe("saved.list's input on the wire", () => {
  it("accepts both pages sent for the saved page's call", async () => {
    await expectTwoPages({}, "posts", (trpc) =>
      trpc.saved.list.infiniteQueryOptions({}, { getNextPageParam: nextPage }),
    );
  });
});

describe("profiles.posts' input on the wire", () => {
  it("accepts both pages sent for the profile page's call", async () => {
    const input = { handle: AUTHOR_HANDLE };
    await expectTwoPages(input, "posts", (trpc) =>
      trpc.profiles.posts.infiniteQueryOptions(input, {
        getNextPageParam: nextPage,
      }),
    );
  });
});
