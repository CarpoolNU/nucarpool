import { integrationPrisma } from "../src/testing/integrationDatabase";
import {
  seedCategory,
  seedMember,
  seedPost,
} from "../src/server/community/testing/dbFixtures";
import {
  ORPHAN_CHECKS,
  prismaCounterStore,
} from "./reconcile-community-counters";
import {
  contentCutoff,
  prismaPurgeStore,
  purgeCommunity,
} from "./purge-community-content";

/**
 * The Community retention purge against real MySQL (SCRUM-790).
 *
 * The unit suite drives the run against an in-memory store. Only MySQL can
 * show that the deletes go children-before-parent and leave **no orphan** —
 * proven here with the reconciliation script's own sweep, every check of it —
 * that a report on a comment holds its whole post back, that a report survives
 * the content it describes with its snapshot intact, that the locked re-check
 * reads the current state rather than the plan's, and that budget rows are
 * judged by their own action's window length.
 *
 * **Needs a real MySQL** and runs only through `yarn test:db`. Every table is
 * truncated before each test.
 */

const prisma = integrationPrisma();
const silent = () => {};
const NOW = new Date("2026-12-14T12:00:00.000Z");
const OLD = new Date("2026-06-01T12:00:00.000Z");
const RECENT = new Date("2026-12-01T12:00:00.000Z");

const ids = async (rows: Promise<{ id: string }[]>) =>
  (await rows).map((row) => row.id).sort();

/**
 * Seeds, through Prisma:
 *
 *   - `doomed`: deleted long ago, with a live comment by someone else, a
 *     deleted comment, two votes and a save. All of it goes.
 *   - `heldByComment`: deleted long ago, but one of its comments is under an
 *     OPEN report — so the post and every comment on it stay.
 *   - `resolvedLongAgo`: deleted long ago, its only report resolved before the
 *     window. It goes, and the report stays, snapshot and all.
 *   - `fresh`: deleted inside the window. `hidden`: hidden but not deleted,
 *     which §9.4 sets no window for. `live`: neither.
 *   - on `live`: a comment deleted long ago (goes), one deleted inside the
 *     window (stays), and one resolved within the window (stays).
 */
const seedScenario = async () => {
  const category = await seedCategory(prisma);
  const { user: author } = await seedMember(prisma);
  const { user: other } = await seedMember(prisma);
  const post = (deletedAt: Date | null, hiddenAt: Date | null = null) =>
    seedPost(prisma, {
      authorId: author.id,
      categoryId: category.id,
      deletedAt,
      hiddenAt,
    });
  const comment = (postId: string, deletedAt: Date | null) =>
    prisma.communityComment.create({
      data: { postId, authorId: other.id, content: "reply", deletedAt },
    });
  const report = (
    targetType: "POST" | "COMMENT",
    targetId: string,
    status: "OPEN" | "REVIEWED" | "DISMISSED",
    dateModified: Date,
  ) =>
    prisma.communityReport.create({
      data: {
        reporterId: other.id,
        reportedUserId: author.id,
        targetType,
        targetId,
        reason: "SPAM",
        contentSnapshot: `snapshot of ${targetId}`,
        status,
        dateModified,
      },
    });

  const doomed = await post(OLD);
  await comment(doomed.id, null);
  await comment(doomed.id, OLD);
  await prisma.communityPostVote.createMany({
    data: [
      { userId: author.id, postId: doomed.id },
      { userId: other.id, postId: doomed.id },
    ],
  });
  await prisma.communitySavedPost.create({
    data: { userId: other.id, postId: doomed.id },
  });

  const heldByComment = await post(OLD);
  const reportedComment = await comment(heldByComment.id, null);
  await report("COMMENT", reportedComment.id, "OPEN", OLD);

  const resolvedLongAgo = await post(OLD);
  const oldReport = await report("POST", resolvedLongAgo.id, "REVIEWED", OLD);

  const fresh = await post(RECENT);
  const hidden = await post(null, OLD);
  const live = await post(null);
  const oldComment = await comment(live.id, OLD);
  const freshComment = await comment(live.id, RECENT);
  const resolvedComment = await comment(live.id, OLD);
  await report("COMMENT", resolvedComment.id, "DISMISSED", RECENT);

  return {
    doomed,
    heldByComment,
    resolvedLongAgo,
    oldReport,
    fresh,
    hidden,
    live,
    oldComment,
    freshComment,
    resolvedComment,
    reportedComment,
  };
};

const snapshot = async () => ({
  posts: await ids(prisma.communityPost.findMany({ select: { id: true } })),
  comments: await ids(
    prisma.communityComment.findMany({ select: { id: true } }),
  ),
  votes: await prisma.communityPostVote.count(),
  saves: await prisma.communitySavedPost.count(),
  reports: await prisma.communityReport.count(),
  budget: await prisma.communityActionBudget.count(),
});

describe("purging against MySQL", () => {
  it("lists candidates on a dry run and deletes nothing", async () => {
    const scenario = await seedScenario();
    const before = await snapshot();

    const result = await purgeCommunity(
      prismaPurgeStore(prisma),
      { apply: false, max: 500 },
      NOW,
      silent,
    );

    expect(result.plan.posts.map((p) => p.id).sort()).toEqual(
      [scenario.doomed.id, scenario.resolvedLongAgo.id].sort(),
    );
    expect(
      result.plan.posts.find((p) => p.id === scenario.doomed.id)?.children,
    ).toEqual({
      community_post_vote: 2,
      community_saved_post: 1,
      community_comment: 2,
    });
    expect(result.plan.comments.map((c) => c.id)).toEqual([
      scenario.oldComment.id,
    ]);
    expect(result.plan.heldPosts).toEqual([
      {
        item: expect.objectContaining({ id: scenario.heldByComment.id }),
        reason: "open-report",
      },
    ]);
    expect(result.plan.heldComments).toEqual([
      {
        item: expect.objectContaining({ id: scenario.resolvedComment.id }),
        reason: "recently-resolved-report",
      },
    ]);
    expect(await snapshot()).toEqual(before);
  });

  it("deletes children before parents and leaves no orphan", async () => {
    const scenario = await seedScenario();

    const result = await purgeCommunity(
      prismaPurgeStore(prisma),
      { apply: true, max: 500 },
      NOW,
      silent,
    );

    expect(result.skipped).toEqual([]);
    expect(result.childRows).toEqual({
      community_post_vote: 2,
      community_saved_post: 1,
      community_comment: 2,
    });
    expect(result.afterwards?.posts).toEqual([]);
    expect(result.afterwards?.comments).toEqual([]);

    const after = await snapshot();
    expect(after.posts).toEqual(
      [
        scenario.heldByComment.id,
        scenario.fresh.id,
        scenario.hidden.id,
        scenario.live.id,
      ].sort(),
    );
    expect(after.comments).toEqual(
      [
        scenario.reportedComment.id,
        scenario.freshComment.id,
        scenario.resolvedComment.id,
      ].sort(),
    );
    expect(after.votes).toBe(0);
    expect(after.saves).toBe(0);

    // Every report survives, and the one whose target is gone keeps the
    // evidence it was filed to preserve.
    expect(after.reports).toBe(3);
    expect(
      await prisma.communityReport.findUnique({
        where: { id: scenario.oldReport.id },
        select: { contentSnapshot: true },
      }),
    ).toEqual({
      contentSnapshot: `snapshot of ${scenario.resolvedLongAgo.id}`,
    });

    const sweep = prismaCounterStore(prisma);
    for (const check of ORPHAN_CHECKS) {
      expect({
        check: check.name,
        orphans: await sweep.findOrphans(check),
      }).toEqual({ check: check.name, orphans: [] });
    }

    const again = await purgeCommunity(
      prismaPurgeStore(prisma),
      { apply: true, max: 500 },
      NOW,
      silent,
    );
    expect(again.plan.posts).toEqual([]);
    expect(again.plan.comments).toEqual([]);
    expect(await snapshot()).toEqual(after);
  });

  it("re-checks under lock, so a report filed after the plan holds the post", async () => {
    const scenario = await seedScenario();
    const store = prismaPurgeStore(prisma);
    const cutoff = contentCutoff(NOW);
    const [comment] = await prisma.communityComment.findMany({
      where: { postId: scenario.doomed.id, deletedAt: null },
    });
    const { user: reporter } = await seedMember(prisma);
    await prisma.communityReport.create({
      data: {
        reporterId: reporter.id,
        reportedUserId: comment.authorId,
        targetType: "COMMENT",
        targetId: comment.id,
        reason: "HARASSMENT",
      },
    });

    expect(await store.purgePost(scenario.doomed.id, cutoff)).toEqual({
      purged: false,
      reason: "open-report",
    });
    expect(
      await prisma.communityComment.count({
        where: { postId: scenario.doomed.id },
      }),
    ).toBe(2);
    expect(
      await prisma.communityPostVote.count({
        where: { postId: scenario.doomed.id },
      }),
    ).toBe(2);
  });

  it("refuses a post that is no longer deleted past the window", async () => {
    const scenario = await seedScenario();
    const store = prismaPurgeStore(prisma);
    const cutoff = contentCutoff(NOW);

    expect(await store.purgePost(scenario.live.id, cutoff)).toEqual({
      purged: false,
      reason: "not-deleted",
    });
    expect(await store.purgePost(scenario.fresh.id, cutoff)).toEqual({
      purged: false,
      reason: "inside-window",
    });
    expect(await store.purgeComment("no-such-comment", cutoff)).toEqual({
      purged: false,
      reason: "gone",
    });
  });

  it("clears budget rows by each action's own window length", async () => {
    const { user } = await seedMember(prisma);
    await prisma.communityActionBudget.createMany({
      data: [
        // Hour bucket that ended 2026-12-13T10:00, more than a day ago: goes.
        {
          userId: user.id,
          action: "VOTE",
          windowStart: new Date("2026-12-13T09:00:00.000Z"),
          count: 3,
        },
        // Hour bucket that ended exactly a day ago: stays.
        {
          userId: user.id,
          action: "VOTE",
          windowStart: new Date("2026-12-13T11:00:00.000Z"),
          count: 1,
        },
        // The current hour: stays.
        {
          userId: user.id,
          action: "VOTE",
          windowStart: new Date("2026-12-14T12:00:00.000Z"),
          count: 1,
        },
        // Day bucket that ended 2026-12-12T00:00: goes.
        {
          userId: user.id,
          action: "REPORT_CREATE",
          windowStart: new Date("2026-12-11T00:00:00.000Z"),
          count: 2,
        },
        // Day bucket that ended 2026-12-14T00:00, twelve hours ago: stays.
        // An hour-long reading would have cleared it.
        {
          userId: user.id,
          action: "REPORT_CREATE",
          windowStart: new Date("2026-12-13T00:00:00.000Z"),
          count: 2,
        },
      ],
    });

    const result = await purgeCommunity(
      prismaPurgeStore(prisma),
      { apply: true, max: 500 },
      NOW,
      silent,
    );

    expect(result.budgetDeleted).toBe(2);
    const left = await prisma.communityActionBudget.findMany({
      select: { action: true, windowStart: true },
    });
    expect(
      left
        .map((row) => `${row.action} ${row.windowStart.toISOString()}`)
        .sort(),
    ).toEqual([
      "REPORT_CREATE 2026-12-13T00:00:00.000Z",
      "VOTE 2026-12-13T11:00:00.000Z",
      "VOTE 2026-12-14T12:00:00.000Z",
    ]);
  });
});
