import type { CommunityActor, Member, Moderator } from "../actor";
import { FakeCommunityHost } from "../host/fakeHost";
import { asProfileReader } from "../identity/service";
import type { ProfileReader } from "../identity/ports";
import { FakeProfileRepository } from "../testing/fakeProfileRepository";
import { FakeCommentRepository } from "../testing/fakeCommentRepository";
import {
  FakeCategoryRepository,
  FakePostRepository,
} from "../testing/fakeContentRepositories";
import { ContentUnavailableError, NotModeratorError } from "../shared/errors";
import { ModeratorThreadService } from "./moderatorThread";
import { CommentService, PostService } from "./service";

const AUTHOR: Member = {
  kind: "member",
  userId: "user-1",
  profile: { id: "p1", handle: "HuskyCommuter" },
};
const REPLIER: Member = {
  kind: "member",
  userId: "user-2",
  profile: { id: "p2", handle: "Parker" },
};
const MODERATOR: Moderator = {
  kind: "moderator",
  userId: "mod-1",
  profile: { id: "p9", handle: "ModOnDuty" },
};
const STUDENT: CommunityActor = { kind: "student", userId: "user-9" };

const AT = (iso: string) => new Date(iso);

const build = async (options: { profiles?: ProfileReader } = {}) => {
  const posts = new FakePostRepository();
  const comments = new FakeCommentRepository(posts);
  const categories = FakeCategoryRepository.withDefaults();
  const profileRepo = new FakeProfileRepository();
  const host = new FakeCommunityHost();

  for (const member of [AUTHOR, REPLIER, MODERATOR]) {
    await profileRepo.insert({
      userId: member.userId,
      handle: member.profile.handle,
      handleNormalized: member.profile.handle.toLowerCase(),
      dateCreated: AT("2026-01-01T00:00:00.000Z"),
    });
  }

  const post = await posts.insert({
    authorId: AUTHOR.userId,
    categoryId: "cat-parking",
    title: "Best lot near ISEC?",
    content: "Under $10 a day ideally.",
    dateCreated: AT("2026-02-01T00:00:00.000Z"),
  });

  const reply = async (content: string, minute: number, author = REPLIER) =>
    (await comments.insert({
      postId: post.id,
      authorId: author.userId,
      content,
      dateCreated: AT(
        `2026-02-01T00:${String(minute).padStart(2, "0")}:00.000Z`,
      ),
    }))!;

  const profiles = options.profiles ?? asProfileReader(profileRepo);
  return {
    posts,
    comments,
    host,
    post,
    reply,
    service: new ModeratorThreadService(
      posts,
      comments,
      categories,
      profiles,
      host,
    ),
    studentPosts: new PostService(posts, categories, profiles, host),
    studentComments: new CommentService(comments, posts, profiles, host),
  };
};

describe("ModeratorThreadService.read", () => {
  describe("the post", () => {
    it("shows a hidden post to a moderator, marked as hidden", async () => {
      const { service, posts, post } = await build();
      await posts.hide(post.id, AT("2026-02-02T00:00:00.000Z"));

      const thread = await service.read(MODERATOR, { postId: post.id });

      expect(thread.post).toMatchObject({
        id: post.id,
        title: "Best lot near ISEC?",
        content: "Under $10 a day ideally.",
        categoryName: "Parking",
        author: { handle: "HuskyCommuter" },
        hidden: true,
      });
    });

    it("marks a visible post as not hidden", async () => {
      const { service, post } = await build();

      const thread = await service.read(MODERATOR, { postId: post.id });

      expect(thread.post.hidden).toBe(false);
    });

    it("still refuses a post its author deleted, and writes no audit entry", async () => {
      const { service, posts, post, host } = await build();
      await posts.softDeleteByAuthor({
        postId: post.id,
        authorId: AUTHOR.userId,
        deletedAt: AT("2026-02-02T00:00:00.000Z"),
      });

      await expect(
        service.read(MODERATOR, { postId: post.id }),
      ).rejects.toBeInstanceOf(ContentUnavailableError);
      expect(host.auditEntries).toEqual([]);
    });

    it("refuses an unknown post id, and writes no audit entry", async () => {
      const { service, host } = await build();

      await expect(
        service.read(MODERATOR, { postId: "post-999" }),
      ).rejects.toBeInstanceOf(ContentUnavailableError);
      expect(host.auditEntries).toEqual([]);
    });

    it("ignores the moderator's own blocks, so a report about someone they blocked can still be judged", async () => {
      const { service, post, host } = await build();
      host.withBlocksFor(MODERATOR.userId, [AUTHOR.userId]);

      const thread = await service.read(MODERATOR, { postId: post.id });

      expect(thread.post.id).toBe(post.id);
    });

    it("carries no author id", async () => {
      const { service, post, reply } = await build();
      await reply("Try the West Village garage.", 1);

      const thread = await service.read(MODERATOR, { postId: post.id });

      expect(thread.post).not.toHaveProperty("authorId");
      expect(thread.comments[0]).not.toHaveProperty("authorId");
    });
  });

  describe("the replies", () => {
    it("includes hidden replies in thread order, each marked", async () => {
      const { service, comments, post, reply } = await build();
      const first = await reply("Try the West Village garage.", 1);
      const second = await reply("Buy my parking pass, DM me", 2);
      const third = await reply("Columbus garage is cheaper.", 3);
      await comments.hide(second.id, AT("2026-02-02T00:00:00.000Z"));

      const thread = await service.read(MODERATOR, { postId: post.id });

      expect(thread.comments.map((c) => [c.id, c.content, c.hidden])).toEqual([
        [first.id, "Try the West Village garage.", false],
        [second.id, "Buy my parking pass, DM me", true],
        [third.id, "Columbus garage is cheaper.", false],
      ]);
      expect(thread.comments[1]!.author).toEqual({ handle: "Parker" });
    });

    it("leaves out replies their authors deleted", async () => {
      const { service, comments, post, reply } = await build();
      const kept = await reply("Try the West Village garage.", 1);
      const gone = await reply("Never mind.", 2);
      await comments.softDeleteByAuthor({
        commentId: gone.id,
        authorId: REPLIER.userId,
        deletedAt: AT("2026-02-02T00:00:00.000Z"),
      });

      const thread = await service.read(MODERATOR, { postId: post.id });

      expect(thread.comments.map((c) => c.id)).toEqual([kept.id]);
    });

    it("includes replies by the moderator's block counterparts", async () => {
      const { service, post, reply, host } = await build();
      host.withBlocksFor(MODERATOR.userId, [REPLIER.userId]);
      const blocked = await reply("Try the West Village garage.", 1);

      const thread = await service.read(MODERATOR, { postId: post.id });

      expect(thread.comments.map((c) => c.id)).toEqual([blocked.id]);
    });

    it("pages oldest first, with a cursor for the rest", async () => {
      const { service, post, reply } = await build();
      const rows = [];
      for (let minute = 1; minute <= 3; minute += 1) {
        rows.push(await reply(`Reply ${minute}`, minute));
      }

      const first = await service.read(MODERATOR, {
        postId: post.id,
        limit: 2,
      });
      expect(first.comments.map((c) => c.id)).toEqual([
        rows[0]!.id,
        rows[1]!.id,
      ]);
      expect(first.nextCursor).not.toBeNull();

      const second = await service.read(MODERATOR, {
        postId: post.id,
        limit: 2,
        cursor: first.nextCursor!,
      });
      expect(second.comments.map((c) => c.id)).toEqual([rows[2]!.id]);
      expect(second.nextCursor).toBeNull();
    });
  });

  describe("the tier", () => {
    it.each<[string, CommunityActor]>([
      ["a student", STUDENT],
      ["a member", AUTHOR],
    ])("refuses %s before reading anything", async (_, actor) => {
      const { service, posts, post, host } = await build();
      await posts.hide(post.id, AT("2026-02-02T00:00:00.000Z"));

      await expect(
        service.read(actor, { postId: post.id }),
      ).rejects.toBeInstanceOf(NotModeratorError);
      expect(host.auditEntries).toEqual([]);
    });
  });

  describe("the audit", () => {
    it("records each read with the hidden content it showed", async () => {
      const { service, posts, comments, post, reply, host } = await build();
      await posts.hide(post.id, AT("2026-02-02T00:00:00.000Z"));
      await reply("Try the West Village garage.", 1);
      const hidden = await reply("Buy my parking pass, DM me", 2);
      await comments.hide(hidden.id, AT("2026-02-02T00:00:00.000Z"));

      await service.read(MODERATOR, { postId: post.id });

      expect(host.auditEntries).toHaveLength(1);
      expect(host.auditEntries[0]).toMatchObject({
        moderatorId: MODERATOR.userId,
        action: "community.moderation.thread",
        targetId: post.id,
      });
      // Exact, not `toMatchObject`: this is the assertion that notices a field
      // being added to what a moderator's access writes down.
      expect(host.auditEntries[0]!.metadata).toEqual({
        postHidden: true,
        hiddenCommentIds: [hidden.id],
      });
    });

    it("audits a read that found nothing hidden too, because the access still happened", async () => {
      const { service, post, host } = await build();

      await service.read(MODERATOR, { postId: post.id });

      expect(host.auditEntries).toHaveLength(1);
      expect(host.auditEntries[0]!.metadata).toEqual({
        postHidden: false,
        hiddenCommentIds: [],
      });
    });

    it("audits every page, since each one shows more of the thread", async () => {
      const { service, post, reply, host } = await build();
      for (let minute = 1; minute <= 3; minute += 1) {
        await reply(`Reply ${minute}`, minute);
      }

      const first = await service.read(MODERATOR, {
        postId: post.id,
        limit: 2,
      });
      await service.read(MODERATOR, {
        postId: post.id,
        limit: 2,
        cursor: first.nextCursor!,
      });

      expect(host.auditEntries).toHaveLength(2);
    });

    it("has already written the audit when the handle lookup throws", async () => {
      const { service, posts, post, host } = await build({
        profiles: {
          findManyByUserIds: async () => {
            throw new Error("profile store down");
          },
          findByHandleNormalized: async () => null,
        },
      });
      await posts.hide(post.id, AT("2026-02-02T00:00:00.000Z"));

      await expect(
        service.read(MODERATOR, { postId: post.id }),
      ).rejects.toThrow("profile store down");

      expect(host.auditEntries).toHaveLength(1);
      expect(host.auditEntries[0]).toMatchObject({
        action: "community.moderation.thread",
        metadata: { postHidden: true },
      });
    });
  });

  /**
   * The student path is untouched: hidden must stay indistinguishable from
   * absent there. These pin it beside the moderator path so a change that
   * merged the two would fail here, in the file that explains why they differ.
   */
  describe("the student path beside it", () => {
    it("still refuses a hidden post through posts.byId, even for a moderator", async () => {
      const { studentPosts, posts, post } = await build();
      await posts.hide(post.id, AT("2026-02-02T00:00:00.000Z"));

      await expect(
        studentPosts.byId(MODERATOR, post.id),
      ).rejects.toBeInstanceOf(ContentUnavailableError);
    });

    it("still leaves a hidden reply out of comments.list, even for a moderator", async () => {
      const { studentComments, comments, post, reply } = await build();
      const kept = await reply("Try the West Village garage.", 1);
      const hidden = await reply("Buy my parking pass, DM me", 2);
      await comments.hide(hidden.id, AT("2026-02-02T00:00:00.000Z"));

      const page = await studentComments.list(MODERATOR, { postId: post.id });

      expect(page.comments.map((c) => c.id)).toEqual([kept.id]);
    });
  });
});
