import { integrationPrisma } from "../src/testing/integrationDatabase";
import { communityServicesFor } from "../src/server/communityHost";
import { COMMUNITY_AUTOHIDE_REPORTERS } from "../src/server/community/moderation/domain/autoHide";
import {
  seedCategory,
  seedMember,
  seedPost,
  seedProfile,
  seedUser,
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
 * The Community retention purge against real MySQL (SCRUM-790, SCRUM-869).
 *
 * The unit suite drives the run against an in-memory store. Only MySQL can
 * show that the deletes go children-before-parent and leave **no orphan** —
 * proven here with the reconciliation script's own sweep, every check of it —
 * that a report on a comment holds its whole post back, that a report inside
 * its own window survives the content it describes with its snapshot intact,
 * that hidden content is purged on the same clock as deleted content, that an
 * expired report is deleted or cleared by whether its target still exists,
 * that a cleared dismissal still vetoes the auto-hide, that the locked
 * re-check reads the current state rather than the plan's, and that budget
 * rows are judged by their own action's window length.
 *
 * **Needs a real MySQL** and runs only through `yarn test:db`. Every table is
 * truncated before each test.
 */

const prisma = integrationPrisma();
const silent = () => {};
const NOW = new Date("2026-12-14T12:00:00.000Z");
const OLD = new Date("2026-06-01T12:00:00.000Z");
const RECENT = new Date("2026-12-01T12:00:00.000Z");
/** More than twelve months before {@link NOW}: past the report window. */
const ANCIENT = new Date("2025-06-01T12:00:00.000Z");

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
 *   - `fresh`: deleted inside the window. `live`: neither deleted nor hidden.
 *   - `hidden`: hidden long ago and never deleted. It goes (SCRUM-869).
 *   - `hiddenHeld`: hidden long ago, but its report was resolved within the
 *     window. It stays.
 *   - on `live`: a comment deleted long ago (goes), one hidden long ago
 *     (goes), one deleted inside the window (stays), one resolved within the
 *     window (stays), and a live one.
 *   - three reports past the twelve-month window: a `REVIEWED` one on a
 *     target long since purged (deleted), a `DISMISSED` one on `live` with
 *     its message and note (cleared, row kept), and an `OPEN` one on the live
 *     comment (held).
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
  const comment = (
    postId: string,
    deletedAt: Date | null,
    hiddenAt: Date | null = null,
  ) =>
    prisma.communityComment.create({
      data: {
        postId,
        authorId: other.id,
        content: "reply",
        deletedAt,
        hiddenAt,
      },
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
        message: `message about ${targetId}`,
        contentSnapshot: `snapshot of ${targetId}`,
        reviewNote: status === "OPEN" ? null : `note on ${targetId}`,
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
  const hiddenHeld = await post(null, OLD);
  await report("POST", hiddenHeld.id, "REVIEWED", RECENT);
  const live = await post(null);
  const oldComment = await comment(live.id, OLD);
  const hiddenComment = await comment(live.id, null, OLD);
  const freshComment = await comment(live.id, RECENT);
  const resolvedComment = await comment(live.id, OLD);
  await report("COMMENT", resolvedComment.id, "DISMISSED", RECENT);
  const liveComment = await comment(live.id, null);

  const expiredGone = await report(
    "POST",
    "purged-long-ago",
    "REVIEWED",
    ANCIENT,
  );
  const expiredLive = await report("POST", live.id, "DISMISSED", ANCIENT);
  const staleOpen = await report("COMMENT", liveComment.id, "OPEN", ANCIENT);

  return {
    doomed,
    heldByComment,
    resolvedLongAgo,
    oldReport,
    fresh,
    hidden,
    hiddenHeld,
    live,
    oldComment,
    hiddenComment,
    freshComment,
    resolvedComment,
    liveComment,
    reportedComment,
    expiredGone,
    expiredLive,
    staleOpen,
  };
};

/** Every OPEN report whose target no longer has a row. Must be empty. */
const openReportsOnPurgedTargets = async () => {
  const open = await prisma.communityReport.findMany({
    where: { status: "OPEN" },
    select: { id: true, targetType: true, targetId: true },
  });
  const dangling: string[] = [];
  for (const report of open) {
    const exists =
      report.targetType === "POST"
        ? await prisma.communityPost.count({ where: { id: report.targetId } })
        : await prisma.communityComment.count({
            where: { id: report.targetId },
          });
    if (exists === 0) {
      dangling.push(report.id);
    }
  }
  return dangling;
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
      [
        scenario.doomed.id,
        scenario.resolvedLongAgo.id,
        scenario.hidden.id,
      ].sort(),
    );
    expect(
      result.plan.posts.find((p) => p.id === scenario.doomed.id)?.children,
    ).toEqual({
      community_post_vote: 2,
      community_saved_post: 1,
      community_comment: 2,
    });
    expect(result.plan.comments.map((c) => c.id).sort()).toEqual(
      [scenario.oldComment.id, scenario.hiddenComment.id].sort(),
    );
    expect(
      result.plan.heldPosts
        .map(({ item, reason }) => ({ id: item.id, reason }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    ).toEqual(
      [
        { id: scenario.heldByComment.id, reason: "open-report" },
        { id: scenario.hiddenHeld.id, reason: "recently-resolved-report" },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    );
    expect(result.plan.heldComments).toEqual([
      {
        item: expect.objectContaining({ id: scenario.resolvedComment.id }),
        reason: "recently-resolved-report",
      },
    ]);
    expect(result.reports.delete.map((r) => r.id)).toEqual([
      scenario.expiredGone.id,
    ]);
    expect(result.reports.clear.map((r) => r.id)).toEqual([
      scenario.expiredLive.id,
    ]);
    expect(result.reports.held).toEqual([
      {
        item: expect.objectContaining({ id: scenario.staleOpen.id }),
        reason: "open-report",
      },
    ]);
    expect(await snapshot()).toEqual(before);
    expect(
      await prisma.communityReport.findUnique({
        where: { id: scenario.expiredLive.id },
        select: { message: true, contentSnapshot: true, reviewNote: true },
      }),
    ).toEqual({
      message: `message about ${scenario.live.id}`,
      contentSnapshot: `snapshot of ${scenario.live.id}`,
      reviewNote: `note on ${scenario.live.id}`,
    });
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
        scenario.hiddenHeld.id,
        scenario.live.id,
      ].sort(),
    );
    expect(after.comments).toEqual(
      [
        scenario.reportedComment.id,
        scenario.freshComment.id,
        scenario.resolvedComment.id,
        scenario.liveComment.id,
      ].sort(),
    );
    expect(after.votes).toBe(0);
    expect(after.saves).toBe(0);

    // Every report inside its window survives, and the one whose target is
    // gone keeps the evidence it was filed to preserve.
    expect(
      await prisma.communityReport.findUnique({
        where: { id: scenario.oldReport.id },
        select: { contentSnapshot: true },
      }),
    ).toEqual({
      contentSnapshot: `snapshot of ${scenario.resolvedLongAgo.id}`,
    });

    // Past the report window: deleted when the target is gone, cleared with
    // its row, status and resolution time kept when the target is live, and
    // held when open.
    expect(result.deletedReports).toEqual([scenario.expiredGone.id]);
    expect(result.clearedReports).toEqual([scenario.expiredLive.id]);
    expect(after.reports).toBe(6);
    expect(
      await prisma.communityReport.findUnique({
        where: { id: scenario.expiredGone.id },
      }),
    ).toBeNull();
    expect(
      await prisma.communityReport.findUnique({
        where: { id: scenario.expiredLive.id },
        select: {
          status: true,
          dateModified: true,
          message: true,
          contentSnapshot: true,
          reviewNote: true,
        },
      }),
    ).toEqual({
      status: "DISMISSED",
      dateModified: ANCIENT,
      message: null,
      contentSnapshot: null,
      reviewNote: null,
    });
    expect(
      await prisma.communityReport.findUnique({
        where: { id: scenario.staleOpen.id },
        select: { status: true, contentSnapshot: true },
      }),
    ).toEqual({
      status: "OPEN",
      contentSnapshot: `snapshot of ${scenario.liveComment.id}`,
    });
    expect(await openReportsOnPurgedTargets()).toEqual([]);
    expect(result.reportsAfterwards?.delete).toEqual([]);
    expect(result.reportsAfterwards?.clear).toEqual([]);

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
    expect(again.reports.delete).toEqual([]);
    expect(again.reports.clear).toEqual([]);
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

  it("refuses a post that is no longer removed past the window", async () => {
    const scenario = await seedScenario();
    const store = prismaPurgeStore(prisma);
    const cutoff = contentCutoff(NOW);

    expect(await store.purgePost(scenario.live.id, cutoff)).toEqual({
      purged: false,
      reason: "not-removed",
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

  it("re-checks under lock, so content restored after the plan is kept", async () => {
    const scenario = await seedScenario();
    const store = prismaPurgeStore(prisma);
    const cutoff = contentCutoff(NOW);
    // A moderator's dismissal restores a hidden post by clearing `hiddenAt`.
    await prisma.communityPost.update({
      where: { id: scenario.hidden.id },
      data: { hiddenAt: null },
    });

    expect(await store.purgePost(scenario.hidden.id, cutoff)).toEqual({
      purged: false,
      reason: "not-removed",
    });
    expect(
      await prisma.communityPost.count({ where: { id: scenario.hidden.id } }),
    ).toBe(1);
  });

  it("deletes, rather than clears, an expired report whose target the same run purged", async () => {
    const scenario = await seedScenario();
    const { user: reporter } = await seedMember(prisma);
    const onDoomed = await prisma.communityReport.create({
      data: {
        reporterId: reporter.id,
        reportedUserId: scenario.doomed.authorId,
        targetType: "POST",
        targetId: scenario.doomed.id,
        reason: "SPAM",
        contentSnapshot: "snapshot",
        status: "DISMISSED",
        dateModified: ANCIENT,
      },
    });

    const result = await purgeCommunity(
      prismaPurgeStore(prisma),
      { apply: true, max: 500 },
      NOW,
      silent,
    );

    // Planned while the post existed, so as a clear; the post went first.
    expect(result.reports.clear.map((r) => r.id)).toContain(onDoomed.id);
    expect(result.deletedReports).toContain(onDoomed.id);
    expect(
      await prisma.communityReport.findUnique({ where: { id: onDoomed.id } }),
    ).toBeNull();
  });

  it("keeps the dismissal veto after a dismissed report is cleared", async () => {
    // The trap SCRUM-869 names: `shouldAutoHide` refuses to hide a target
    // with a DISMISSED report. Clearing must leave that veto standing, so
    // fresh reporters still cannot auto-hide content a moderator kept up.
    const services = () => communityServicesFor(prisma, true);
    const author = await seedUser(prisma);
    const category = await seedCategory(prisma);
    const target = await seedPost(prisma, {
      authorId: author.id,
      categoryId: category.id,
    });
    const asMember = async () => {
      const { user, profile } = await seedMember(prisma);
      return {
        kind: "member" as const,
        userId: user.id,
        profile: { id: profile.id, handle: profile.handle },
      };
    };
    const moderatorUser = await seedUser(prisma, { permission: "ADMIN" });
    const moderatorProfile = await seedProfile(prisma, {
      userId: moderatorUser.id,
    });
    const moderator = {
      kind: "moderator" as const,
      userId: moderatorUser.id,
      profile: { id: moderatorProfile.id, handle: moderatorProfile.handle },
    };

    const first = await asMember();
    await services().reports.create(first, {
      targetType: "POST",
      targetId: target.id,
      reason: "HARASSMENT",
      message: "first report",
    });
    const filed = await prisma.communityReport.findFirstOrThrow({
      where: { targetId: target.id },
    });
    await services().moderation.review(moderator, {
      reportId: filed.id,
      action: "DISMISS",
      note: "Looked at it; it stays up.",
    });
    // Age the dismissal past the report window.
    await prisma.$executeRaw`
      UPDATE \`community_report\` SET \`date_modified\` = ${ANCIENT}
       WHERE \`id\` = ${filed.id}`;

    const result = await purgeCommunity(
      prismaPurgeStore(prisma),
      { apply: true, max: 500 },
      NOW,
      silent,
    );
    expect(result.clearedReports).toEqual([filed.id]);
    expect(
      await prisma.communityReport.findUnique({
        where: { id: filed.id },
        select: {
          status: true,
          message: true,
          contentSnapshot: true,
          reviewNote: true,
        },
      }),
    ).toEqual({
      status: "DISMISSED",
      message: null,
      contentSnapshot: null,
      reviewNote: null,
    });

    for (let n = 0; n < COMMUNITY_AUTOHIDE_REPORTERS; n += 1) {
      await services().reports.create(await asMember(), {
        targetType: "POST",
        targetId: target.id,
        reason: "HARASSMENT",
      });
    }

    expect(
      await prisma.communityReport.count({
        where: { targetId: target.id, status: "OPEN" },
      }),
    ).toBe(COMMUNITY_AUTOHIDE_REPORTERS);
    expect(
      (
        await prisma.communityPost.findUniqueOrThrow({
          where: { id: target.id },
          select: { hiddenAt: true },
        })
      ).hiddenAt,
    ).toBeNull();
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
