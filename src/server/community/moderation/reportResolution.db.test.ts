import type { CommunityPost, PrismaClient } from "@prisma/client";
import { integrationPrisma } from "../../../testing/integrationDatabase";
import {
  NucarpoolHostAdapter,
  auditInTransaction,
  communityServicesFor,
} from "../../communityHost";
import type { Moderator } from "../actor";
import {
  prismaReviewTransactions,
  reviewScopeIn,
  type ReviewStore,
  type ReviewTxStore,
} from "../composition";
import {
  PrismaCommentRepository,
  PrismaPostRepository,
  type CommentStore,
  type PostStore,
} from "../content/prismaContentRepositories";
import { ContentTargets } from "../content/targets";
import {
  PrismaProfileRepository,
  type ProfileStore,
} from "../identity/prismaProfileRepository";
import { asProfileReader } from "../identity/service";
import { AlreadyResolvedError } from "../shared/errors";
import {
  seedCategory,
  seedPost,
  seedProfile,
  seedUser,
} from "../testing/dbFixtures";
import { heldWriteRace, sleep, valueOf } from "../testing/heldWriteRace";
import type { ReportStatus, ReviewScope, ReviewTransactions } from "./ports";
import {
  PrismaReportRepository,
  type ReportStore,
} from "./prismaReportRepository";
import { ModerationService } from "./service";

/**
 * Resolving a report, against a real MySQL (SCRUM-774).
 *
 * Two moderators can both read a report as `OPEN` and both call
 * `ModerationService.review`. The service's contract is that exactly one of
 * them wins: the winner's verdict, reviewer and note are what is stored, only
 * the winner acts on the target, and the loser gets `AlreadyResolvedError`.
 * The arbiter is `PrismaReportRepository.resolve`, a write guarded by
 * `status = 'OPEN'`; `resolveSiblings` carries the same guard so that a HIDE
 * sweeping a target's other reports leaves one a second moderator resolved
 * separately alone.
 *
 * `moderationService.test.ts` covers the same contract against
 * `FakeReportRepository`, which checks the guard in the same synchronous step
 * that writes and so cannot fail it. What a fake cannot model is what
 * `relationMode = "prisma"` turns an `updateMany` into: a read of the matching
 * ids, then an update by id alone (SCRUM-559, SCRUM-565, SCRUM-777). Under
 * that shape the guard is checked against a read taken before a competing
 * moderator committed, and both moderators "win".
 *
 * **Two kinds of race, deliberately.** `Promise.all` races drive the service
 * end to end, as two requests would, and are repeated over several fresh
 * reports so one serialised schedule cannot pass them alone; they are
 * realistic but only sometimes reach the window. The **forced** races hold one
 * moderator's resolution applied and uncommitted (`heldWriteRace`) while the
 * other's write queues behind it, which reaches the window every run. The
 * forced races are the ones that decide whether the guard holds.
 *
 * **A review is one transaction (SCRUM-791)**, so two further kinds of test
 * follow the races. Faults are injected after a write has landed inside the
 * review's transaction, and the stored rows must show none of it. And reviews
 * of *different* reports on one target are raced, because those are what a
 * transaction without `lockTarget` deadlocks on.
 *
 * Report rows are seeded directly rather than filed through `ReportService`:
 * filing is `reportFiling.db.test.ts`'s subject, and filing the threshold's
 * worth would auto-hide the target, which several tests here need to control.
 *
 * **Needs a real MySQL** and runs only through `yarn test:db`.
 */

const prisma = integrationPrisma();

const raceBehindHeldWrite = heldWriteRace(prisma);

/** Fresh reports per `Promise.all` race, so one serialised schedule cannot pass it alone. */
const ROUNDS = 4;

type Action = "HIDE" | "DISMISS";

const STATUS_OF: Record<Action, Exclude<ReportStatus, "OPEN">> = {
  HIDE: "REVIEWED",
  DISMISS: "DISMISSED",
};

/** Every pairing of two moderators' decisions on one report. */
const PAIRS: ReadonlyArray<readonly [Action, Action]> = [
  ["HIDE", "HIDE"],
  ["HIDE", "DISMISS"],
  ["DISMISS", "HIDE"],
  ["DISMISS", "DISMISS"],
];

/** One request's services, composed as `createContext` composes them. */
const servicesForRequest = () => communityServicesFor(prisma, true);

/** The repository as `createCommunityServices` builds it, over any client. */
const reportRepositoryIn = (client: PrismaClient) =>
  new PrismaReportRepository(client as unknown as ReportStore);

/**
 * A moderation service over real parts, whose reviews run through
 * `transactions` — so a test can inject a fault into the real transaction, or
 * run a review inside one it holds open.
 */
const moderationWith = (
  client: PrismaClient,
  transactions: ReviewTransactions,
) =>
  new ModerationService(
    reportRepositoryIn(client),
    asProfileReader(
      new PrismaProfileRepository(client as unknown as ProfileStore),
    ),
    new ContentTargets(
      new PrismaPostRepository(client as unknown as PostStore),
      new PrismaCommentRepository(client as unknown as CommentStore),
    ),
    new NucarpoolHostAdapter(client),
    transactions,
  );

/** The production review transaction, with each scope passed through `wrap`. */
const reviewsWith = (
  wrap: (scope: ReviewScope) => ReviewScope,
): ReviewTransactions => {
  const real = prismaReviewTransactions(
    prisma as unknown as ReviewStore,
    auditInTransaction,
  );
  return { run: (work) => real.run((scope) => work(wrap(scope))) };
};

/**
 * Reviews inside a transaction the caller already holds — `heldWriteRace`'s
 * competitor — rather than one of their own.
 */
const reviewsIn = (tx: PrismaClient): ReviewTransactions => ({
  run: (work) =>
    work(reviewScopeIn(tx as unknown as ReviewTxStore, auditInTransaction)),
});

/** A platform admin with a profile, which is what Community calls a moderator. */
const seedModerator = async (): Promise<Moderator> => {
  const user = await seedUser(prisma, { permission: "ADMIN" });
  const profile = await seedProfile(prisma, { userId: user.id });
  return {
    kind: "moderator",
    userId: user.id,
    profile: { id: profile.id, handle: profile.handle },
  };
};

/** A visible post by a third party. */
const seedTargetPost = async (): Promise<CommunityPost> => {
  const author = await seedUser(prisma);
  const category = await seedCategory(prisma);
  return seedPost(prisma, { authorId: author.id, categoryId: category.id });
};

/** `count` open reports on the post, each from a different reporter. */
const seedOpenReports = async (
  post: CommunityPost,
  count: number,
): Promise<string[]> => {
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const reporter = await seedUser(prisma);
    const row = await prisma.communityReport.create({
      data: {
        reporterId: reporter.id,
        reportedUserId: post.authorId,
        targetType: "POST",
        targetId: post.id,
        reason: "HARASSMENT",
        contentSnapshot: post.content,
      },
    });
    ids.push(row.id);
  }
  return ids;
};

/**
 * Hides the post as the threshold would: `hiddenAt` set, no report reviewed.
 *
 * Written directly because the subject here is what a DISMISS does to such a
 * target, not how it came to be hidden.
 */
const autoHide = (post: CommunityPost) =>
  prisma.communityPost.update({
    where: { id: post.id },
    data: { hiddenAt: new Date("2026-11-30T12:00:00.000Z") },
  });

const storedReport = (id: string) =>
  prisma.communityReport.findUniqueOrThrow({
    where: { id },
    select: { status: true, reviewedById: true, reviewNote: true },
  });

const isHidden = async (post: CommunityPost) =>
  (
    await prisma.communityPost.findUniqueOrThrow({
      where: { id: post.id },
      select: { hiddenAt: true },
    })
  ).hiddenAt !== null;

/**
 * The review audit entries that record a decision, as opposed to an
 * `ALREADY_RESOLVED` refusal.
 */
const decisionsRecordedFor = async (reportId: string) => {
  const rows = await prisma.adminAuditLog.findMany({
    where: { targetId: reportId, action: "community.moderation.review" },
    select: { actorId: true, metadata: true },
  });
  return rows.filter(
    (row) =>
      (JSON.parse(row.metadata ?? "{}") as { outcome?: string }).outcome !==
      "ALREADY_RESOLVED",
  );
};

/** Every review audit entry for these reports, refusals included. */
const reviewEntriesFor = (reportIds: readonly string[]) =>
  prisma.adminAuditLog.count({
    where: {
      targetId: { in: [...reportIds] },
      action: "community.moderation.review",
    },
  });

const review = (
  moderator: Moderator,
  reportId: string,
  action: Action,
  note: string,
) =>
  servicesForRequest().moderation.review(moderator, {
    reportId,
    action,
    note,
  });

/** A target in the state where the given action would change its visibility. */
const seedTargetWhereActionShows = async (action: Action) => {
  const post = await seedTargetPost();
  const [reportId] = await seedOpenReports(post, 1);
  if (action === "DISMISS") {
    // A DISMISS restores a target the threshold hid, so it shows on one.
    await autoHide(post);
  }
  return { post, reportId: reportId! };
};

describe("two moderators resolving the same report at once", () => {
  it.each(PAIRS)(
    "%s against %s: exactly one wins, and the stored verdict, reviewer and note are the winner's",
    async (first, second) => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const [a, b] = [await seedModerator(), await seedModerator()];
        const post = await seedTargetPost();
        const [reportId] = await seedOpenReports(post, 1);

        const outcomes = await Promise.allSettled([
          review(a, reportId!, first, `A: ${first}`),
          review(b, reportId!, second, `B: ${second}`),
        ]);

        const winners = outcomes.flatMap((outcome, i) =>
          outcome.status === "fulfilled" ? [i] : [],
        );
        expect(winners).toHaveLength(1);
        const loser = outcomes.find((outcome) => outcome.status === "rejected");
        expect(loser).toMatchObject({
          reason: expect.any(AlreadyResolvedError),
        });

        const winner = winners[0] === 0 ? a : b;
        const action = winners[0] === 0 ? first : second;
        expect(await storedReport(reportId!)).toEqual({
          status: STATUS_OF[action],
          reviewedById: winner.userId,
          reviewNote: `${winners[0] === 0 ? "A" : "B"}: ${action}`,
        });
        // A started visible, so it is hidden exactly when the winner hid it.
        expect(await isHidden(post)).toBe(action === "HIDE");
        expect(await decisionsRecordedFor(reportId!)).toEqual([
          expect.objectContaining({ actorId: winner.userId }),
        ]);
      }
    },
  );
});

/**
 * The window itself: one moderator's resolution applied and uncommitted, the
 * other's arriving behind it.
 *
 * The second moderator reads the report as `OPEN` — the first's write is not
 * visible yet — and its own write queues on the row. Once the first commits,
 * the guard must see the committed row and refuse. Each target starts in the
 * state where the loser's action would show: visible for a HIDE, auto-hidden
 * for a DISMISS, so a loser that wrongly acted on it changes what is stored.
 */
describe("a resolution queued behind another moderator's uncommitted one", () => {
  it.each(PAIRS)(
    "%s held, %s queued: the queued one gets AlreadyResolvedError, and neither the report nor the target moves for it",
    async (held, queued) => {
      const [a, b] = [await seedModerator(), await seedModerator()];
      const { post, reportId } = await seedTargetWhereActionShows(queued);
      const hiddenBefore = await isHidden(post);

      const race = await raceBehindHeldWrite(
        (tx) =>
          reportRepositoryIn(tx).resolve({
            reportId,
            status: STATUS_OF[held],
            reviewedById: a.userId,
            reviewNote: `A: ${held}`,
          }),
        () => review(b, reportId, queued, `B: ${queued}`),
      );

      expect(race.competitor).toBe(true);
      expect(race.subject).toMatchObject({
        status: "rejected",
        reason: expect.any(AlreadyResolvedError),
      });
      expect(await storedReport(reportId)).toEqual({
        status: STATUS_OF[held],
        reviewedById: a.userId,
        reviewNote: `A: ${held}`,
      });
      expect(await isHidden(post)).toBe(hiddenBefore);
      expect(await decisionsRecordedFor(reportId)).toEqual([]);
    },
  );

  it("refuses at the repository too: resolve reports false and writes nothing", async () => {
    const [a, b] = [await seedModerator(), await seedModerator()];
    const post = await seedTargetPost();
    const [reportId] = await seedOpenReports(post, 1);

    const race = await raceBehindHeldWrite(
      (tx) =>
        reportRepositoryIn(tx).resolve({
          reportId: reportId!,
          status: "REVIEWED",
          reviewedById: a.userId,
          reviewNote: "A's verdict",
        }),
      () =>
        reportRepositoryIn(prisma).resolve({
          reportId: reportId!,
          status: "DISMISSED",
          reviewedById: b.userId,
          reviewNote: "B's verdict",
        }),
    );

    expect(race.competitor).toBe(true);
    expect(valueOf(race.subject)).toBe(false);
    expect(await storedReport(reportId!)).toEqual({
      status: "REVIEWED",
      reviewedById: a.userId,
      reviewNote: "A's verdict",
    });
  });
});

describe("a HIDE sweeping siblings while one of them is resolved separately", () => {
  /**
   * The sweep is called directly here rather than through the service, because
   * `heldWriteRace` releases on the subject's first `UPDATE` and the service's
   * HIDE writes the report it was given before it reaches the sweep.
   */
  it("leaves the separately resolved sibling with its own verdict and note when the sweep queues behind it", async () => {
    const [a, b] = [await seedModerator(), await seedModerator()];
    const post = await seedTargetPost();
    const [hidden, dismissed, untouched] = await seedOpenReports(post, 3);
    // Moderator A has already won the report they were looking at, as the
    // service does before it sweeps.
    expect(
      await reportRepositoryIn(prisma).resolve({
        reportId: hidden!,
        status: "REVIEWED",
        reviewedById: a.userId,
        reviewNote: "A: hide",
      }),
    ).toBe(true);

    const race = await raceBehindHeldWrite(
      (tx) =>
        reportRepositoryIn(tx).resolve({
          reportId: dismissed!,
          status: "DISMISSED",
          reviewedById: b.userId,
          reviewNote: "B: dismiss",
        }),
      () =>
        reportRepositoryIn(prisma).resolveSiblings({
          targetType: "POST",
          targetId: post.id,
          exceptReportId: hidden!,
          status: "REVIEWED",
          reviewedById: a.userId,
        }),
    );

    expect(race.competitor).toBe(true);
    // Only the sibling nobody else resolved.
    expect(valueOf(race.subject)).toBe(1);
    expect(await storedReport(dismissed!)).toEqual({
      status: "DISMISSED",
      reviewedById: b.userId,
      reviewNote: "B: dismiss",
    });
    expect(await storedReport(untouched!)).toEqual({
      status: "REVIEWED",
      reviewedById: a.userId,
      reviewNote: null,
    });
    expect(await storedReport(hidden!)).toEqual({
      status: "REVIEWED",
      reviewedById: a.userId,
      reviewNote: "A: hide",
    });
  });

  it("gives every sibling exactly one resolution when the two reviews race through the service", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const [a, b] = [await seedModerator(), await seedModerator()];
      const post = await seedTargetPost();
      const [hidden, dismissed, untouched] = await seedOpenReports(post, 3);

      const [hide, dismiss] = await Promise.allSettled([
        review(a, hidden!, "HIDE", "A: hide"),
        review(b, dismissed!, "DISMISS", "B: dismiss"),
      ]);

      // A's own report was never contested.
      expect(hide.status).toBe("fulfilled");
      expect(await storedReport(hidden!)).toEqual({
        status: "REVIEWED",
        reviewedById: a.userId,
        reviewNote: "A: hide",
      });

      // B's report went to whichever write reached it first, whole.
      if (dismiss.status === "fulfilled") {
        expect(await storedReport(dismissed!)).toEqual({
          status: "DISMISSED",
          reviewedById: b.userId,
          reviewNote: "B: dismiss",
        });
      } else {
        expect(dismiss.reason).toBeInstanceOf(AlreadyResolvedError);
        expect(await storedReport(dismissed!)).toEqual({
          status: "REVIEWED",
          reviewedById: a.userId,
          reviewNote: null,
        });
      }

      expect(await storedReport(untouched!)).toEqual({
        status: "REVIEWED",
        reviewedById: a.userId,
        reviewNote: null,
      });
      // A moderator hid it, and a dismissal of another report must not undo
      // that, whichever order the two landed in.
      expect(await isHidden(post)).toBe(true);
    }
  });
});

describe("a resolution with no competitor", () => {
  it("stamps dateModified, which @updatedAt maintained before the write was raw", async () => {
    const moderator = await seedModerator();
    const post = await seedTargetPost();
    const [reportId] = await seedOpenReports(post, 1);
    const before = await prisma.communityReport.findUniqueOrThrow({
      where: { id: reportId! },
      select: { dateModified: true },
    });
    // DATETIME(3): a write in the same millisecond would look like no write.
    await sleep(5);

    await review(moderator, reportId!, "DISMISS", "Fine as it is.");

    const after = await prisma.communityReport.findUniqueOrThrow({
      where: { id: reportId! },
      select: { dateModified: true },
    });
    expect(after.dateModified.getTime()).toBeGreaterThan(
      before.dateModified.getTime(),
    );
  });
});

/**
 * A fault part-way through a review, after a write has landed inside its
 * transaction (SCRUM-791).
 *
 * Each fault is thrown *after* the real write it follows has run and reported
 * a moved row, as a connection lost before the commit would — so a stored row
 * left untouched proves a rollback, not a write that never happened. Before
 * this ticket the resolution was its own autocommit: the report stayed
 * `REVIEWED` over visible content, with no audit row, and the retry was
 * refused as `ALREADY_RESOLVED`.
 */
describe("a review that fails part-way", () => {
  it("HIDE: a fault after the hide leaves both reports open, the post visible and nothing audited, and the retry hides", async () => {
    const moderator = await seedModerator();
    const post = await seedTargetPost();
    const [reportId, sibling] = await seedOpenReports(post, 2);
    let hideWrote: boolean | null = null;
    const failing = moderationWith(
      prisma,
      reviewsWith((scope) => ({
        ...scope,
        hider: {
          restore: (type, id) => scope.hider.restore(type, id),
          hide: async (type, id, hiddenAt) => {
            hideWrote = await scope.hider.hide(type, id, hiddenAt);
            throw new Error("connection lost");
          },
        },
      })),
    );

    await expect(
      failing.review(moderator, { reportId: reportId!, action: "HIDE" }),
    ).rejects.toThrow("connection lost");

    expect(hideWrote).toBe(true);
    for (const id of [reportId!, sibling!]) {
      expect(await storedReport(id)).toEqual({
        status: "OPEN",
        reviewedById: null,
        reviewNote: null,
      });
    }
    expect(await isHidden(post)).toBe(false);
    expect(await reviewEntriesFor([reportId!, sibling!])).toBe(0);

    // Not `AlreadyResolvedError`: nothing was resolved.
    await expect(
      review(moderator, reportId!, "HIDE", "retried"),
    ).resolves.toMatchObject({ status: "REVIEWED", targetHidden: true });
    expect(await storedReport(reportId!)).toEqual({
      status: "REVIEWED",
      reviewedById: moderator.userId,
      reviewNote: "retried",
    });
    expect((await storedReport(sibling!)).status).toBe("REVIEWED");
    expect(await isHidden(post)).toBe(true);
    expect(await decisionsRecordedFor(reportId!)).toHaveLength(1);
  });

  it("HIDE: a fault after the audit row is written rolls back the audit row, the resolution, the hide and the sweep", async () => {
    const moderator = await seedModerator();
    const post = await seedTargetPost();
    const [reportId, sibling] = await seedOpenReports(post, 2);
    const failing = moderationWith(
      prisma,
      reviewsWith((scope) => ({
        ...scope,
        audit: {
          recordModeratorAction: async (entry) => {
            await scope.audit.recordModeratorAction(entry);
            throw new Error("connection lost");
          },
        },
      })),
    );

    await expect(
      failing.review(moderator, { reportId: reportId!, action: "HIDE" }),
    ).rejects.toThrow("connection lost");

    expect((await storedReport(reportId!)).status).toBe("OPEN");
    expect((await storedReport(sibling!)).status).toBe("OPEN");
    expect(await isHidden(post)).toBe(false);
    expect(await reviewEntriesFor([reportId!, sibling!])).toBe(0);
  });

  it("DISMISS: a fault after the restore leaves the report open and the post hidden, and the retry restores it", async () => {
    const moderator = await seedModerator();
    const post = await seedTargetPost();
    const [reportId] = await seedOpenReports(post, 1);
    await autoHide(post);
    let restoreWrote: boolean | null = null;
    const failing = moderationWith(
      prisma,
      reviewsWith((scope) => ({
        ...scope,
        hider: {
          hide: (type, id, hiddenAt) => scope.hider.hide(type, id, hiddenAt),
          restore: async (type, id) => {
            restoreWrote = await scope.hider.restore(type, id);
            throw new Error("connection lost");
          },
        },
      })),
    );

    await expect(
      failing.review(moderator, { reportId: reportId!, action: "DISMISS" }),
    ).rejects.toThrow("connection lost");

    expect(restoreWrote).toBe(true);
    expect((await storedReport(reportId!)).status).toBe("OPEN");
    expect(await isHidden(post)).toBe(true);
    expect(await reviewEntriesFor([reportId!])).toBe(0);

    await expect(
      review(moderator, reportId!, "DISMISS", "retried"),
    ).resolves.toMatchObject({ status: "DISMISSED", targetRestored: true });
    expect(await isHidden(post)).toBe(false);
  });
});

/**
 * Reviews of *different* reports on one target take turns (SCRUM-791).
 *
 * A review now writes its own report, the target and the target's other
 * reports inside one transaction. Without `lockTarget` taking every report on
 * the target first, two such reviews each lock their own report and then wait
 * on the other's, and InnoDB kills one as a deadlock. These pin the turn-taking
 * and what it buys: the DISMISS restore policy can no longer be overtaken by a
 * HIDE between its read and its restore, which a compensating re-hide used to
 * repair after the fact.
 */
describe("two reviews of different reports on one target", () => {
  it("HIDE against HIDE: no deadlock — one hides and sweeps, and the other finds its report already resolved", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const [a, b] = [await seedModerator(), await seedModerator()];
      const post = await seedTargetPost();
      const [first, second] = await seedOpenReports(post, 2);

      const outcomes = await Promise.allSettled([
        review(a, first!, "HIDE", "A: hide"),
        review(b, second!, "HIDE", "B: hide"),
      ]);

      const winners = outcomes.flatMap((outcome, i) =>
        outcome.status === "fulfilled" ? [i] : [],
      );
      expect(winners).toHaveLength(1);
      // The loser's report was swept by the winner: a refusal, not a deadlock.
      expect(
        outcomes.find((outcome) => outcome.status === "rejected"),
      ).toMatchObject({ reason: expect.any(AlreadyResolvedError) });

      const winner = winners[0] === 0 ? a : b;
      for (const id of [first!, second!]) {
        expect(await storedReport(id)).toMatchObject({
          status: "REVIEWED",
          reviewedById: winner.userId,
        });
      }
      expect(await isHidden(post)).toBe(true);
      expect(
        [
          ...(await decisionsRecordedFor(first!)),
          ...(await decisionsRecordedFor(second!)),
        ].map((row) => row.actorId),
      ).toEqual([winner.userId]);
    }
  });

  it("a HIDE queued behind a DISMISS that is restoring an auto-hidden target waits, then hides it: the moderator's hide stands", async () => {
    const [a, b] = [await seedModerator(), await seedModerator()];
    const post = await seedTargetPost();
    const [dismissed, hidden] = await seedOpenReports(post, 2);
    await autoHide(post);

    const race = await raceBehindHeldWrite(
      (tx) =>
        moderationWith(tx, reviewsIn(tx)).review(a, {
          reportId: dismissed!,
          action: "DISMISS",
          note: "A: dismiss",
        }),
      () => review(b, hidden!, "HIDE", "B: hide"),
    );

    expect(race.competitor).toMatchObject({
      status: "DISMISSED",
      targetRestored: true,
    });
    expect(valueOf(race.subject)).toMatchObject({
      status: "REVIEWED",
      targetHidden: true,
    });
    expect(await isHidden(post)).toBe(true);
    expect(await storedReport(dismissed!)).toEqual({
      status: "DISMISSED",
      reviewedById: a.userId,
      reviewNote: "A: dismiss",
    });
    expect(await storedReport(hidden!)).toEqual({
      status: "REVIEWED",
      reviewedById: b.userId,
      reviewNote: "B: hide",
    });
  });

  it("a DISMISS queued behind a HIDE of another report on the same auto-hidden target is refused, and the target stays hidden", async () => {
    const [a, b] = [await seedModerator(), await seedModerator()];
    const post = await seedTargetPost();
    const [hidden, dismissed] = await seedOpenReports(post, 2);
    await autoHide(post);

    const race = await raceBehindHeldWrite(
      (tx) =>
        moderationWith(tx, reviewsIn(tx)).review(a, {
          reportId: hidden!,
          action: "HIDE",
          note: "A: hide",
        }),
      () => review(b, dismissed!, "DISMISS", "B: dismiss"),
    );

    // The target was already down, so A's hide moved nothing, and swept B's.
    expect(race.competitor).toMatchObject({
      status: "REVIEWED",
      targetHidden: false,
    });
    expect(race.subject).toMatchObject({
      status: "rejected",
      reason: expect.any(AlreadyResolvedError),
    });
    expect(await isHidden(post)).toBe(true);
    expect(await storedReport(dismissed!)).toEqual({
      status: "REVIEWED",
      reviewedById: a.userId,
      reviewNote: null,
    });
    expect(await decisionsRecordedFor(dismissed!)).toEqual([]);
  });
});

/**
 * The queue's link and count (SCRUM-796), read through the composition root
 * against MySQL. The fakes answer both from arrays; this is what proves the
 * `OR` of `(targetType, targetId)` pairs and the comment-to-post `IN` say the
 * same thing as the real tables.
 */
describe("the queue's thread link and open-report count", () => {
  it("places a hidden reply in its parent's thread, and counts open reports per target across the queue", async () => {
    const moderator = await seedModerator();
    const post = await seedTargetPost();
    const otherPost = await seedTargetPost();
    const replier = await seedUser(prisma);
    const reply = await prisma.communityComment.create({
      data: {
        postId: otherPost.id,
        authorId: replier.id,
        content: "A reply someone reported.",
        // Hidden, as the threshold leaves it: still placed in its thread.
        hiddenAt: new Date("2026-11-30T12:00:00.000Z"),
      },
    });

    const postReports = await seedOpenReports(post, 3);
    const reporter = await seedUser(prisma);
    await prisma.communityReport.create({
      data: {
        reporterId: reporter.id,
        reportedUserId: replier.id,
        targetType: "COMMENT",
        targetId: reply.id,
        reason: "HARASSMENT",
        contentSnapshot: reply.content,
      },
    });
    // A resolved report on the post stops counting.
    await prisma.communityReport.update({
      where: { id: postReports[0]! },
      data: { status: "DISMISSED" },
    });

    const page = await servicesForRequest().moderation.queue(moderator);
    const placed = page.reports.map((r) => ({
      targetType: r.targetType,
      targetId: r.targetId,
      postId: r.postId,
      openReportCount: r.openReportCount,
    }));

    expect(placed).toHaveLength(3);
    expect(placed).toEqual(
      expect.arrayContaining([
        {
          targetType: "COMMENT",
          targetId: reply.id,
          postId: otherPost.id,
          openReportCount: 1,
        },
        {
          targetType: "POST",
          targetId: post.id,
          postId: post.id,
          openReportCount: 2,
        },
      ]),
    );
  });
});

/**
 * A review's hide or restore of a comment moves its post's `commentCount`
 * inside the review's own transaction (SCRUM-806), so the count is of comments
 * a reader can see.
 *
 * The rules themselves — once per moved row, never for a deleted comment,
 * floored — are pinned in `content.db.test.ts`. What only this suite shows is
 * that the production review path carries them, and that a review which fails
 * after the counter moved takes the counter back with everything else.
 */
describe("a review of a reported comment", () => {
  /**
   * A comment on a post whose count says 2, so a counter moved twice shows as
   * a wrong number rather than disappearing into the floor, and one open
   * report on the comment. Hidden, with the count already lowered, when the
   * threshold is meant to have hidden it.
   */
  const seedReportedComment = async (autoHidden: boolean) => {
    const post = await seedTargetPost();
    const author = await seedUser(prisma);
    const comment = await prisma.communityComment.create({
      data: {
        postId: post.id,
        authorId: author.id,
        content: "A reply someone reported.",
        hiddenAt: autoHidden ? new Date("2026-12-09T12:00:00.000Z") : null,
      },
    });
    await prisma.communityPost.update({
      where: { id: post.id },
      data: { commentCount: autoHidden ? 1 : 2 },
    });
    const reporter = await seedUser(prisma);
    const report = await prisma.communityReport.create({
      data: {
        reporterId: reporter.id,
        reportedUserId: author.id,
        targetType: "COMMENT",
        targetId: comment.id,
        reason: "HARASSMENT",
        contentSnapshot: comment.content,
      },
    });
    return { post, reportId: report.id };
  };

  const commentCountOf = async (post: CommunityPost) =>
    (
      await prisma.communityPost.findUniqueOrThrow({
        where: { id: post.id },
        select: { commentCount: true },
      })
    ).commentCount;

  it("HIDE takes the comment out of its post's count", async () => {
    const moderator = await seedModerator();
    const { post, reportId } = await seedReportedComment(false);

    await expect(
      review(moderator, reportId, "HIDE", "hidden"),
    ).resolves.toMatchObject({ status: "REVIEWED", targetHidden: true });

    expect(await commentCountOf(post)).toBe(1);
  });

  it("DISMISS of an auto-hidden comment puts it back in its post's count", async () => {
    const moderator = await seedModerator();
    const { post, reportId } = await seedReportedComment(true);

    await expect(
      review(moderator, reportId, "DISMISS", "fine"),
    ).resolves.toMatchObject({ status: "DISMISSED", targetRestored: true });

    expect(await commentCountOf(post)).toBe(2);
  });

  it("a fault after the restore rolls the count back with the restore, and the retry raises it once", async () => {
    const moderator = await seedModerator();
    const { post, reportId } = await seedReportedComment(true);
    const failing = moderationWith(
      prisma,
      reviewsWith((scope) => ({
        ...scope,
        hider: {
          hide: (type, id, hiddenAt) => scope.hider.hide(type, id, hiddenAt),
          restore: async (type, id) => {
            await scope.hider.restore(type, id);
            throw new Error("connection lost");
          },
        },
      })),
    );

    await expect(
      failing.review(moderator, { reportId, action: "DISMISS" }),
    ).rejects.toThrow("connection lost");
    expect(await commentCountOf(post)).toBe(1);

    await expect(
      review(moderator, reportId, "DISMISS", "retried"),
    ).resolves.toMatchObject({ status: "DISMISSED", targetRestored: true });
    expect(await commentCountOf(post)).toBe(2);
  });
});
