import type {
  CommunityComment,
  CommunityPost,
  CommunityProfile,
  User,
} from "@prisma/client";
import { integrationPrisma } from "../../../testing/integrationDatabase";
import {
  auditInTransaction,
  communityServicesFor,
  NucarpoolHostAdapter,
} from "../../communityHost";
import type { Member, Moderator } from "../actor";
import { prismaReviewTransactions, type ReviewStore } from "../composition";
import {
  PrismaCommentRepository,
  PrismaPostRepository,
  type CommentStore,
  type PostStore,
} from "../content/prismaContentRepositories";
import type { ContentTargetHider, TargetType } from "../content/public";
import { ContentTargets } from "../content/targets";
import { ContentUnavailableError } from "../shared/errors";
import {
  seedCategory,
  seedMember,
  seedPost,
  seedProfile,
  seedUser,
} from "../testing/dbFixtures";
import { untilAnUpdateIsWaiting, valueOf } from "../testing/heldWriteRace";
import { COMMUNITY_AUTOHIDE_REPORTERS } from "./domain/autoHide";
import type { ReportReason, ReviewTransactions } from "./ports";
import type { ReviewResult } from "./public";
import {
  PrismaReportRepository,
  type ReportStore,
} from "./prismaReportRepository";
import { ReportService } from "./service";

/**
 * Filing a report, against a real MySQL.
 *
 * Four behaviours carry report filing, and until this suite only
 * `FakeReportRepository` had run them:
 *
 *   - `@@unique([reporterId, targetType, targetId])`: one reporter, one report
 *     per target;
 *   - the **insert-first upsert** (SCRUM-685): `PrismaReportRepository.upsert`
 *     inserts, and on P2002 updates `reason` and `message` on the existing
 *     row while it is still OPEN. It never reads first, the update never
 *     touches `status`, so a repeat report cannot re-queue a dismissed one,
 *     and since SCRUM-805 it cannot rewrite what a moderator ruled on either;
 *   - **auto-hide** at {@link COMMUNITY_AUTOHIDE_REPORTERS} distinct open
 *     reporters, counted by `countsFor` and decided by `shouldAutoHide`;
 *   - the **dismissed-target veto** (spec §8.3): once a moderator has
 *     dismissed a report on a target, no number of reporters hides it again.
 *
 * `reportService.test.ts` and `autoHide.test.ts` cover the same rules against
 * fakes, which reproduce the unique triple but not P2002, not concurrent
 * commits, and not what `relationMode = "prisma"` turns an `updateMany` into
 * (a read of matching ids, then an update by id: SCRUM-559, SCRUM-565, and
 * the comment soft delete SCRUM-772 had to move to raw SQL).
 *
 * Writes go through `communityServicesFor(prisma, true)`, built once per
 * simulated request as `createContext` builds it. Two questions the service
 * deliberately does not answer are asked one layer down: what the repository
 * reported (`"created"` versus `"updated"`), and how many times the hide
 * actually moved a row. The receipt is `{ acknowledged: true }` whatever
 * happened, by design, so {@link recordingReportService} composes the same
 * real repositories with a hider that writes down what each `hide` returned.
 *
 * **The threshold is read from {@link COMMUNITY_AUTOHIDE_REPORTERS}**, never
 * written as 3. This suite tests counting and races, not the number itself:
 * the races here should pass whatever the threshold is. `autoHide.test.ts`
 * fixes the value with literal boundaries (SCRUM-747 kept it at three).
 *
 * As in `engagement.db.test.ts`, no barrier forces the interleaving: one
 * `Promise.all` starts every racer before any can finish, and the races that
 * matter are repeated over several fresh targets so a lucky schedule on one
 * of them cannot hide a broken guard.
 *
 * **Needs a real MySQL** and runs only through `yarn test:db`.
 */

const prisma = integrationPrisma();

const RACERS = 8;

/** Fresh targets per race, so one serialised schedule cannot pass it alone. */
const ROUNDS = 4;

const THRESHOLD = COMMUNITY_AUTOHIDE_REPORTERS;

/** One request's services, composed as `createContext` composes them. */
const servicesForRequest = () => communityServicesFor(prisma, true);

/** The repository as `createCommunityServices` builds it. */
const reportRepository = () =>
  new PrismaReportRepository(prisma as unknown as ReportStore);

/** `ContentTargets` exactly as `createCommunityServices` builds it. */
const contentTargets = () =>
  new ContentTargets(
    new PrismaPostRepository(prisma as unknown as PostStore),
    new PrismaCommentRepository(prisma as unknown as CommentStore),
  );

/**
 * `ReportService` as `createCommunityServices` builds it, with the auto-hide's
 * hider recording every `hide` result.
 *
 * Only the recording (and, on request, a fault or an interleaved step) is
 * added. The auto-hide runs in the production review transaction (SCRUM-808),
 * and each call still reaches that transaction's own
 * `PrismaPostVisibility.hide` or `PrismaCommentVisibility.hide`. Its return
 * value, whether the `hiddenAt IS NULL` guard let a row move, is passed back
 * unchanged.
 */
const recordingReportService = () => {
  const hides: boolean[] = [];
  let failNext = false;
  let beforeNext: (() => Promise<void>) | null = null;
  const recording = (inner: ContentTargetHider): ContentTargetHider => ({
    hide: async (type, id, hiddenAt) => {
      if (failNext) {
        failNext = false;
        throw new Error("injected: the hide failed after the report committed");
      }
      const before = beforeNext;
      beforeNext = null;
      await before?.();
      const moved = await inner.hide(type, id, hiddenAt);
      hides.push(moved);
      return moved;
    },
    restore: (type, id) => inner.restore(type, id),
  });
  const real = prismaReviewTransactions(
    prisma as unknown as ReviewStore,
    auditInTransaction,
  );
  const transactions: ReviewTransactions = {
    run: (work) =>
      real.run((scope) => work({ ...scope, hider: recording(scope.hider) })),
  };
  const service = new ReportService(
    reportRepository(),
    contentTargets(),
    transactions,
    new NucarpoolHostAdapter(prisma),
  );
  return {
    service,
    /** How many `hide` calls moved a row. */
    rowsHidden: () => hides.filter(Boolean).length,
    /** The next `hide` throws before writing (SCRUM-808); later ones are real. */
    failNextHide: () => {
      failNext = true;
    },
    /**
     * Runs `step` inside the next `hide`, after the threshold was counted and
     * before the row is written: the window SCRUM-808 is about.
     */
    beforeNextHide: (step: () => Promise<void>) => {
      beforeNext = step;
    },
  };
};

const asMember = (user: User, profile: CommunityProfile): Member => ({
  kind: "member",
  userId: user.id,
  profile: { id: profile.id, handle: profile.handle },
});

/** A member and the actor `resolveActor` would build for them. */
const seedReporter = async (): Promise<Member> => {
  const { user, profile } = await seedMember(prisma);
  return asMember(user, profile);
};

const seedReporters = (count: number): Promise<Member[]> =>
  Promise.all(Array.from({ length: count }, () => seedReporter()));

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

/** A visible post by a third party, so no reporter is reporting themselves. */
const seedTargetPost = async (): Promise<CommunityPost> => {
  const author = await seedUser(prisma);
  const category = await seedCategory(prisma);
  return seedPost(prisma, { authorId: author.id, categoryId: category.id });
};

/** A visible comment by a third party, on a visible post. */
const seedTargetComment = async (): Promise<CommunityComment> => {
  const post = await seedTargetPost();
  const author = await seedUser(prisma);
  return prisma.communityComment.create({
    data: {
      postId: post.id,
      authorId: author.id,
      content: "A comment someone will report.",
    },
  });
};

type Target = { targetType: TargetType; targetId: string };

const postTarget = (post: CommunityPost): Target => ({
  targetType: "POST",
  targetId: post.id,
});

const report = (
  reporter: Member,
  target: Target,
  reason: ReportReason = "HARASSMENT",
  message?: string,
) =>
  servicesForRequest().reports.create(reporter, { ...target, reason, message });

const reportRows = ({ targetType, targetId }: Target) =>
  prisma.communityReport.findMany({ where: { targetType, targetId } });

const hiddenAt = async ({ targetType, targetId }: Target) =>
  targetType === "POST"
    ? (
        await prisma.communityPost.findUniqueOrThrow({
          where: { id: targetId },
          select: { hiddenAt: true },
        })
      ).hiddenAt
    : (
        await prisma.communityComment.findUniqueOrThrow({
          where: { id: targetId },
          select: { hiddenAt: true },
        })
      ).hiddenAt;

/** A moderator dismisses this reporter's report on the target. */
const dismiss = async (
  moderator: Moderator,
  reporter: Member,
  { targetType, targetId }: Target,
) => {
  const row = await prisma.communityReport.findUniqueOrThrow({
    where: {
      reporterId_targetType_targetId: {
        reporterId: reporter.userId,
        targetType,
        targetId,
      },
    },
  });
  return servicesForRequest().moderation.review(moderator, {
    reportId: row.id,
    action: "DISMISS",
    note: "Looked at it; it stays up.",
  });
};

/** Count each outcome a set of repository calls reported. */
const tally = <T extends string>(outcomes: readonly T[]) =>
  outcomes.reduce<Partial<Record<T, number>>>(
    (counts, outcome) => ({ ...counts, [outcome]: (counts[outcome] ?? 0) + 1 }),
    {},
  );

/**
 * Every racer's outcome. Rejections are kept rather than thrown, so a failure
 * reports every error a racer saw, not only the first.
 */
const settle = <T>(calls: Promise<T>[]) =>
  Promise.allSettled(calls).then((results) => ({
    fulfilled: results
      .filter(
        (r): r is PromiseFulfilledResult<Awaited<T>> =>
          r.status === "fulfilled",
      )
      .map((r) => r.value),
    rejected: results
      .filter((r): r is PromiseRejectedResult => r.status === "rejected")
      .map((r) => r.reason as unknown),
  }));

describe("the threshold this suite runs against", () => {
  it("is high enough that 'one fewer' and 'one reporter' are different cases", () => {
    // Every case below assumes a single reporter, and the threshold minus
    // one, both sit below the threshold. A threshold of 1 would make both
    // assumptions false and the suite would pass for the wrong reason.
    expect(THRESHOLD).toBeGreaterThanOrEqual(2);
    expect(RACERS).toBeGreaterThan(THRESHOLD);
  });
});

describe("identical reports from one reporter", () => {
  it("leaves one row when eight reports arrive at once, and none of them errors", async () => {
    // A raw PrismaClientKnownRequestError here means a loser's P2002 escaped
    // the repository: the shape check-then-insert produces, where several
    // racers all read "not reported yet" and all insert.
    for (let round = 0; round < ROUNDS; round += 1) {
      const target = postTarget(await seedTargetPost());
      const reporter = await seedReporter();

      const { fulfilled, rejected } = await settle(
        Array.from({ length: RACERS }, () => report(reporter, target)),
      );

      expect({ round, rejected }).toEqual({ round, rejected: [] });
      expect(fulfilled).toEqual(
        Array.from({ length: RACERS }, () => ({ acknowledged: true })),
      );
      const rows = await reportRows(target);
      expect({ round, rows: rows.length }).toEqual({ round, rows: 1 });
      expect(rows[0]).toMatchObject({
        reporterId: reporter.userId,
        status: "OPEN",
      });
    }
  });

  it("reports exactly one creation at the repository, and every loser as an update", async () => {
    // The same race one layer down. The service flattens both outcomes into
    // the same receipt, so only here can an insert that skipped the index —
    // eight "created" — be told apart from the arbiter working.
    for (let round = 0; round < ROUNDS; round += 1) {
      const post = await seedTargetPost();
      const reporter = await seedReporter();
      const repository = reportRepository();

      const { fulfilled, rejected } = await settle(
        Array.from({ length: RACERS }, (_, i) =>
          repository.upsert({
            reporterId: reporter.userId,
            reportedUserId: post.authorId,
            targetType: "POST",
            targetId: post.id,
            reason: i % 2 === 0 ? "SPAM" : "OFF_TOPIC",
            message: `attempt ${i}`,
            contentSnapshot: `${post.title}\n\n${post.content}`,
            dateCreated: new Date(),
          }),
        ),
      );

      expect({ round, rejected }).toEqual({ round, rejected: [] });
      expect({ round, outcomes: tally(fulfilled) }).toEqual({
        round,
        outcomes: { created: 1, updated: RACERS - 1 },
      });
      const rows = await reportRows(postTarget(post));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe("OPEN");
    }
  });

  it("amends the reason and message of the existing row and keeps the first snapshot", async () => {
    // The update names `reason` and `message` and nothing else. The author
    // edits the post between the two reports, so a second report that
    // rewrote `contentSnapshot` would replace the evidence of what the
    // reporter first saw.
    const post = await seedTargetPost();
    const target = postTarget(post);
    const reporter = await seedReporter();

    await report(reporter, target, "SPAM", "first look");
    const [first] = await reportRows(target);
    await prisma.communityPost.update({
      where: { id: post.id },
      data: { title: "Edited title", content: "Edited body." },
    });
    // Backdated, so the amend's own `date_modified` cannot share a
    // millisecond with the insert's. Raw SQL bypasses `@updatedAt`, so only
    // the statement writing the column moves it.
    const longAgo = new Date("2026-01-01T00:00:00.000Z");
    await prisma.communityReport.update({
      where: { id: first?.id },
      data: { dateModified: longAgo },
    });
    await report(reporter, target, "HARASSMENT", "on reflection");

    const rows = await reportRows(target);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: first?.id,
      reason: "HARASSMENT",
      message: "on reflection",
      status: "OPEN",
      contentSnapshot: `${post.title}\n\n${post.content}`,
      dateCreated: first?.dateCreated,
    });
    expect(rows[0]?.dateModified.getTime()).toBeGreaterThan(longAgo.getTime());
  });
});

describe("a repeat report after a moderator has dismissed it", () => {
  // SCRUM-805: the decision is "acknowledge, change nothing". Reopening is
  // ruled out by the port (one reporter could keep a dismissed report in the
  // queue forever), and amending would rewrite what the moderator ruled on.
  it("keeps the row DISMISSED, with the reason and message the moderator ruled on, when the reporter reports again", async () => {
    const target = postTarget(await seedTargetPost());
    const reporter = await seedReporter();
    const moderator = await seedModerator();

    await report(reporter, target, "SPAM", "first look");
    await dismiss(moderator, reporter, target);
    const [ruledOn] = await reportRows(target);

    await expect(
      report(reporter, target, "HARASSMENT", "Please look again."),
    ).resolves.toEqual({ acknowledged: true });

    const rows = await reportRows(target);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: "DISMISSED",
      reviewedById: moderator.userId,
      reviewNote: "Looked at it; it stays up.",
      reason: "SPAM",
      message: "first look",
      dateModified: ruledOn?.dateModified,
    });
    expect(
      await prisma.communityReport.count({ where: { status: "OPEN" } }),
    ).toBe(0);
  });

  it("keeps the row DISMISSED, reason and message unchanged, when the reporter re-reports eight times at once", async () => {
    // Every racer collides with the existing row, so every one takes the
    // update path at once. None of them may reopen it or rewrite it.
    const target = postTarget(await seedTargetPost());
    const reporter = await seedReporter();
    const moderator = await seedModerator();
    await report(reporter, target, "SPAM", "first look");
    await dismiss(moderator, reporter, target);

    const { rejected } = await settle(
      Array.from({ length: RACERS }, (_, i) =>
        report(reporter, target, "HARASSMENT", `attempt ${i}`),
      ),
    );

    expect(rejected).toEqual([]);
    const rows = await reportRows(target);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: "DISMISSED",
      reviewedById: moderator.userId,
      reason: "SPAM",
      message: "first look",
    });
  });
});

describe("the amend, one layer down", () => {
  it.each(["DISMISSED", "REVIEWED"] as const)(
    "leaves a %s report's reason, message and date_modified untouched, and still reports it as existing",
    async (status) => {
      // The repository is asked directly, so the visibility read cannot
      // refuse first: a REVIEWED report's target is hidden, and through the
      // service a re-report of it never reaches the repository. The guard
      // must hold on its own anyway.
      const post = await seedTargetPost();
      const reporter = await seedReporter();
      const moderator = await seedModerator();
      const repository = reportRepository();
      const input = {
        reporterId: reporter.userId,
        reportedUserId: post.authorId,
        targetType: "POST" as const,
        targetId: post.id,
        contentSnapshot: `${post.title}\n\n${post.content}`,
        dateCreated: new Date(),
      };

      await expect(
        repository.upsert({ ...input, reason: "SPAM", message: "first look" }),
      ).resolves.toBe("created");
      const [filed] = await reportRows(postTarget(post));
      if (!filed) throw new Error("the report was not filed");
      await expect(
        repository.resolve({
          reportId: filed.id,
          status,
          reviewedById: moderator.userId,
          reviewNote: "ruled on",
        }),
      ).resolves.toBe(true);
      const [ruledOn] = await reportRows(postTarget(post));

      await expect(
        repository.upsert({
          ...input,
          reason: "HARASSMENT",
          message: "look again",
        }),
      ).resolves.toBe("updated");

      expect(await reportRows(postTarget(post))).toEqual([ruledOn]);
    },
  );
});

describe("auto-hide", () => {
  it("leaves the target visible at one reporter fewer than the threshold", async () => {
    const target = postTarget(await seedTargetPost());
    const reporters = await seedReporters(THRESHOLD - 1);

    const { rejected } = await settle(
      reporters.map((reporter) => report(reporter, target)),
    );

    expect(rejected).toEqual([]);
    expect(await reportRows(target)).toHaveLength(THRESHOLD - 1);
    expect(await hiddenAt(target)).toBeNull();
  });

  it("hides the target exactly once when the threshold's worth of reporters race", async () => {
    // Each racer inserts, commits, then counts. Whichever commits last counts
    // after every insert has committed, so at least one sees the threshold;
    // several may, and each of those calls `hide`. The `hiddenAt: null` guard
    // is what has to make exactly one of those calls move the row.
    for (let round = 0; round < ROUNDS; round += 1) {
      const target = postTarget(await seedTargetPost());
      const reporters = await seedReporters(THRESHOLD);
      const { service, rowsHidden } = recordingReportService();

      const { rejected } = await settle(
        reporters.map((reporter) =>
          service.create(reporter, { ...target, reason: "HARASSMENT" }),
        ),
      );

      expect({ round, rejected }).toEqual({ round, rejected: [] });
      expect({ round, hidden: await hiddenAt(target) }).toEqual({
        round,
        hidden: expect.any(Date),
      });
      expect({ round, rowsHidden: rowsHidden() }).toEqual({
        round,
        rowsHidden: 1,
      });
    }
  });

  it("hides exactly once, and keeps the first timestamp, when more reporters than the threshold race", async () => {
    // More racers past the threshold means more of them call `hide` at the
    // same moment, which is the pressure on the guard. Under
    // `relationMode = "prisma"`, an `updateMany` that read matching ids
    // before writing would let several of them report a row moved, and the
    // last would overwrite `hiddenAt`.
    for (let round = 0; round < ROUNDS; round += 1) {
      const target = postTarget(await seedTargetPost());
      const reporters = await seedReporters(RACERS);
      const { service, rowsHidden } = recordingReportService();

      const { rejected } = await settle(
        reporters.map((reporter) =>
          service.create(reporter, { ...target, reason: "HARASSMENT" }),
        ),
      );

      expect({ round, rejected }).toEqual({ round, rejected: [] });
      expect({ round, rowsHidden: rowsHidden() }).toEqual({
        round,
        rowsHidden: 1,
      });
      const stamped = await hiddenAt(target);
      expect(stamped).toEqual(expect.any(Date));

      // A late hide (a moderator, or a straggler) moves nothing and keeps
      // the first stamp, which is the one an audit refers back to.
      await expect(
        contentTargets().hide(target.targetType, target.targetId, new Date()),
      ).resolves.toBe(false);
      expect(await hiddenAt(target)).toEqual(stamped);
    }
  });

  it("hides a comment exactly once when the threshold's worth of reporters race, and lowers its post's count once", async () => {
    // A comment is hidden by its own `updateMany`, in its own table, so it
    // gets its own race.
    const comment = await seedTargetComment();
    const target: Target = { targetType: "COMMENT", targetId: comment.id };
    // The comment and one other, so a hide that moved the count twice shows as
    // 0 rather than disappearing into the floor (SCRUM-806).
    await prisma.communityPost.update({
      where: { id: comment.postId },
      data: { commentCount: 2 },
    });
    const reporters = await seedReporters(THRESHOLD);
    const { service, rowsHidden } = recordingReportService();

    const { rejected } = await settle(
      reporters.map((reporter) =>
        service.create(reporter, { ...target, reason: "HARASSMENT" }),
      ),
    );

    expect(rejected).toEqual([]);
    expect(await hiddenAt(target)).toEqual(expect.any(Date));
    expect(rowsHidden()).toBe(1);
    expect(
      (
        await prisma.communityPost.findUniqueOrThrow({
          where: { id: comment.postId },
          select: { commentCount: true },
        })
      ).commentCount,
    ).toBe(1);
  });

  it("refuses a further report once the target is hidden, and keeps the evidence it has", async () => {
    // Spec §7.2: a hidden target is unreadable, so a report on it is refused
    // like any other absence. The reports that hid it stay.
    const target = postTarget(await seedTargetPost());
    const reporters = await seedReporters(THRESHOLD);
    for (const reporter of reporters) {
      await report(reporter, target);
    }
    expect(await hiddenAt(target)).toEqual(expect.any(Date));

    await expect(report(await seedReporter(), target)).rejects.toBeInstanceOf(
      ContentUnavailableError,
    );
    expect(await reportRows(target)).toHaveLength(THRESHOLD);
  });

  it("does not hide when one reporter files the threshold's worth of reports, one after another", async () => {
    const target = postTarget(await seedTargetPost());
    const reporter = await seedReporter();

    for (let i = 0; i < THRESHOLD; i += 1) {
      await report(reporter, target);
    }

    // Visibility first, so a failure names the count rather than the index:
    // with the unique triple dropped this still holds while `countsFor`
    // counts distinct reporters, and fails only once it counts rows.
    expect(await hiddenAt(target)).toBeNull();
    expect(await reportRows(target)).toHaveLength(1);
  });

  it("does not hide when one reporter files the threshold's worth of reports at once", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const target = postTarget(await seedTargetPost());
      const reporter = await seedReporter();

      const { rejected } = await settle(
        Array.from({ length: THRESHOLD }, () => report(reporter, target)),
      );

      expect({ round, rejected }).toEqual({ round, rejected: [] });
      expect({ round, hidden: await hiddenAt(target) }).toEqual({
        round,
        hidden: null,
      });
    }
  });
});

describe("the dismissed-target veto", () => {
  it("does not hide a target with a dismissed report when the threshold's worth of new reporters race", async () => {
    // One report was looked at and dismissed. From then on the threshold
    // must not override that, however many distinct reporters arrive.
    const target = postTarget(await seedTargetPost());
    const moderator = await seedModerator();
    const first = await seedReporter();
    await report(first, target);
    await dismiss(moderator, first, target);

    const reporters = await seedReporters(THRESHOLD);
    const { service, rowsHidden } = recordingReportService();
    const { rejected } = await settle(
      reporters.map((reporter) =>
        service.create(reporter, { ...target, reason: "HARASSMENT" }),
      ),
    );

    expect(rejected).toEqual([]);
    const rows = await reportRows(target);
    expect(rows.filter((row) => row.status === "OPEN")).toHaveLength(THRESHOLD);
    expect(rowsHidden()).toBe(0);
    expect(await hiddenAt(target)).toBeNull();
  });

  it("does not re-hide an auto-hidden target that a dismissal restored", async () => {
    // The path the veto exists for: the threshold hides the post, a moderator
    // dismisses one of those reports, which restores it, and the threshold's
    // worth of new reporters then report it again.
    const target = postTarget(await seedTargetPost());
    const moderator = await seedModerator();
    const firstWave = await seedReporters(THRESHOLD);
    for (const reporter of firstWave) {
      await report(reporter, target);
    }
    expect(await hiddenAt(target)).toEqual(expect.any(Date));

    const [dismissed] = firstWave;
    if (!dismissed) throw new Error("the threshold seeded no reporter");
    await expect(dismiss(moderator, dismissed, target)).resolves.toMatchObject({
      status: "DISMISSED",
      targetRestored: true,
    });
    expect(await hiddenAt(target)).toBeNull();

    const secondWave = await seedReporters(THRESHOLD);
    const { rejected } = await settle(
      secondWave.map((reporter) => report(reporter, target)),
    );

    expect(rejected).toEqual([]);
    expect(await hiddenAt(target)).toBeNull();
  });
});

describe("a hide that fails after the threshold's report committed (SCRUM-808)", () => {
  it("hides the target when the reporter retries", async () => {
    // The insert is its own autocommit, so the third report survives a hide
    // that throws. The reporter's retry is then an amend, and only a re-count
    // on the amend can finish what the first attempt started.
    const target = postTarget(await seedTargetPost());
    const reporters = await seedReporters(THRESHOLD);
    const last = reporters[THRESHOLD - 1];
    if (!last) throw new Error("the threshold seeded no reporter");
    const { service, failNextHide } = recordingReportService();

    for (const reporter of reporters.slice(0, -1)) {
      await service.create(reporter, { ...target, reason: "HARASSMENT" });
    }
    failNextHide();
    await expect(
      service.create(last, { ...target, reason: "HARASSMENT" }),
    ).rejects.toThrow("injected");
    expect(await reportRows(target)).toHaveLength(THRESHOLD);
    expect(await hiddenAt(target)).toBeNull();

    await service.create(last, { ...target, reason: "HARASSMENT" });

    expect(await hiddenAt(target)).toEqual(expect.any(Date));
  });
});

describe("a dismissal racing the threshold's hide (SCRUM-808)", () => {
  it("leaves the target visible when a moderator dismisses between the count and the hide", async () => {
    // The threshold's report has been counted and the hide is about to run
    // when a moderator dismisses one of the reports. The dismissal's restore
    // finds nothing hidden, so if the hide then lands, the content stays down
    // over a dismissed report and the veto never gets its say.
    //
    // The review is the real one, `lockTarget` first. It is started from
    // inside the hide and the hide waits until it has either queued on a lock
    // or finished, so whichever of those the filing allows is what happens.
    const target = postTarget(await seedTargetPost());
    const moderator = await seedModerator();
    const reporters = await seedReporters(THRESHOLD);
    const [first] = reporters;
    const last = reporters[THRESHOLD - 1];
    if (!first || !last) throw new Error("the threshold seeded no reporter");
    const { service, beforeNextHide } = recordingReportService();

    for (const reporter of reporters.slice(0, -1)) {
      await service.create(reporter, { ...target, reason: "HARASSMENT" });
    }

    // A holder, because the hide assigns it from inside a closure.
    const race: { dismissal?: Promise<PromiseSettledResult<ReviewResult>> } =
      {};
    beforeNextHide(async () => {
      let settled = false;
      race.dismissal = Promise.allSettled([
        dismiss(moderator, first, target),
      ]).then(([outcome]) => {
        settled = true;
        return outcome!;
      });
      await untilAnUpdateIsWaiting(prisma, () => settled);
    });

    await service.create(last, { ...target, reason: "HARASSMENT" });
    if (race.dismissal === undefined)
      throw new Error("the threshold never hid");

    // The review queued behind the filing's lock, so the filing's hide went
    // first and the review then found it hidden by the threshold, which is
    // what a dismissal restores.
    expect(valueOf(await race.dismissal)).toMatchObject({
      status: "DISMISSED",
      targetRestored: true,
    });
    expect(await hiddenAt(target)).toBeNull();
  });
});
