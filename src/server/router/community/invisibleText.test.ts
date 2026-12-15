import type { CommunityServices } from "../../community/composition";
import { BudgetService } from "../../community/budget/service";
import { CommentService, PostService } from "../../community/content/service";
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
import type { Context } from "../context";
import { communityRouter } from "./index";

/**
 * Invisible-only text, refused through the real procedures (SCRUM-864).
 *
 * `shared/text.test.ts` pins the rule. This pins that every write path reaches
 * it and that the refusal arrives as `BAD_REQUEST` with the field's own
 * sentence, not as a stored blank post. Before the fix, each `BAD_REQUEST`
 * below was a 200, and the post rendered as a title link 0px wide.
 *
 * Characters are escapes, because written literally they are invisible here
 * too: U+200B zero-width space, U+3164 Hangul filler, U+2800 Braille blank.
 */
const ZWSP = "\u200B";
const INVISIBLE = "\u200B\u3164\u2800";

const MEMBER_ID = "member-user";

const contextFor = async () => {
  const posts = new FakePostRepository();
  const comments = new FakeCommentRepository(posts);
  const categories = FakeCategoryRepository.withDefaults();
  const profileRepo = new FakeProfileRepository();
  // In good standing, so the member tier's standing check passes and every
  // refusal below is the text rule's.
  const host = new FakeCommunityHost().withAccount(MEMBER_ID);

  await profileRepo.insert({
    userId: MEMBER_ID,
    handle: "GarageGuru",
    handleNormalized: "garageguru",
    dateCreated: new Date("2026-01-01T00:00:00.000Z"),
  });

  const post = await posts.insert({
    authorId: MEMBER_ID,
    categoryId: "cat-parking",
    title: "Parking deck rates",
    content: "Anyone know what the deck costs now?",
    dateCreated: new Date("2026-02-01T00:00:00.000Z"),
  });
  const comment = await comments.insert({
    postId: post.id,
    authorId: MEMBER_ID,
    content: "It went up in September.",
    dateCreated: new Date("2026-02-02T00:00:00.000Z"),
  });

  const profiles = asProfileReader(profileRepo);
  const community: Pick<
    CommunityServices,
    "profiles" | "posts" | "comments" | "budgets"
  > = {
    profiles: new ProfileService(profileRepo, host),
    posts: new PostService(posts, categories, profiles, host),
    comments: new CommentService(comments, posts, profiles, host),
    budgets: new BudgetService(new FakeBudgetRepository(), host),
  };

  const ctx = {
    session: { user: { id: MEMBER_ID, permission: "USER" } },
    community,
  } as unknown as Context;

  return {
    caller: communityRouter.createCaller(ctx),
    posts,
    comments,
    postId: post.id,
    commentId: comment!.id,
  };
};

describe("invisible-only text is refused as empty", () => {
  it("posts.create refuses an invisible title, and writes nothing", async () => {
    const { caller, posts } = await contextFor();
    const before = posts.rows.length;

    await expect(
      caller.posts.create({
        categorySlug: "parking",
        title: INVISIBLE,
        content: "A real body.",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Title can't be empty.",
    });
    expect(posts.rows).toHaveLength(before);
  });

  it("posts.create refuses an invisible body", async () => {
    const { caller } = await contextFor();

    await expect(
      caller.posts.create({
        categorySlug: "parking",
        title: "A real title",
        content: INVISIBLE,
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Post can't be empty.",
    });
  });

  it("posts.edit refuses an invisible title, and leaves the post alone", async () => {
    const { caller, posts, postId } = await contextFor();

    await expect(
      caller.posts.edit({ postId, title: ZWSP, content: "Edited body." }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(posts.rows[0]!.title).toBe("Parking deck rates");
  });

  it("comments.create refuses a reply that is one zero-width space", async () => {
    const { caller, postId } = await contextFor();

    await expect(
      caller.comments.create({ postId, content: ZWSP }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("comments.edit refuses an invisible reply, and leaves the reply alone", async () => {
    const { caller, comments, commentId } = await contextFor();

    await expect(
      caller.comments.edit({ commentId, content: INVISIBLE }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(comments.rows[0]!.content).toBe("It went up in September.");
  });
});

describe("visible text with invisible characters in it", () => {
  it("is accepted and stored as typed, joiner included", async () => {
    const { caller, posts } = await contextFor();
    const title = "Coding on the commuter rail \u{1F469}\u200D\u{1F4BB}";

    await caller.posts.create({
      categorySlug: "parking",
      title,
      content: "Seats by the outlets.",
    });

    expect(posts.rows.at(-1)!.title).toBe(title);
  });
});

describe("the duplicate guard", () => {
  it("refuses a repost that differs only by an appended zero-width space", async () => {
    const { caller } = await contextFor();
    const content = "Cheap garage on Ruggles";

    await caller.posts.create({ categorySlug: "parking", title: "A", content });

    await expect(
      caller.posts.create({
        categorySlug: "parking",
        title: "B",
        content: content + ZWSP,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
});
